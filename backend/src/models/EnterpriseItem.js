// One record the CRM's enterprise module (managed offices: landlord lease + tenant agreement)
// sends to the books: a tenant charge, a landlord charge, a deposit movement, an office cost
// (fit-out, electricity, agreement costs) or a payment. It waits in the Enterprise inbox until the
// accountant posts it (owner's decision 3 Dec 2026: tenant invoices are drafts the accountant
// issues; payments are typed in the CRM and received here). Posting makes an ordinary BillStack
// invoice / bill / deposit / receipt, so reports, GST and TDS see it like anything else.
const mongoose = require("mongoose");

const KINDS = ["TENANT_CHARGE", "LANDLORD_CHARGE", "DEPOSIT", "OFFICE_COST", "TENANT_PAYMENT", "LANDLORD_PAYMENT"];
const REF_TYPES = ["OBLIGATION", "LEDGER", "TRANSACTION"];
const STATUSES = ["PENDING", "POSTED", "SKIPPED"];

const schema = new mongoose.Schema(
  {
    businessId: { type: mongoose.Schema.Types.ObjectId, ref: "Business", required: true, index: true, immutable: true },
    credentialId: { type: mongoose.Schema.Types.ObjectId, ref: "IntegrationCredential", default: null },
    ref: {
      type: { type: String, enum: REF_TYPES, required: true },
      id: { type: String, required: true, trim: true },
    },
    kind: { type: String, enum: KINDS, required: true, index: true },
    office: { id: { type: String, default: "" }, code: { type: String, default: "" }, name: { type: String, default: "" } },
    agreement: { id: { type: String, default: "" }, code: { type: String, default: "" } },
    party: {
      side: { type: String, default: "" },
      id: { type: String, default: "" },
      name: { type: String, default: "" },
      gstin: { type: String, default: "" },
      pan: { type: String, default: "" },
      address: { type: String, default: "" },
      email: { type: String, default: "" },
      phone: { type: String, default: "" },
    },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", default: null },
    supplierId: { type: mongoose.Schema.Types.ObjectId, ref: "Supplier", default: null },
    // The kind's own figures, as the CRM sent them (see enterprise.service.js normalizeItem).
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
    amount: { type: Number, default: 0 },
    date: { type: Date, default: null },
    cancelledInCrm: { type: Boolean, default: false },
    crmUpdatedAt: { type: Date, default: null },
    payloadHash: { type: String, default: "" },
    status: { type: String, enum: STATUSES, default: "PENDING", index: true },
    // The CRM changed or cancelled the record after it was posted: the accountant corrects the books.
    changedAfterPosting: { type: Boolean, default: false },
    posted: {
      type: { type: String, default: "" },
      id: { type: mongoose.Schema.Types.ObjectId, default: null },
      number: { type: String, default: "" },
      at: { type: Date, default: null },
      by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      extra: { type: [mongoose.Schema.Types.Mixed], default: [] },
    },
    skipReason: { type: String, default: "" },
    lastError: { type: String, default: "" },
    history: {
      type: [{ at: { type: Date, default: Date.now }, event: String, note: String, userId: { type: mongoose.Schema.Types.ObjectId, default: null } }],
      default: [],
    },
  },
  { timestamps: true }
);

schema.index({ businessId: 1, "ref.type": 1, "ref.id": 1 }, { unique: true });
schema.index({ businessId: 1, "office.id": 1, kind: 1 });

module.exports = mongoose.model("EnterpriseItem", schema);
module.exports.KINDS = KINDS;
module.exports.REF_TYPES = REF_TYPES;
