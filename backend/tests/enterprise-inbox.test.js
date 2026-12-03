// Enterprise inbox (3 Dec 2026): the CRM's managed-office records become BillStack documents only
// when the accountant posts them. Needs a replica-set MongoDB:
//   TEST_MONGO_URI="mongodb://127.0.0.1:27027/billstack_enterprise_test?replicaSet=rs0&directConnection=true" node --test tests/enterprise-inbox.test.js
// The test database is dropped at the end. Never point it at a live database.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const mongoose = require("mongoose");

const Business = require("../src/models/Business");
const User = require("../src/models/User");
const Customer = require("../src/models/Customer");
const Supplier = require("../src/models/Supplier");
const Invoice = require("../src/models/Invoice");
const Expense = require("../src/models/Expense");
const Deposit = require("../src/models/Deposit");
const FixedAsset = require("../src/models/FixedAsset");
const EnterpriseItem = require("../src/models/EnterpriseItem");
const IntegrationCredential = require("../src/models/IntegrationCredential");
const accounting = require("../src/services/accounting.service");
const enterprise = require("../src/services/enterprise.service");
const { createCustomerLedgerEntryOnce } = require("../src/services/ledger.service");

const MONGO_URI = process.env.TEST_MONGO_URI;

test.before(async () => {
  assert.ok(MONGO_URI, "Set TEST_MONGO_URI to a throw-away replica-set database");
  assert.ok(!/27018\/billstack(\?|$)/.test(MONGO_URI), "Refusing to run against the live BillStack database");
  await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 5000 });
});

test.after(async () => {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

const setup = async () => {
  const uid = crypto.randomBytes(6).toString("hex");
  const business = await Business.create({
    name: `THE OFFICE ON RENT ${uid}`, slug: `toor-${uid}`, deploymentMode: "SELF_HOSTED", billingEntityCode: "",
    gstTaxId: "23CGZPB7175E1Z5", gstConfiguration: { enabled: true, gstin: "23CGZPB7175E1Z5", stateCode: "23" },
    invoiceNumbering: { prefix: "INV", format: "INV-{YYYY}-{0001}", nextSequence: 1 },
  });
  const user = await User.create({ businessId: business._id, name: `U ${uid}`, email: `u-${uid}@example.com`, password: "x".repeat(20), role: "owner" });
  const credential = await IntegrationCredential.create({ businessId: business._id, name: "CRM", source: "CRM", keyPrefix: `k${uid}`, keyHash: uid, createdBy: user._id });
  return { business, user, credential, uid };
};

const office = { id: "off1", code: "ENT-001", name: "Gravity Mall 4th floor" };
const landlord = { side: "OWNER", id: "own1", name: "Sharma Properties", pan: "ABCPS1234K" };
const tenant = { side: "TENANT", id: "ten1", name: "Acme Tech Pvt Ltd", gstin: "23ABCDE1234F1Z5", pan: "ABCDE1234F", address: "Vijay Nagar, Indore" };

const issueTenantInvoice = async ({ business, user, item, draft }) => {
  // What the invoice form does when the accountant issues the prefilled draft.
  const invoice = await Invoice.create({
    businessId: business._id, customerId: draft.customerId, invoiceNumber: `INV-${crypto.randomBytes(3).toString("hex")}`,
    invoiceDate: new Date("2026-12-01T00:00:00Z"), dueDate: new Date("2026-12-05T00:00:00Z"),
    customerDetails: { name: tenant.name }, businessDetails: { name: business.name },
    lineItems: [{ productName: draft.billingContext.prefill.lineItems[0].productName, quantity: 1, rate: 100000, taxRate: 18, taxableAmount: 100000, taxAmount: 18000, tax: 18000, itemTotal: 118000 }],
    subtotal: 100000, totalTax: 18000, gstBreakup: { cgst: 9000, sgst: 9000, igst: 0, taxableValue: 100000 }, grandTotal: 118000, amountPaid: 0, balanceDue: 118000,
    paymentStatus: "unpaid", status: "issued", crmSourceRef: draft.billingContext.sourceRef, createdBy: user._id,
  });
  await createCustomerLedgerEntryOnce({ businessId: business._id, customerId: draft.customerId, eventType: "INVOICE", amount: 118000, direction: "DEBIT", invoiceId: invoice._id, sourceKey: `INVOICE:${invoice._id}:DEBIT`, createdBy: user._id });
  await accounting.postInvoiceJournalEntry({ invoice, business, userId: user._id });
  return invoice;
};

test("records arrive once, wait for the accountant, and a bad row is reported without stopping the rest", async () => {
  const { business, credential } = await setup();
  const rent = { ref: { type: "OBLIGATION", id: "ob1" }, kind: "LANDLORD_CHARGE", office, party: landlord, charge: { type: "RENT", amount: 80000, periodStart: "2026-12-01", periodEnd: "2026-12-31", dueDate: "2026-12-05", tdsPercent: 10 } };
  const results = await enterprise.receiveItems({ credential, items: [rent, { ref: { type: "OBLIGATION", id: "bad" }, kind: "NOPE", office }] });
  assert.equal(results[0].ok, true); assert.equal(results[0].outcome, "created"); assert.equal(results[0].status, "PENDING");
  assert.equal(results[1].ok, false);
  const again = await enterprise.receiveItems({ credential, items: [rent] });
  assert.equal(again[0].outcome, "unchanged");
  assert.equal(await EnterpriseItem.countDocuments({ businessId: business._id }), 1);
  assert.equal(await Expense.countDocuments({ businessId: business._id }), 0, "nothing is booked until posted");
  const supplier = await Supplier.findOne({ businessId: business._id, supplierName: landlord.name });
  assert.equal(supplier.tdsKind, "RENT_BUILDING");
});

test("a landlord charge posts as a bill with TDS on rent and reverse charge when the landlord has no GSTIN", async () => {
  const { business, user, credential } = await setup();
  await enterprise.receiveItems({ credential, items: [{ ref: { type: "OBLIGATION", id: "ob2" }, kind: "LANDLORD_CHARGE", office, party: landlord, charge: { type: "RENT", amount: 80000, periodStart: "2026-12-01", tdsPercent: 10 } }] });
  const { rows } = await enterprise.listItems({ businessId: business._id });
  assert.equal(rows[0].suggestion.gstType, "REVERSE_CHARGE");
  assert.equal(rows[0].suggestion.tdsRate, 10);
  const item = await enterprise.postItem({ businessId: business._id, userId: user._id, id: rows[0]._id, options: {} });
  assert.equal(item.status, "POSTED");
  const bill = await Expense.findById(item.posted.id);
  assert.equal(bill.gstType, "REVERSE_CHARGE");
  assert.equal(bill.tdsAmount, 8000);
  assert.equal(bill.category, "Rent");
  assert.equal(bill.centre, office.name);
  await assert.rejects(enterprise.postItem({ businessId: business._id, userId: user._id, id: rows[0]._id }), /Already posted/);

  // The CRM pays the landlord 72,000 (80,000 less 8,000 TDS): the bill is paid.
  await enterprise.receiveItems({ credential, items: [{ ref: { type: "TRANSACTION", id: "tx1" }, kind: "LANDLORD_PAYMENT", office, party: landlord, payment: { date: "2026-12-05", amount: 72000, tdsAmount: 8000, mode: "BANK_TRANSFER", reference: "UTR1", allocations: [{ ref: { type: "OBLIGATION", id: "ob2" }, cash: 72000, tds: 8000 }] } }] });
  const pay = await EnterpriseItem.findOne({ businessId: business._id, "ref.id": "tx1" });
  await enterprise.postItem({ businessId: business._id, userId: user._id, id: pay._id });
  const paid = await Expense.findById(item.posted.id);
  assert.equal(paid.paymentStatus, "PAID");
  assert.equal(paid.paidAmount, 72000);
});

test("tenant charge -> prefilled invoice -> matched back; the tenant's payment with TDS settles it", async () => {
  const { business, user, credential } = await setup();
  await enterprise.receiveItems({ credential, items: [{ ref: { type: "OBLIGATION", id: "ob3" }, kind: "TENANT_CHARGE", office, party: tenant, agreement: { id: "ag1", code: "TA-1" }, charge: { type: "RENT", amount: 100000, gstPercent: 18, periodStart: "2026-12-01", periodEnd: "2026-12-31", dueDate: "2026-12-05" } }] });
  const charge = await EnterpriseItem.findOne({ businessId: business._id, "ref.id": "ob3" });
  const customer = await Customer.findById(charge.customerId);
  assert.equal(customer.gstNumber, tenant.gstin);
  await assert.rejects(enterprise.postItem({ businessId: business._id, userId: user._id, id: charge._id }), /invoice form/);

  // The payment cannot be posted before the invoice exists.
  await enterprise.receiveItems({ credential, items: [{ ref: { type: "TRANSACTION", id: "tx2" }, kind: "TENANT_PAYMENT", office, party: tenant, payment: { date: "2026-12-06", amount: 108000, tdsAmount: 10000, mode: "UPI", allocations: [{ ref: { type: "OBLIGATION", id: "ob3" }, cash: 108000, tds: 10000 }] } }] });
  const receipt = await EnterpriseItem.findOne({ businessId: business._id, "ref.id": "tx2" });
  await assert.rejects(enterprise.postItem({ businessId: business._id, userId: user._id, id: receipt._id }), /Issue the invoice/);

  const draft = await enterprise.invoiceDraft({ businessId: business._id, id: charge._id });
  assert.equal(draft.billingContext.sourceRef.sourceType, "ENTERPRISE_OBLIGATION");
  assert.equal(draft.billingContext.prefill.centre, office.name);
  assert.equal(draft.billingContext.prefill.lineItems[0].rate, 100000);
  const invoice = await issueTenantInvoice({ business, user, item: charge, draft });
  const { rows } = await enterprise.listItems({ businessId: business._id, query: { kind: "TENANT_CHARGE" } });
  assert.equal(rows[0].status, "POSTED"); assert.equal(rows[0].posted.number, invoice.invoiceNumber);

  await enterprise.postItem({ businessId: business._id, userId: user._id, id: receipt._id });
  const settled = await Invoice.findById(invoice._id);
  assert.equal(settled.balanceDue, 0);
  assert.equal(settled.paymentStatus, "paid");

  const summary = await enterprise.officeSummary({ businessId: business._id });
  assert.equal(summary[0].tenantCharges, 100000);
  assert.equal(summary[0].received, 118000);
});

test("deposits both sides, a refund off the open deposit, and fit-out into the asset register", async () => {
  const { business, user, credential } = await setup();
  await enterprise.receiveItems({ credential, items: [
    { ref: { type: "LEDGER", id: "d1" }, kind: "DEPOSIT", office, party: tenant, deposit: { entryType: "COLLECTED", amount: 300000, date: "2026-11-01", mode: "BANK_TRANSFER" } },
    { ref: { type: "LEDGER", id: "d2" }, kind: "DEPOSIT", office, party: landlord, deposit: { entryType: "PAID", amount: 240000, date: "2026-11-01" } },
    { ref: { type: "LEDGER", id: "d3" }, kind: "DEPOSIT", office, party: tenant, deposit: { entryType: "REFUND", amount: 50000, date: "2026-12-10" } },
    { ref: { type: "LEDGER", id: "f1" }, kind: "OFFICE_COST", office, party: { name: "Interiors Co" }, cost: { type: "FIT_OUT", amount: 500000, gstPercent: 18, date: "2026-11-15", vendor: "Interiors Co", billNumber: "IC-77" } },
  ] });
  const byRef = async (id) => EnterpriseItem.findOne({ businessId: business._id, "ref.id": id });
  // A refund before the deposit is in the books is refused.
  await assert.rejects(enterprise.postItem({ businessId: business._id, userId: user._id, id: (await byRef("d3"))._id }), /No open deposit/);
  await enterprise.postItem({ businessId: business._id, userId: user._id, id: (await byRef("d1"))._id });
  await enterprise.postItem({ businessId: business._id, userId: user._id, id: (await byRef("d2"))._id });
  await enterprise.postItem({ businessId: business._id, userId: user._id, id: (await byRef("d3"))._id });
  const received = await Deposit.findOne({ businessId: business._id, direction: "RECEIVED" });
  assert.equal(received.amount, 300000);
  assert.equal(received.movements.length, 1);
  assert.equal(received.movements[0].amount, 50000);
  assert.equal(await Deposit.countDocuments({ businessId: business._id, direction: "GIVEN" }), 1);

  const fit = await byRef("f1");
  await assert.rejects(enterprise.postItem({ businessId: business._id, userId: user._id, id: fit._id }), /fixed asset/);
  const posted = await enterprise.postItem({ businessId: business._id, userId: user._id, id: fit._id, options: { treatment: "ASSET" } });
  assert.equal(posted.posted.type, "EXPENSE");
  assert.equal(posted.posted.extra[0].type, "FIXED_ASSET");
  const asset = await FixedAsset.findById(posted.posted.extra[0].id);
  assert.equal(asset.assetClass, "FIT_OUT");
});

test("a change in the CRM after posting is flagged, a skip needs a reason, a CRM cancel skips a pending item", async () => {
  const { business, user, credential } = await setup();
  const elec = (amount, cancelled = false) => ({ ref: { type: "LEDGER", id: "e1" }, kind: "OFFICE_COST", office, party: { name: "MPPKVVCL" }, cancelled, cost: { type: "ELECTRICITY", amount, billingMonth: "2026-11", date: "2026-12-02" } });
  await enterprise.receiveItems({ credential, items: [elec(12000)] });
  const item = await EnterpriseItem.findOne({ businessId: business._id, "ref.id": "e1" });
  await enterprise.postItem({ businessId: business._id, userId: user._id, id: item._id });
  await enterprise.receiveItems({ credential, items: [elec(12500)] });
  let fresh = await EnterpriseItem.findById(item._id);
  assert.equal(fresh.status, "POSTED"); assert.equal(fresh.changedAfterPosting, true);
  await enterprise.acknowledgeChange({ businessId: business._id, userId: user._id, id: item._id, note: "bill edited" });
  fresh = await EnterpriseItem.findById(item._id);
  assert.equal(fresh.changedAfterPosting, false);

  await enterprise.receiveItems({ credential, items: [{ ...elec(9000), ref: { type: "LEDGER", id: "e2" } }] });
  const second = await EnterpriseItem.findOne({ businessId: business._id, "ref.id": "e2" });
  await assert.rejects(enterprise.skipItem({ businessId: business._id, userId: user._id, id: second._id, reason: "" }), /why/);
  await enterprise.receiveItems({ credential, items: [{ ...elec(9000, true), ref: { type: "LEDGER", id: "e2" } }] });
  assert.equal((await EnterpriseItem.findById(second._id)).status, "SKIPPED");
});

test("an office cost the CRM shows as paid goes in as a paid (or part-paid) bill", async () => {
  const { business, user, credential } = await setup();
  const cost = (id, amount, amountPaid) => ({ ref: { type: "LEDGER", id }, kind: "OFFICE_COST", office, party: { name: "MPPKVVCL" }, cost: { type: "ELECTRICITY", amount, amountPaid, paymentDate: "2026-12-02", billingMonth: "2026-11", date: "2026-12-01" } });
  await enterprise.receiveItems({ credential, items: [cost("p1", 8400, 8400), cost("p2", 8400, 4000), cost("p3", 8400, 0)] });
  const status = async (id) => {
    const item = await EnterpriseItem.findOne({ businessId: business._id, "ref.id": id });
    const posted = await enterprise.postItem({ businessId: business._id, userId: user._id, id: item._id });
    const expense = await Expense.findById(posted.posted.id).lean();
    return [expense.paymentStatus, expense.paidAmount];
  };
  assert.deepEqual(await status("p1"), ["PAID", 8400]);
  assert.deepEqual(await status("p2"), ["PARTIAL", 4000]);
  assert.deepEqual(await status("p3"), ["UNPAID", 0]);
});
