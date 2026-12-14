const asyncHandler = require("../utils/asyncHandler");
const { getBooksSummary } = require("../services/books-summary.service");

// GET /api/integrations/books/summary?from=YYYY-MM-DD&to=YYYY-MM-DD (integration key; read only).
const summaryForCrm = asyncHandler(async (req, res) => {
  res.json({ data: await getBooksSummary({ businessId: req.integrationCredential.businessId, query: req.query }) });
});

module.exports = { summaryForCrm };
