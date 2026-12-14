// The books summary the CRM's Finance page reads (14 Dec 2026).
// The arithmetic needs no database. The last test does, and is skipped without one:
//   TEST_MONGO_URI="mongodb://127.0.0.1:27027/billstack_books_summary_test?replicaSet=rs0&directConnection=true" node --test tests/books-summary.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const { buildBooksSummary, getBooksSummary, parsePeriod, streamOf } = require("../src/services/books-summary.service");

const now = new Date("2026-12-14T06:00:00Z");
const period = { from: "2026-12-01", to: "2026-12-31" };
const invoice = (over = {}) => ({
  _id: crypto.randomUUID(), customerId: "c1", status: "issued", paymentStatus: "unpaid", invoiceDate: new Date("2026-12-05T00:00:00Z"), dueDate: new Date("2026-12-10T00:00:00Z"),
  grandTotal: 11800, totalTax: 1800, amountPaid: 0, balanceDue: 11800, lineItems: [], ...over,
});
const coworking = { crmSourceRef: { sourceType: "board", billingPurpose: "RENT" } };
const payment = (over = {}) => ({ _id: crypto.randomUUID(), status: "POSTED", direction: "RECEIVED", amount: 5000, tdsAmount: 0, paymentDate: new Date("2026-12-08T00:00:00Z"), ...over });

test("an invoice goes to the work it was for", () => {
  assert.equal(streamOf({ crmSourceRef: { sourceType: "coworking-contract", billingPurpose: "RENT" } }), "COWORKING");
  assert.equal(streamOf({ crmSourceRef: { sourceType: "ENTERPRISE_OBLIGATION", billingPurpose: "RENT" } }), "ENTERPRISE");
  assert.equal(streamOf({ crmSourceRef: { sourceType: "lead", billingPurpose: "BROKERAGE" } }), "BROKERAGE");
  assert.equal(streamOf({ lineItems: [{ productName: "Coworking Space Rental - Cabin 204" }] }), "COWORKING");
  assert.equal(streamOf({ customerId: "c9", lineItems: [{ productName: "Printer paper" }] }, { customerStreams: new Map([["c9", "ENTERPRISE"]]) }), "ENTERPRISE");
  assert.equal(streamOf({ lineItems: [{ productName: "Consulting" }] }), "OTHER");
});

test("invoiced leaves out drafts, cancelled and sample invoices; the period is Indian dates", () => {
  const out = buildBooksSummary({ ...period, now, invoices: [
    invoice(coworking),
    invoice({ ...coworking, status: "draft" }), invoice({ ...coworking, status: "cancelled", paymentStatus: "cancelled", balanceDue: 0 }), invoice({ ...coworking, isSampleData: true }),
    invoice({ ...coworking, invoiceDate: new Date("2026-11-30T18:30:00Z") }), // 1 Dec in India
    invoice({ ...coworking, invoiceDate: new Date("2026-11-20T00:00:00Z"), dueDate: new Date("2027-01-01T00:00:00Z") }),
  ] });
  assert.equal(out.streams.COWORKING.invoices, 2);
  assert.equal(out.streams.COWORKING.invoiced, 23600);
  assert.equal(out.streams.COWORKING.taxable, 20000);
  assert.equal(out.streams.COWORKING.outstanding, 35400, "owed today on every live invoice, whatever its date");
  assert.equal(out.streams.COWORKING.overdue, 23600);
  assert.equal(out.total.invoiced, 23600);
});

test("received is what reached an invoice in the period: TDS included, undone and other months' money not", () => {
  const inv = invoice(coworking);
  const inDec = payment({ amount: 4500, tdsAmount: 500 });
  const inNov = payment({ amount: 2000, paymentDate: new Date("2026-11-25T00:00:00Z") });
  const undoneOne = payment({ amount: 1000 });
  const allocations = [inDec, inNov, undoneOne].map((p, i) => ({ _id: `a${i}`, paymentId: p._id, invoiceId: inv._id, allocatedAmount: p.amount + (p.tdsAmount || 0) }));
  const out = buildBooksSummary({ ...period, now, invoices: [inv], allocations, payments: [inDec, inNov, undoneOne], reversals: [{ allocationId: "a2", amount: 1000 }] });
  assert.equal(out.streams.COWORKING.received, 5000);
  assert.equal(out.streams.COWORKING.tds, 500);
  assert.equal(out.streams.COWORKING.outstanding, 4800, "11,800 less 5,000 and 2,000");
});

test("an old invoice marked paid with no receipt counts on its own date", () => {
  const out = buildBooksSummary({ ...period, now, invoices: [invoice({ ...coworking, amountPaid: 11800, balanceDue: 0, paymentStatus: "paid" })] });
  assert.equal(out.streams.COWORKING.received, 11800);
  assert.equal(out.streams.COWORKING.outstanding, 0);
});

test("a wrong period is refused", () => {
  for (const bad of [{}, { from: "2026-12-01" }, { from: "2026-02-30", to: "2026-03-01" }, { from: "2026-12-31", to: "2026-12-01" }]) {
    assert.throws(() => parsePeriod(bad), (error) => error.statusCode === 400);
  }
});

test("read from real records: one company only, customers known by their CRM link", async (t) => {
  if (!process.env.TEST_MONGO_URI) return t.skip("set TEST_MONGO_URI to a throw-away replica-set database");
  assert.match(process.env.TEST_MONGO_URI, /_test(\?|$)/, "never a live database");
  await mongoose.connect(process.env.TEST_MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  const Business = require("../src/models/Business");
  const User = require("../src/models/User");
  const Customer = require("../src/models/Customer");
  const Invoice = require("../src/models/Invoice");
  const Mapping = require("../src/models/IntegrationCustomerMapping");
  const payments = require("../src/services/payment.service");
  const uid = crypto.randomBytes(5).toString("hex");
  const make = async (name) => {
    const business = await Business.create({ name: `${name} ${uid}`, slug: `${name}-${uid}`.toLowerCase(), deploymentMode: "SELF_HOSTED", invoiceNumbering: { prefix: "INV", format: "INV-{YYYY}-{0001}", nextSequence: 1 } });
    const user = await User.create({ businessId: business._id, name, email: `${name}-${uid}@example.com`, password: "x".repeat(20), role: "owner" });
    const customer = await Customer.create({ businessId: business._id, name: `${name} client` });
    const inv = await Invoice.create({
      businessId: business._id, customerId: customer._id, invoiceNumber: `INV-${name}-${uid}`, invoiceDate: new Date("2026-12-05T00:00:00Z"), dueDate: new Date("2026-12-10T00:00:00Z"),
      customerDetails: { name: customer.name }, businessDetails: { name: business.name }, lineItems: [{ productName: "Monthly services", quantity: 1, rate: 10000, taxRate: 18, taxableAmount: 10000, tax: 1800, itemTotal: 11800 }],
      subtotal: 10000, totalTax: 1800, grandTotal: 11800, amountPaid: 0, balanceDue: 11800, paymentStatus: "unpaid", status: "issued", createdBy: user._id,
    });
    return { business, user, customer, inv };
  };
  const toor = await make("toor");
  await make("other");
  await Mapping.create({ businessId: toor.business._id, credentialId: new mongoose.Types.ObjectId(), source: "CRM", externalId: "toor:abc:coworking-client:1", customerId: toor.customer._id });
  const receipt = await payments.createPayment({ businessId: toor.business._id, userId: toor.user._id, payload: { direction: "RECEIVED", amount: 4000, customerId: toor.customer._id, paymentDate: "2026-12-07" } });
  await payments.allocatePayment({ businessId: toor.business._id, userId: toor.user._id, paymentId: receipt._id, payload: { invoiceId: toor.inv._id, allocatedAmount: 4000 } });
  const out = await getBooksSummary({ businessId: toor.business._id, query: period, now });
  assert.deepEqual(out.streams.COWORKING, { invoices: 1, invoiced: 11800, taxable: 10000, tax: 1800, received: 4000, tds: 0, outstanding: 7800, overdue: 7800 });
  assert.equal(out.total.invoiced, 11800, "the other company's invoice is not counted");
});
