// Enterprise inbox: what the CRM's enterprise module (managed offices) sends to the books, and how
// the accountant posts it. Nothing here writes to the books on its own: the CRM's records wait as
// EnterpriseItem rows, and "Post" turns one into an ordinary BillStack document with the usual
// services (expense, deposit, payment), so journals, GST, TDS and reports follow their own rules.
//
//   TENANT_CHARGE    rent / maintenance / other charge the tenant owes -> an invoice, issued by the
//                    accountant from the normal invoice form (prefilled; crmSourceRef stops a second one)
//   LANDLORD_CHARGE  rent / maintenance owed to the landlord -> a bill (expense) under the landlord
//                    as supplier, TDS on rent (194-I) and GST (charged, or reverse charge when the
//                    landlord has no GSTIN), as the accountant confirms
//   DEPOSIT          deposit collected from the tenant / paid to the landlord -> a deposit received /
//                    given; refunds, deductions and adjustments -> movements on it
//   OFFICE_COST      fit-out, electricity, registration / stamp duty / legal fees -> a bill; fit-out
//                    can also go into the fixed asset register (fit-out / leasehold improvements)
//   TENANT_PAYMENT   money (and TDS) from the tenant -> a receipt settling the tenant's invoices
//   LANDLORD_PAYMENT money paid to the landlord -> marked paid on the landlord's bills
const crypto = require("crypto");
const mongoose = require("mongoose");
const AppError = require("../utils/appError");
const EnterpriseItem = require("../models/EnterpriseItem");
const Customer = require("../models/Customer");
const Supplier = require("../models/Supplier");
const Expense = require("../models/Expense");
const Invoice = require("../models/Invoice");
const Deposit = require("../models/Deposit");
const IntegrationCustomerMapping = require("../models/IntegrationCustomerMapping");
const PaymentAllocation = require("../models/PaymentAllocation");
const { validateGstin } = require("../utils/gst");
const expenses = require("./expense.service");
const deposits = require("./deposit.service");
const payments = require("./payment.service");

const round2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
const text = (value, max = 200) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const num = (value) => (value === null || value === undefined || value === "" ? null : Number.isFinite(Number(value)) ? round2(value) : null);
const dateOf = (value) => {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};
const ymd = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");
const monthOf = (d) => (d ? new Date(d).toISOString().slice(0, 7) : "");
const stable = (value) => {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(",")}}`;
  return JSON.stringify(value ?? null);
};

const CHARGE_TYPES = ["RENT", "MAINTENANCE", "PARKING", "UTILITIES", "REPAIRS", "OTHER"];
const COST_TYPES = ["FIT_OUT", "ELECTRICITY", "REGISTRATION", "STAMP_DUTY", "LEGAL_FEES", "OTHER"];
const DEPOSIT_ENTRIES = ["COLLECTED", "PAID", "REFUND", "DEDUCTION", "ADJUSTMENT"];
const MODES = { BANK_TRANSFER: "BANK_TRANSFER", NEFT: "BANK_TRANSFER", RTGS: "BANK_TRANSFER", IMPS: "BANK_TRANSFER", BANK: "BANK_TRANSFER", CHEQUE: "CHEQUE", UPI: "UPI", CASH: "CASH", CARD: "CARD", OTHER: "OTHER" };
const modeOf = (value) => MODES[String(value || "").toUpperCase()] || "OTHER";
const KIND_LABEL = {
  TENANT_CHARGE: "Tenant charge", LANDLORD_CHARGE: "Landlord charge", DEPOSIT: "Deposit", OFFICE_COST: "Office cost",
  TENANT_PAYMENT: "Tenant payment", LANDLORD_PAYMENT: "Landlord payment",
};
const CHARGE_CATEGORY = { RENT: "Rent", MAINTENANCE: "Rent", PARKING: "Rent", UTILITIES: "Utilities", REPAIRS: "Repairs & Maintenance", OTHER: "Miscellaneous" };
const COST_CATEGORY = { FIT_OUT: "Repairs & Maintenance", ELECTRICITY: "Utilities", REGISTRATION: "Taxes & Fees", STAMP_DUTY: "Taxes & Fees", LEGAL_FEES: "Professional Fees", OTHER: "Miscellaneous" };
const PREMISES_CHARGES = ["RENT", "MAINTENANCE", "PARKING"];
const MAPPING_SOURCE = "CRM_ENTERPRISE_TENANT";

const refOf = (raw) => ({ type: text(raw?.type, 20).toUpperCase(), id: text(raw?.id, 60) });
const refKey = (ref) => `${ref.type}:${ref.id}`;

// What the CRM sends, made safe and uniform. Throws a 400 with the reason for a bad row.
const normalizeItem = (raw = {}) => {
  const ref = refOf(raw.ref);
  if (!EnterpriseItem.REF_TYPES.includes(ref.type) || !/^[A-Za-z0-9_-]{1,60}$/.test(ref.id)) throw new AppError("ref needs type OBLIGATION / LEDGER / TRANSACTION and the CRM id", 400);
  const kind = text(raw.kind, 30).toUpperCase();
  if (!EnterpriseItem.KINDS.includes(kind)) throw new AppError(`kind must be one of ${EnterpriseItem.KINDS.join(", ")}`, 400);
  const party = raw.party || {};
  const gstin = text(party.gstin, 15).replace(/\s/g, "").toUpperCase();
  const out = {
    ref,
    kind,
    office: { id: text(raw.office?.id, 60), code: text(raw.office?.code, 40), name: text(raw.office?.name, 120) },
    agreement: { id: text(raw.agreement?.id, 60), code: text(raw.agreement?.code, 60) },
    party: {
      side: text(party.side, 10).toUpperCase(),
      id: text(party.id, 60),
      name: text(party.legalName || party.name, 160),
      gstin: gstin && validateGstin(gstin) ? gstin : "",
      pan: text(party.pan, 10).toUpperCase(),
      address: text(party.address, 500),
      email: text(party.email, 160).toLowerCase(),
      phone: text(party.phone, 20).replace(/[^\d+]/g, ""),
    },
    cancelledInCrm: raw.cancelled === true,
    crmUpdatedAt: dateOf(raw.updatedAt),
    data: {},
  };
  if (!out.office.id) throw new AppError("office.id is required", 400);
  if (["TENANT_CHARGE", "LANDLORD_CHARGE"].includes(kind)) {
    const c = raw.charge || {};
    const chargeType = CHARGE_TYPES.includes(text(c.type, 20).toUpperCase()) ? text(c.type, 20).toUpperCase() : "OTHER";
    const amount = num(c.amount);
    if (!(amount >= 0)) throw new AppError("charge.amount (before GST) is required", 400);
    out.data = {
      chargeType,
      label: text(c.label, 120) || chargeType.charAt(0) + chargeType.slice(1).toLowerCase(),
      periodStart: dateOf(c.periodStart), periodEnd: dateOf(c.periodEnd), dueDate: dateOf(c.dueDate),
      amount, gstPercent: num(c.gstPercent), gstAmount: num(c.gstAmount), tdsPercent: num(c.tdsPercent), tdsExpected: num(c.tdsExpected),
      billReference: text(c.billReference, 60), notes: text(raw.notes, 500),
    };
    out.amount = amount;
    out.date = out.data.periodStart || out.data.dueDate;
    if (!out.party.name) throw new AppError("party.name is required for a charge", 400);
  } else if (kind === "DEPOSIT") {
    const d = raw.deposit || {};
    const entryType = text(d.entryType, 20).toUpperCase();
    if (!DEPOSIT_ENTRIES.includes(entryType)) throw new AppError(`deposit.entryType must be one of ${DEPOSIT_ENTRIES.join(", ")}`, 400);
    if (!["TENANT", "OWNER"].includes(out.party.side)) throw new AppError("party.side must be TENANT or OWNER for a deposit", 400);
    const amount = num(d.amount);
    if (!(amount > 0)) throw new AppError("deposit.amount is required", 400);
    out.data = { entryType, amount, date: dateOf(d.date), mode: modeOf(d.mode), reference: text(d.reference, 80), expectedSettlementDate: dateOf(d.expectedSettlementDate), notes: text(raw.notes || d.notes, 500) };
    out.amount = amount;
    out.date = out.data.date;
  } else if (kind === "OFFICE_COST") {
    const c = raw.cost || {};
    const costType = COST_TYPES.includes(text(c.type, 20).toUpperCase()) ? text(c.type, 20).toUpperCase() : "OTHER";
    const amount = num(c.amount);
    if (!(amount > 0)) throw new AppError("cost.amount (before GST) is required", 400);
    out.data = {
      costType, label: text(c.label || c.category, 120), date: dateOf(c.date), dueDate: dateOf(c.dueDate), amount,
      gstAmount: num(c.gstAmount), gstPercent: num(c.gstPercent), amountPaid: num(c.amountPaid), paymentDate: dateOf(c.paymentDate),
      vendor: text(c.vendor || out.party.name, 160), billNumber: text(c.billNumber || c.reference, 40), billingMonth: text(c.billingMonth, 7),
      details: text(c.details || c.equipmentDetails, 300), notes: text(raw.notes || c.notes, 500),
    };
    out.amount = amount;
    out.date = out.data.date;
  } else {
    const p = raw.payment || {};
    const amount = num(p.amount);
    if (!(amount >= 0)) throw new AppError("payment.amount is required", 400);
    const allocations = (Array.isArray(p.allocations) ? p.allocations : []).slice(0, 60).map((a) => ({ ref: refOf(a.ref), cash: num(a.cash) || 0, tds: num(a.tds) || 0 }))
      .filter((a) => a.ref.id && a.cash + a.tds > 0);
    out.data = { date: dateOf(p.date), amount, tdsAmount: num(p.tdsAmount) || 0, mode: modeOf(p.mode), reference: text(p.reference || p.bankReference, 80), allocations, notes: text(raw.notes || p.notes, 500) };
    out.amount = amount;
    out.date = out.data.date;
    if (!out.party.name) throw new AppError("party.name is required for a payment", 400);
  }
  return out;
};

// The tenant as a BillStack customer: linked by the CRM's tenant id (an integration mapping, like
// the CRM's other customers), else found by GSTIN / PAN / exact name, else created.
const ensureTenantCustomer = async ({ businessId, credentialId, party }) => {
  if (!party.name) return null;
  const mapping = party.id ? await IntegrationCustomerMapping.findOne({ businessId, source: MAPPING_SOURCE, externalId: party.id }) : null;
  let customer = mapping ? await Customer.findOne({ _id: mapping.customerId, businessId }) : null;
  if (!customer && party.gstin) customer = await Customer.findOne({ businessId, gstNumber: party.gstin });
  if (!customer && party.pan) customer = await Customer.findOne({ businessId, pan: party.pan });
  if (!customer) customer = await Customer.findOne({ businessId, name: party.name });
  const fields = {
    name: party.name,
    ...(party.gstin ? { gstNumber: party.gstin, stateCode: party.gstin.slice(0, 2) } : {}),
    ...(party.pan ? { pan: party.pan } : {}),
    ...(party.address ? { billingAddress: party.address } : {}),
    ...(party.email ? { email: party.email } : {}),
    ...(party.phone && party.phone.replace(/\D/g, "").length >= 7 ? { phone: party.phone } : {}),
  };
  if (!customer) customer = await Customer.create({ businessId, ...fields });
  else {
    const changed = Object.entries(fields).filter(([k, v]) => String(customer[k] || "") !== String(v));
    if (changed.length) { changed.forEach(([k, v]) => { customer[k] = v; }); await customer.save(); }
  }
  if (party.id && credentialId && (!mapping || String(mapping.customerId) !== String(customer._id))) {
    if (mapping) await IntegrationCustomerMapping.deleteOne({ _id: mapping._id });
    await IntegrationCustomerMapping.create({ businessId, credentialId, source: MAPPING_SOURCE, externalId: party.id, customerId: customer._id, lastSyncedAt: new Date() })
      .catch((error) => { if (error?.code !== 11000) throw error; });
  }
  return customer;
};

// The landlord (or a vendor) as a BillStack supplier; a landlord gets TDS on rent by default.
const ensureSupplier = async ({ businessId, party, landlord }) => {
  if (!party.name) return null;
  let supplier = party.gstin ? await Supplier.findOne({ businessId, gstNumber: party.gstin }) : null;
  if (!supplier && party.pan) supplier = await Supplier.findOne({ businessId, pan: party.pan });
  if (!supplier) supplier = await Supplier.findOne({ businessId, supplierName: party.name });
  const fields = {
    supplierName: party.name,
    ...(party.gstin ? { gstNumber: party.gstin, stateCode: party.gstin.slice(0, 2) } : {}),
    ...(party.pan ? { pan: party.pan } : {}),
    ...(party.address ? { address: party.address } : {}),
    ...(party.email ? { email: party.email } : {}),
    ...(party.phone ? { phone: party.phone } : {}),
  };
  if (!supplier) return Supplier.create({ businessId, ...fields, ...(landlord ? { tdsKind: "RENT_BUILDING" } : {}) });
  const changed = Object.entries(fields).filter(([k, v]) => String(supplier[k] || "") !== String(v));
  if (landlord && !supplier.tdsKind) changed.push(["tdsKind", "RENT_BUILDING"]);
  if (changed.length) { changed.forEach(([k, v]) => { supplier[k] = v; }); await supplier.save(); }
  return supplier;
};

const partyRecords = async ({ businessId, credentialId, item }) => {
  const tenantSide = item.kind === "TENANT_CHARGE" || item.kind === "TENANT_PAYMENT" || (item.kind === "DEPOSIT" && item.party.side === "TENANT");
  if (tenantSide) return { customer: await ensureTenantCustomer({ businessId, credentialId, party: item.party }), supplier: null };
  const landlord = ["LANDLORD_CHARGE", "LANDLORD_PAYMENT", "DEPOSIT"].includes(item.kind);
  return { customer: null, supplier: await ensureSupplier({ businessId, party: item.party, landlord }) };
};

/** From the CRM: store (or update) each record. Returns one result per row, in order. */
const receiveItems = async ({ credential, items = [] }) => {
  if (!Array.isArray(items) || !items.length) throw new AppError("Send items: [ ... ]", 400);
  if (items.length > 100) throw new AppError("At most 100 items per call", 400);
  const businessId = credential.businessId;
  const results = [];
  for (const raw of items) {
    let ref = refOf(raw?.ref);
    try {
      const input = normalizeItem(raw);
      ref = input.ref;
      const payloadHash = crypto.createHash("sha256").update(stable({ ...input, crmUpdatedAt: null })).digest("hex");
      let item = await EnterpriseItem.findOne({ businessId, "ref.type": ref.type, "ref.id": ref.id });
      if (item && item.kind !== input.kind) throw new AppError(`This CRM record was first sent as ${item.kind}`, 409);
      if (item && item.payloadHash === payloadHash) {
        results.push(statusRow(item, "unchanged"));
        continue;
      }
      const { customer, supplier } = await partyRecords({ businessId, credentialId: credential._id, item: input });
      const outcome = item ? "updated" : "created";
      if (!item) {
        item = new EnterpriseItem({ businessId, credentialId: credential._id, ...input, payloadHash, customerId: customer?._id || null, supplierId: supplier?._id || null });
        item.history.push({ event: "RECEIVED", note: input.cancelledInCrm ? "cancelled in the CRM" : "" });
        if (input.cancelledInCrm) { item.status = "SKIPPED"; item.skipReason = "Cancelled in the CRM"; }
      } else {
        Object.assign(item, input, { payloadHash, customerId: customer?._id || item.customerId, supplierId: supplier?._id || item.supplierId });
        if (item.status === "POSTED") {
          item.changedAfterPosting = true;
          item.history.push({ event: input.cancelledInCrm ? "CANCELLED_AFTER_POSTING" : "CHANGED_AFTER_POSTING", note: "The books still hold the posted figures; correct them and mark this checked." });
        } else if (input.cancelledInCrm) {
          item.status = "SKIPPED"; item.skipReason = "Cancelled in the CRM";
          item.history.push({ event: "CANCELLED", note: "" });
        } else {
          if (item.status === "SKIPPED" && item.skipReason === "Cancelled in the CRM") { item.status = "PENDING"; item.skipReason = ""; }
          item.history.push({ event: "UPDATED", note: "" });
        }
      }
      await item.save();
      results.push(statusRow(item, outcome));
    } catch (error) {
      results.push({ ref, ok: false, error: error.message });
    }
  }
  return results;
};

const statusRow = (item, outcome = "") => ({
  ref: { type: item.ref.type, id: item.ref.id },
  ok: true,
  outcome,
  status: item.status,
  changedAfterPosting: item.changedAfterPosting,
  posted: item.posted?.id ? { type: item.posted.type, number: item.posted.number, at: item.posted.at } : null,
});

/** For the CRM: where each record stands in the books. */
const itemStatuses = async ({ credential, refs = [] }) => {
  const clean = (Array.isArray(refs) ? refs : []).slice(0, 500).map(refOf).filter((r) => r.type && r.id);
  if (!clean.length) return [];
  await syncTenantInvoices({ businessId: credential.businessId });
  const rows = await EnterpriseItem.find({ businessId: credential.businessId, $or: clean.map((r) => ({ "ref.type": r.type, "ref.id": r.id })) });
  const byKey = new Map(rows.map((row) => [refKey(row.ref), row]));
  return clean.map((r) => (byKey.has(refKey(r)) ? statusRow(byKey.get(refKey(r))) : { ref: r, ok: false, error: "Not received" }));
};

const SOURCE_TYPE = "ENTERPRISE_OBLIGATION";
const sourceRefFor = (item) => ({ source: "CRM", sourceType: SOURCE_TYPE, sourceId: item.ref.id, billingPurpose: item.data.chargeType || "OTHER", billingPeriod: monthOf(item.data.periodStart || item.data.dueDate) });

// Tenant invoices are issued from the invoice form; match them back by their CRM reference
// (a cancelled invoice loses it, so its charge returns to the inbox).
const syncTenantInvoices = async ({ businessId }) => {
  const items = await EnterpriseItem.find({ businessId, kind: "TENANT_CHARGE", $or: [{ status: "PENDING" }, { status: "POSTED", "posted.type": "INVOICE" }] });
  if (!items.length) return;
  const invoices = await Invoice.find({ businessId, "crmSourceRef.sourceType": SOURCE_TYPE, "crmSourceRef.sourceId": { $in: items.map((i) => i.ref.id) }, status: { $ne: "cancelled" } })
    .select("_id invoiceNumber crmSourceRef createdBy createdAt").lean();
  const byId = new Map(invoices.map((inv) => [inv.crmSourceRef.sourceId, inv]));
  for (const item of items) {
    const invoice = byId.get(item.ref.id);
    if (invoice && (item.status !== "POSTED" || String(item.posted.id) !== String(invoice._id))) {
      item.status = "POSTED";
      item.posted = { type: "INVOICE", id: invoice._id, number: invoice.invoiceNumber, at: invoice.createdAt, by: invoice.createdBy, extra: [] };
      item.lastError = "";
      item.history.push({ event: "POSTED", note: `Invoice ${invoice.invoiceNumber}` });
      await item.save();
    } else if (!invoice && item.status === "POSTED") {
      item.history.push({ event: "UNPOSTED", note: `Invoice ${item.posted.number} was cancelled` });
      item.status = "PENDING";
      item.posted = { type: "", id: null, number: "", at: null, by: null, extra: [] };
      await item.save();
    }
  }
};

// What the accountant sees before posting: the suggested GST and TDS treatment.
const suggestion = (item) => {
  if (item.kind === "LANDLORD_CHARGE") {
    const premises = PREMISES_CHARGES.includes(item.data.chargeType);
    const gstPercent = item.data.gstPercent ?? (item.data.gstAmount && item.data.amount ? round2((item.data.gstAmount / item.data.amount) * 100) : null);
    let gstType = "NONE";
    if (item.party.gstin && (gstPercent || item.data.gstAmount)) gstType = "GST_RECORDED";
    else if (!item.party.gstin && premises) gstType = "REVERSE_CHARGE";
    return {
      category: CHARGE_CATEGORY[item.data.chargeType] || "Rent",
      gstType, gstRate: gstType === "NONE" ? 0 : gstPercent || 18,
      tdsKind: premises ? "RENT_BUILDING" : "", tdsRate: item.data.tdsPercent ?? (premises ? 10 : null),
      note: gstType === "REVERSE_CHARGE" ? "The landlord has no GSTIN: commercial rent from an unregistered landlord is under reverse charge (we pay the GST and claim it back). Confirm with the CA." : "",
    };
  }
  if (item.kind === "OFFICE_COST") {
    const gstPercent = item.data.gstPercent ?? (item.data.gstAmount && item.data.amount ? round2((item.data.gstAmount / item.data.amount) * 100) : 0);
    return { category: COST_CATEGORY[item.data.costType] || "Miscellaneous", gstType: gstPercent ? "GST_RECORDED" : "NONE", gstRate: gstPercent || 0, fitOut: item.data.costType === "FIT_OUT" };
  }
  return null;
};

const listItems = async ({ businessId, query = {} }) => {
  await syncTenantInvoices({ businessId });
  const filter = { businessId };
  if (query.status) filter.status = String(query.status).toUpperCase();
  if (query.kind) filter.kind = String(query.kind).toUpperCase();
  if (query.officeId) filter["office.id"] = String(query.officeId);
  if (query.changed === "true") filter.changedAfterPosting = true;
  const rows = await EnterpriseItem.find(filter).sort({ date: -1, createdAt: -1 }).limit(Math.min(Number(query.limit) || 300, 1000)).lean();
  const counts = await EnterpriseItem.aggregate([{ $match: { businessId: new mongoose.Types.ObjectId(String(businessId)) } }, { $group: { _id: { status: "$status", changed: "$changedAfterPosting" }, n: { $sum: 1 } } }]);
  const count = (status) => counts.filter((c) => c._id.status === status).reduce((s, c) => s + c.n, 0);
  return {
    rows: rows.map((row) => ({ ...row, kindLabel: KIND_LABEL[row.kind], suggestion: suggestion(row) })),
    counts: { pending: count("PENDING"), posted: count("POSTED"), skipped: count("SKIPPED"), changed: counts.filter((c) => c._id.changed).reduce((s, c) => s + c.n, 0) },
  };
};

/** Per office: what the tenant was billed and paid, what the landlord was billed and paid, deposits, margin. */
const officeSummary = async ({ businessId }) => {
  await syncTenantInvoices({ businessId });
  const rows = await EnterpriseItem.find({ businessId, cancelledInCrm: false, status: { $ne: "SKIPPED" } }).lean();
  const offices = new Map();
  for (const row of rows) {
    const key = row.office.id;
    if (!offices.has(key)) offices.set(key, { officeId: key, code: row.office.code, name: row.office.name, tenantCharges: 0, landlordCharges: 0, officeCosts: 0, received: 0, paid: 0, depositFromTenant: 0, depositToLandlord: 0, pending: 0 });
    const o = offices.get(key);
    if (row.status === "PENDING") o.pending += 1;
    if (row.kind === "TENANT_CHARGE") o.tenantCharges += row.amount;
    else if (row.kind === "LANDLORD_CHARGE") o.landlordCharges += row.amount;
    else if (row.kind === "OFFICE_COST") o.officeCosts += row.amount;
    else if (row.kind === "TENANT_PAYMENT") o.received += row.amount + (row.data?.tdsAmount || 0);
    else if (row.kind === "LANDLORD_PAYMENT") o.paid += row.amount + (row.data?.tdsAmount || 0);
    else if (row.kind === "DEPOSIT") {
      const sign = ["COLLECTED", "PAID"].includes(row.data?.entryType) ? 1 : -1;
      if (row.party.side === "TENANT") o.depositFromTenant += sign * row.amount;
      else o.depositToLandlord += sign * row.amount;
    }
  }
  return [...offices.values()].map((o) => {
    Object.keys(o).forEach((k) => { if (typeof o[k] === "number" && k !== "pending") o[k] = round2(o[k]); });
    return { ...o, margin: round2(o.tenantCharges - o.landlordCharges - o.officeCosts) };
  }).sort((a, b) => String(a.name).localeCompare(String(b.name)));
};

const loadItem = async ({ businessId, id }) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError("Item not found", 404);
  const item = await EnterpriseItem.findOne({ _id: id, businessId });
  if (!item) throw new AppError("Item not found", 404);
  return item;
};

/** The prefilled invoice form for a tenant charge (the same path as a CRM invoice handoff). */
const invoiceDraft = async ({ businessId, id }) => {
  const item = await loadItem({ businessId, id });
  if (item.kind !== "TENANT_CHARGE") throw new AppError("Only a tenant charge becomes an invoice", 400);
  if (item.status === "POSTED") throw new AppError(`Already invoiced as ${item.posted.number}`, 409);
  if (item.status === "SKIPPED") throw new AppError("This item is skipped; reopen it first", 409);
  let customer = item.customerId ? await Customer.findOne({ _id: item.customerId, businessId }).select("_id name").lean() : null;
  if (!customer) {
    customer = await ensureTenantCustomer({ businessId, credentialId: item.credentialId, party: item.party });
    item.customerId = customer?._id || null;
    await item.save();
  }
  const d = item.data;
  const period = d.periodStart ? `${ymd(d.periodStart)}${d.periodEnd ? ` to ${ymd(d.periodEnd)}` : ""}` : monthOf(d.dueDate);
  const taxRate = d.gstPercent ?? (d.gstAmount && d.amount ? round2((d.gstAmount / d.amount) * 100) : 18);
  return {
    customerId: customer?._id || null,
    billingContext: {
      billingType: "COMMERCIAL",
      billingEntityCode: "",
      clientName: item.party.name,
      sourceRef: sourceRefFor(item),
      prefill: {
        notes: [item.office.name && `Office: ${item.office.name}`, item.agreement.code && `Agreement: ${item.agreement.code}`, d.notes].filter(Boolean).join("\n").slice(0, 500),
        reference: item.agreement.code || "",
        centre: item.office.name,
        dueDate: d.dueDate ? ymd(d.dueDate) : "",
        lineItems: [{ productName: `${d.label} - ${item.office.name || "office"}${period ? ` (${period})` : ""}`.slice(0, 120), quantity: 1, rate: d.amount, rateReliable: true, hsnSac: "", taxRate }],
      },
    },
  };
};

const markPosted = async ({ item, type, doc, number, userId, extra = [] }) => {
  item.status = "POSTED";
  item.posted = { type, id: doc._id, number: number || "", at: new Date(), by: userId, extra };
  item.lastError = "";
  item.history.push({ event: "POSTED", note: `${type} ${number || ""}`.trim(), userId });
  await item.save();
  return item;
};

const postedDoc = async ({ businessId, ref, kind, type }) => {
  const row = await EnterpriseItem.findOne({ businessId, "ref.type": ref.type, "ref.id": ref.id, kind });
  if (!row) return { row: null, id: null };
  return { row, id: row.status === "POSTED" && row.posted.type === type ? row.posted.id : null };
};

// One expense bill from a landlord charge or an office cost, as the accountant confirmed it.
const postBill = async ({ businessId, userId, item, options }) => {
  const sug = suggestion(item) || {};
  const d = item.data;
  if (!item.supplierId) {
    const supplier = await ensureSupplier({ businessId, party: item.kind === "OFFICE_COST" ? { ...item.party, name: d.vendor || item.party.name } : item.party, landlord: item.kind === "LANDLORD_CHARGE" });
    item.supplierId = supplier?._id || null;
  }
  const gstType = ["NONE", "GST_RECORDED", "REVERSE_CHARGE", "EXEMPT"].includes(options.gstType) ? options.gstType : sug.gstType || "NONE";
  const gstRate = num(options.gstRate) ?? sug.gstRate ?? 0;
  const tdsRate = num(options.tdsRate) ?? (item.kind === "LANDLORD_CHARGE" ? sug.tdsRate : null);
  const withTds = item.kind === "LANDLORD_CHARGE" && sug.tdsKind && tdsRate > 0;
  const label = item.kind === "LANDLORD_CHARGE"
    ? `${d.label} - ${item.office.name}${d.periodStart ? ` (${ymd(d.periodStart)}${d.periodEnd ? ` to ${ymd(d.periodEnd)}` : ""})` : ""}`
    : `${d.label || d.costType.replace("_", " ").toLowerCase()} - ${item.office.name}${d.billingMonth ? ` (${d.billingMonth})` : ""}${d.details ? `: ${d.details}` : ""}`;
  const payload = {
    expenseDate: options.date || d.periodStart || d.date || d.dueDate || new Date(),
    category: options.category || sug.category || "Miscellaneous",
    description: label.slice(0, 300),
    vendorName: item.kind === "OFFICE_COST" ? d.vendor : item.party.name,
    supplierId: item.supplierId || undefined,
    amountBeforeTax: d.amount,
    gstEnabled: gstType === "GST_RECORDED",
    gstRate: gstType === "NONE" ? 0 : gstRate,
    gstType,
    supplierInvoiceNumber: text(options.billNumber || d.billNumber || d.billReference, 40),
    supplierGstin: item.party.gstin || "",
    paymentStatus: "UNPAID",
    tdsKind: withTds ? sug.tdsKind : "",
    ...(withTds ? { tdsRate } : {}),
    centre: item.office.name.slice(0, 80),
    notes: [`From CRM ${item.ref.type.toLowerCase()} ${item.ref.id}`, item.agreement.code && `agreement ${item.agreement.code}`, d.notes].filter(Boolean).join("; ").slice(0, 500),
  };
  let expense = await expenses.createExpense({ businessId, userId, payload });
  // An office cost the CRM already shows as paid (electricity, fit-out, stamp duty): the bill goes in paid.
  const alreadyPaid = item.kind === "OFFICE_COST" ? round2(Number(d.amountPaid) || 0) : 0;
  if (alreadyPaid > 0) {
    const payable = round2(Number(expense.totalAmount || 0) - Number(expense.tdsAmount || 0));
    const paid = round2(Math.min(payable, alreadyPaid));
    const status = paid + 0.004 >= payable ? "PAID" : "PARTIAL";
    expense = await expenses.updateExpense({ businessId, expenseId: expense._id, userId, payload: { paidAmount: paid, paymentStatus: status } }) || expense;
  }
  const extra = [];
  // Fit-out into the asset register when the accountant says it is a capital cost.
  if (item.kind === "OFFICE_COST" && d.costType === "FIT_OUT" && options.treatment === "ASSET") {
    const { createAsset } = require("./fixed-asset.service");
    const asset = await createAsset({ businessId, userId, payload: { assetClass: "FIT_OUT", name: `Fit-out - ${item.office.name}`.slice(0, 120), source: "BILL", expenseId: expense._id, putToUseDate: options.putToUseDate || payload.expenseDate } });
    extra.push({ type: "FIXED_ASSET", id: asset._id, number: asset.assetNumber });
  }
  return markPosted({ item, type: "EXPENSE", doc: expense, number: expense.expenseNumber, userId, extra });
};

const postDeposit = async ({ businessId, userId, item }) => {
  const d = item.data;
  const tenant = item.party.side === "TENANT";
  const mode = d.mode === "CASH" ? "CASH" : "BANK";
  const party = tenant ? { customerId: item.customerId } : { supplierId: item.supplierId };
  if (["COLLECTED", "PAID"].includes(d.entryType)) {
    if ((tenant && d.entryType !== "COLLECTED") || (!tenant && d.entryType !== "PAID")) throw new AppError(tenant ? "A tenant deposit is collected, not paid" : "A landlord deposit is paid, not collected", 400);
    const deposit = await deposits.createDeposit({ businessId, userId, payload: {
      direction: tenant ? "RECEIVED" : "GIVEN", ...party, partyName: item.party.name, purpose: "SECURITY", amount: d.amount, date: d.date || new Date(), mode,
      reference: d.reference, agreementEnd: d.expectedSettlementDate || undefined, centre: item.office.name, note: `From CRM ledger ${item.ref.id}${item.agreement.code ? `, agreement ${item.agreement.code}` : ""}`,
    } });
    return markPosted({ item, type: "DEPOSIT", doc: deposit, number: deposit.depositNumber, userId });
  }
  // A refund / deduction / adjustment comes off this party's open deposits for the office, oldest first.
  const kindFor = { REFUND: "REFUND", DEDUCTION: tenant ? "FORFEIT" : "WRITE_OFF", ADJUSTMENT: tenant ? null : "ADJUST_RENT" }[d.entryType];
  if (!kindFor) throw new AppError("A tenant deposit adjusted against rent is set off against the tenant's invoices: use Deposits > Set off in BillStack, then mark this item done (Skip).", 400);
  const open = await Deposit.find({ businessId, direction: tenant ? "RECEIVED" : "GIVEN", status: "OPEN", ...(tenant ? { customerId: item.customerId } : { supplierId: item.supplierId }), centre: item.office.name }).sort({ date: 1 });
  let left = d.amount;
  const touched = [];
  for (const deposit of open) {
    if (left <= 0.004) break;
    const balance = round2(deposit.amount - (deposit.movements || []).filter((m) => !m.undoneAt).reduce((s, m) => s + m.amount, 0));
    const take = round2(Math.min(balance, left));
    if (take <= 0) continue;
    await deposits.addMovement({ businessId, userId, depositId: deposit._id, payload: { kind: kindFor, amount: take, date: d.date || new Date(), mode, note: `From CRM ledger ${item.ref.id}` } });
    touched.push({ type: "DEPOSIT", id: deposit._id, number: deposit.depositNumber, amount: take });
    left = round2(left - take);
  }
  if (!touched.length) throw new AppError("No open deposit of this party for this office to take it from. Post the deposit first.", 409);
  if (left > 0.004) throw new AppError(`The open deposits cover only ${round2(d.amount - left)} of ${d.amount}`, 409);
  const first = await Deposit.findById(touched[0].id);
  return markPosted({ item, type: "DEPOSIT_MOVEMENT", doc: first, number: touched.map((t) => t.number).join(", "), userId, extra: touched });
};

const postTenantPayment = async ({ businessId, userId, item }) => {
  const d = item.data;
  // Every charge the payment settles must have its invoice issued first.
  const targets = [];
  for (const a of d.allocations) {
    const { row, id } = await postedDoc({ businessId, ref: a.ref, kind: "TENANT_CHARGE", type: "INVOICE" });
    if (!id) throw new AppError(`Issue the invoice for ${row ? `${row.data.label} (${row.office.name}, ${ymd(row.data.periodStart || row.data.dueDate)})` : `CRM item ${a.ref.id}`} first`, 409);
    targets.push({ invoiceId: id, amount: round2(a.cash + a.tds), number: row.posted.number });
  }
  if (!item.customerId) throw new AppError("The tenant is not linked to a customer", 400);
  const payment = await payments.createPayment({ businessId, userId, payload: {
    direction: "RECEIVED", customerId: item.customerId, amount: d.amount, tdsAmount: d.tdsAmount, tdsKind: d.tdsAmount > 0 ? "RENT_BUILDING" : "",
    paymentMethod: d.mode, paymentDate: d.date || new Date(), referenceNumber: d.reference, notes: `From CRM transaction ${item.ref.id}`, idempotencyKey: `ENT:${item._id}`,
  } });
  const done = [];
  for (const target of targets) {
    const invoice = await Invoice.findOne({ _id: target.invoiceId, businessId }).select("balanceDue invoiceNumber").lean();
    const amount = round2(Math.min(target.amount, invoice?.balanceDue || 0));
    if (amount <= 0) continue;
    // A retry after a failure part-way must not settle the same invoice twice.
    if (await PaymentAllocation.exists({ businessId, paymentId: payment._id, invoiceId: target.invoiceId })) continue;
    await payments.allocatePayment({ businessId, userId, paymentId: payment._id, payload: { invoiceId: target.invoiceId, allocatedAmount: amount } });
    done.push({ type: "INVOICE", id: target.invoiceId, number: target.number, amount });
  }
  return markPosted({ item, type: "PAYMENT", doc: payment, number: `Receipt ${ymd(payment.paymentDate)}${payment.referenceNumber ? ` ${payment.referenceNumber}` : ""}`, userId, extra: done });
};

const postLandlordPayment = async ({ businessId, userId, item }) => {
  const d = item.data;
  const plan = [];
  for (const a of d.allocations) {
    const { row, id } = await postedDoc({ businessId, ref: a.ref, kind: "LANDLORD_CHARGE", type: "EXPENSE" });
    if (!id) throw new AppError(`Post the landlord bill for ${row ? `${row.data.label} (${row.office.name}, ${ymd(row.data.periodStart || row.data.dueDate)})` : `CRM item ${a.ref.id}`} first`, 409);
    plan.push({ expenseId: id, cash: a.cash, number: row.posted.number });
  }
  if (!plan.length) throw new AppError("This payment settles no landlord bill in the CRM; record it in BillStack by hand and Skip this item", 400);
  const done = [];
  for (const step of plan) {
    const expense = await Expense.findOne({ _id: step.expenseId, businessId });
    if (!expense || expense.status === "CANCELLED") throw new AppError(`Bill ${step.number} is cancelled`, 409);
    const payable = round2(Number(expense.totalAmount || 0) - Number(expense.tdsAmount || 0));
    const paid = round2(Math.min(payable, Number(expense.paidAmount || 0) + step.cash));
    const status = paid <= 0 ? "UNPAID" : paid + 0.004 >= payable ? "PAID" : "PARTIAL";
    await expenses.updateExpense({ businessId, expenseId: expense._id, userId, payload: { paidAmount: paid, paymentStatus: status, paymentMethod: d.mode, referenceNumber: d.reference || expense.referenceNumber } });
    done.push({ type: "EXPENSE", id: expense._id, number: expense.expenseNumber, amount: step.cash });
  }
  const first = await Expense.findById(done[0].id);
  return markPosted({ item, type: "EXPENSE_PAYMENT", doc: first, number: done.map((x) => x.number).join(", "), userId, extra: done });
};

/** The accountant posts one item. options: { gstType, gstRate, tdsRate, category, billNumber, date, treatment: ASSET | EXPENSE }. */
const postItem = async ({ businessId, userId, id, options = {} }) => {
  const item = await loadItem({ businessId, id });
  if (item.status === "POSTED") throw new AppError(`Already posted (${item.posted.number})`, 409);
  if (item.status === "SKIPPED") throw new AppError("This item is skipped; reopen it first", 409);
  if (item.cancelledInCrm) throw new AppError("Cancelled in the CRM", 409);
  try {
    if (item.kind === "TENANT_CHARGE") throw new AppError("A tenant charge is issued from the invoice form: use Review & issue", 400);
    if (item.kind === "OFFICE_COST" && item.data.costType === "FIT_OUT" && !["ASSET", "EXPENSE"].includes(options.treatment)) throw new AppError("Choose: fixed asset (fit-out) or expense", 400);
    if (item.kind === "LANDLORD_CHARGE" || item.kind === "OFFICE_COST") return await postBill({ businessId, userId, item, options });
    if (item.kind === "DEPOSIT") return await postDeposit({ businessId, userId, item });
    if (item.kind === "TENANT_PAYMENT") return await postTenantPayment({ businessId, userId, item });
    return await postLandlordPayment({ businessId, userId, item });
  } catch (error) {
    await EnterpriseItem.updateOne({ _id: item._id }, { $set: { lastError: String(error.message || error).slice(0, 300) } });
    throw error;
  }
};

const skipItem = async ({ businessId, userId, id, reason }) => {
  const item = await loadItem({ businessId, id });
  if (item.status === "POSTED") throw new AppError("A posted item is corrected in the books, not skipped", 409);
  const why = text(reason, 200);
  if (!why) throw new AppError("Say why it is skipped (e.g. entered in BillStack by hand)", 400);
  item.status = "SKIPPED";
  item.skipReason = why;
  item.history.push({ event: "SKIPPED", note: why, userId });
  await item.save();
  return item;
};

const reopenItem = async ({ businessId, userId, id }) => {
  const item = await loadItem({ businessId, id });
  if (item.status !== "SKIPPED") throw new AppError("Only a skipped item can be reopened", 409);
  if (item.cancelledInCrm) throw new AppError("Cancelled in the CRM", 409);
  item.status = "PENDING";
  item.skipReason = "";
  item.history.push({ event: "REOPENED", note: "", userId });
  await item.save();
  return item;
};

/** The accountant has corrected the books after a CRM change. */
const acknowledgeChange = async ({ businessId, userId, id, note }) => {
  const item = await loadItem({ businessId, id });
  if (!item.changedAfterPosting) return item;
  item.changedAfterPosting = false;
  item.history.push({ event: "CHANGE_CHECKED", note: text(note, 200), userId });
  await item.save();
  return item;
};

module.exports = {
  normalizeItem, receiveItems, itemStatuses, listItems, officeSummary, invoiceDraft, postItem, skipItem, reopenItem, acknowledgeChange, suggestion, syncTenantInvoices,
};
