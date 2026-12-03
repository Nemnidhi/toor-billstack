const express = require("express");
const controller = require("../controllers/enterprise.controller");
const authMiddleware = require("../middlewares/auth.middleware");
const tenantMiddleware = require("../middlewares/tenant.middleware");
const { permit } = require("../middlewares/role.middleware");
const { requireActiveSubscription } = require("../middlewares/subscription.middleware");

const router = express.Router();
router.use(authMiddleware, tenantMiddleware, requireActiveSubscription());
const readers = permit("owner", "admin", "accountant", "auditor");
const posters = permit("owner", "admin", "accountant");

router.get("/items", readers, controller.list);
router.get("/offices", readers, controller.offices);
router.get("/items/:id/invoice-draft", posters, controller.invoiceDraft);
router.post("/items/:id/post", posters, controller.post);
router.post("/items/:id/skip", posters, controller.skip);
router.post("/items/:id/reopen", posters, controller.reopen);
router.post("/items/:id/acknowledge", posters, controller.acknowledge);

module.exports = router;
