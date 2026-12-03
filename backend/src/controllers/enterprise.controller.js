// Enterprise inbox: the CRM sends its managed-office records here (integration key); the
// accountant reviews and posts them into the books (owner / admin / accountant).
const asyncHandler = require("../utils/asyncHandler");
const { writeAuditLog } = require("../services/audit.service");
const enterprise = require("../services/enterprise.service");

const receive = asyncHandler(async (req, res) => {
  const results = await enterprise.receiveItems({ credential: req.integrationCredential, items: req.body?.items });
  await writeAuditLog({ req, businessId: req.integrationCredential.businessId, action: "ENTERPRISE_ITEMS_RECEIVED", entityType: "ENTERPRISE_ITEM", metadata: { count: results.length, failed: results.filter((r) => !r.ok).length } });
  res.json({ data: results });
});

const status = asyncHandler(async (req, res) => {
  res.json({ data: await enterprise.itemStatuses({ credential: req.integrationCredential, refs: req.body?.refs }) });
});

const list = asyncHandler(async (req, res) => {
  res.json({ data: await enterprise.listItems({ businessId: req.tenant.businessId, query: req.query }) });
});

const offices = asyncHandler(async (req, res) => {
  res.json({ data: await enterprise.officeSummary({ businessId: req.tenant.businessId }) });
});

const invoiceDraft = asyncHandler(async (req, res) => {
  res.json({ data: await enterprise.invoiceDraft({ businessId: req.tenant.businessId, id: req.params.id }) });
});

const post = asyncHandler(async (req, res) => {
  const item = await enterprise.postItem({ businessId: req.tenant.businessId, userId: req.user._id, id: req.params.id, options: req.body || {} });
  await writeAuditLog({ req, action: "ENTERPRISE_ITEM_POSTED", entityType: "ENTERPRISE_ITEM", entityId: item._id, metadata: { kind: item.kind, posted: item.posted?.type, number: item.posted?.number } });
  res.json({ data: item });
});

const skip = asyncHandler(async (req, res) => {
  const item = await enterprise.skipItem({ businessId: req.tenant.businessId, userId: req.user._id, id: req.params.id, reason: req.body?.reason });
  await writeAuditLog({ req, action: "ENTERPRISE_ITEM_SKIPPED", entityType: "ENTERPRISE_ITEM", entityId: item._id, metadata: { reason: item.skipReason } });
  res.json({ data: item });
});

const reopen = asyncHandler(async (req, res) => {
  res.json({ data: await enterprise.reopenItem({ businessId: req.tenant.businessId, userId: req.user._id, id: req.params.id }) });
});

const acknowledge = asyncHandler(async (req, res) => {
  res.json({ data: await enterprise.acknowledgeChange({ businessId: req.tenant.businessId, userId: req.user._id, id: req.params.id, note: req.body?.note }) });
});

module.exports = { receive, status, list, offices, invoiceDraft, post, skip, reopen, acknowledge };
