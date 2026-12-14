// What the books say for a period, for the CRM's Finance page (14 Dec 2026, client PDF item 7).
// Read only: invoiced, received and still owed, split by the work it was for. Until now the CRM's
// revenue figures knew nothing of invoices made here, so the two never agreed.
//
// - invoiced: invoices dated in the period; drafts, cancelled invoices and sample data left out
// - received: receipts dated in the period and set against an invoice, TDS the customer held back
//   included (it settles the invoice), undone allocations left out
// - outstanding / overdue: what is still owed today on every live invoice, whatever its date
const Customer = require("../models/Customer");
const EnterpriseItem = require("../models/EnterpriseItem");
const FinancialMigrationProvenance = require("../models/FinancialMigrationProvenance");
const IntegrationCustomerMapping = require("../models/IntegrationCustomerMapping");
const Invoice = require("../models/Invoice");
const Payment = require("../models/Payment");
const PaymentAllocation = require("../models/PaymentAllocation");
const PaymentAllocationReversal = require("../models/PaymentAllocationReversal");
const AppError = require("../utils/appError");
const { businessDateKey, isOverdueByBusinessDate } = require("../utils/business-date");
const { deriveFinancialState } = require("./financial-read.service");
const { MIGRATION_TYPE, MIGRATION_VERSION } = require("./financial-migration.service");

const STREAMS = ["COWORKING", "ENTERPRISE", "BROKERAGE", "OTHER"];
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const amount = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const idOf = (value) => String(value || "");

const validDateKey = (value) => DATE_KEY.test(String(value || ""))
  && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === String(value);

const parsePeriod = ({ from, to } = {}) => {
  if (!validDateKey(from) || !validDateKey(to)) throw new AppError("Send from and to as YYYY-MM-DD", 400);
  if (from > to) throw new AppError("from must be on or before to", 400);
  return { from: String(from), to: String(to) };
};

// What an invoice was for: the CRM's own reference first, then its lines, then who it was sent to.
const streamOf = (invoice, { customerStreams = new Map() } = {}) => {
  const ref = invoice.crmSourceRef || {};
  const sourceType = String(ref.sourceType || "");
  const purpose = String(ref.billingPurpose || "").toUpperCase();
  if (sourceType === "ENTERPRISE_OBLIGATION") return "ENTERPRISE";
  if (sourceType === "lead" || purpose.startsWith("BROKERAGE")) return "BROKERAGE";
  if (sourceType === "board" || sourceType.startsWith("coworking")) return "COWORKING";
  const lines = (invoice.lineItems || []).map((line) => String(line.productName || "")).join(" ");
  if (/brokerage/i.test(lines)) return "BROKERAGE";
  if (/co-?working|\bcabin\b|\bdesk\b/i.test(lines)) return "COWORKING";
  return customerStreams.get(idOf(invoice.customerId)) || "OTHER";
};

const emptyRow = () => ({ invoices: 0, invoiced: 0, taxable: 0, tax: 0, received: 0, tds: 0, outstanding: 0, overdue: 0 });

// Pure, so the arithmetic can be checked without a database.
const buildBooksSummary = ({
  from, to, invoices = [], allocations = [], payments = [], reversals = [], migratedInvoiceIds = new Set(), customerStreams = new Map(), now = new Date(),
}) => {
  const rows = Object.fromEntries(STREAMS.map((stream) => [stream, emptyRow()]));
  const inPeriod = (date) => { const key = businessDateKey(date); return Boolean(key) && key >= from && key <= to; };

  const paymentById = new Map(payments.filter((p) => p.status === "POSTED" && p.direction === "RECEIVED").map((p) => [idOf(p._id), p]));
  const undone = new Map();
  reversals.forEach((row) => undone.set(idOf(row.allocationId), (undone.get(idOf(row.allocationId)) || 0) + amount(row.amount)));
  const settledByInvoice = new Map();
  allocations.forEach((row) => {
    const payment = paymentById.get(idOf(row.paymentId));
    const net = Math.max(0, amount(row.allocatedAmount) - (undone.get(idOf(row._id)) || 0));
    if (!payment || !net) return;
    const key = idOf(row.invoiceId);
    if (!settledByInvoice.has(key)) settledByInvoice.set(key, []);
    settledByInvoice.get(key).push({ net, payment });
  });

  invoices.forEach((invoice) => {
    if (invoice.status !== "issued" || invoice.paymentStatus === "cancelled" || invoice.isSampleData) return;
    const row = rows[streamOf(invoice, { customerStreams })];
    const dated = inPeriod(invoice.invoiceDate);
    if (dated) {
      row.invoices += 1;
      row.invoiced += amount(invoice.grandTotal);
      row.tax += amount(invoice.totalTax);
      row.taxable += amount(invoice.grandTotal) - amount(invoice.totalTax);
    }
    const settled = settledByInvoice.get(idOf(invoice._id)) || [];
    const allocatedAmount = settled.reduce((sum, entry) => sum + entry.net, 0);
    settled.filter((entry) => inPeriod(entry.payment.paymentDate)).forEach(({ net, payment }) => {
      row.received += net;
      const gross = amount(payment.amount) + amount(payment.tdsAmount);
      if (gross > 0 && payment.tdsAmount) row.tds += net * (amount(payment.tdsAmount) / gross);
    });
    const state = deriveFinancialState({
      sourceType: "INVOICE", document: invoice, migrated: allocatedAmount > 0 || migratedInvoiceIds.has(idOf(invoice._id)), allocatedAmount: round2(allocatedAmount),
    });
    // An old invoice marked paid with no receipt behind it has no payment date; it counts on its own date.
    if (state.source === "legacy" && dated) row.received += amount(state.paidAmount);
    row.outstanding += amount(state.outstandingAmount);
    if (state.outstandingAmount > 0 && isOverdueByBusinessDate(invoice.dueDate, now)) row.overdue += amount(state.outstandingAmount);
  });

  const total = emptyRow();
  STREAMS.forEach((stream) => Object.keys(total).forEach((key) => {
    rows[stream][key] = key === "invoices" ? rows[stream][key] : round2(rows[stream][key]);
    total[key] = key === "invoices" ? total[key] + rows[stream][key] : round2(total[key] + rows[stream][key]);
  }));
  return { from, to, asOf: now.toISOString(), streams: rows, total };
};

const getBooksSummary = async ({ businessId, query = {}, now = new Date() }) => {
  const period = parsePeriod(query);
  const [invoices, mappings, enterpriseCustomers, sampleCustomers, migrated] = await Promise.all([
    Invoice.find({ businessId, status: "issued", isSampleData: { $ne: true } })
      .select("customerId invoiceDate dueDate grandTotal totalTax amountPaid balanceDue paymentStatus status isSampleData crmSourceRef lineItems.productName").lean(),
    IntegrationCustomerMapping.find({ businessId }).select("externalId customerId").lean(),
    EnterpriseItem.distinct("customerId", { businessId, kind: "TENANT_CHARGE", customerId: { $ne: null } }),
    Customer.distinct("_id", { businessId, isSampleData: true }),
    FinancialMigrationProvenance.distinct("sourceDocumentId", { businessId, sourceType: "INVOICE", migrationType: MIGRATION_TYPE, migrationVersion: MIGRATION_VERSION, state: "MIGRATED" }),
  ]);
  const sample = new Set(sampleCustomers.map(idOf));
  const live = invoices.filter((invoice) => !sample.has(idOf(invoice.customerId)));

  // A customer the CRM sent as a lead and as a coworking client is a coworking client.
  const customerStreams = new Map(enterpriseCustomers.map((id) => [idOf(id), "ENTERPRISE"]));
  mappings.forEach((row) => { if (/:lead:/.test(row.externalId) && !customerStreams.has(idOf(row.customerId))) customerStreams.set(idOf(row.customerId), "BROKERAGE"); });
  mappings.forEach((row) => { if (/:coworking-client:/.test(row.externalId)) customerStreams.set(idOf(row.customerId), "COWORKING"); });

  const allocations = await PaymentAllocation.find({ businessId, invoiceId: { $in: live.map((invoice) => invoice._id) } }).select("paymentId invoiceId allocatedAmount").lean();
  const [payments, reversals] = await Promise.all([
    Payment.find({ businessId, _id: { $in: allocations.map((row) => row.paymentId) } }).select("amount tdsAmount paymentDate status direction").lean(),
    PaymentAllocationReversal.find({ businessId, allocationId: { $in: allocations.map((row) => row._id) } }).select("allocationId amount").lean(),
  ]);
  return buildBooksSummary({ ...period, invoices: live, allocations, payments, reversals, migratedInvoiceIds: new Set(migrated.map(idOf)), customerStreams, now });
};

module.exports = { STREAMS, parsePeriod, streamOf, buildBooksSummary, getBooksSummary };
