// Read-only: which company each sign-in opens, each company's logo and mode, and any product or
// quotation line that names Nemnidhi / website / software (items another company's work left behind).
// Run: sudo -u billstack bash -c 'cd /home/billstack/apps/toor-billstack/backend && node src/scripts/brand-check.js'
require("../config/load-env")();
const mongoose = require("mongoose");
const Business = require("../models/Business");
const BusinessMembership = require("../models/BusinessMembership");
const Product = require("../models/Product");
const Quote = require("../models/Quote");
const Invoice = require("../models/Invoice");
const User = require("../models/User");

const WORDS = /nemnidhi|website|software|web\s*app|mobile\s*app|crm|seo|digital/i;

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const businesses = await Business.find({}, "name billingEntityCode deploymentMode logoUrl signatureUrl gstTaxId").lean();
  const names = new Map(businesses.map((b) => [String(b._id), b.name]));
  console.log("\nCOMPANIES");
  for (const b of businesses) {
    const [quotes, invoices, products] = await Promise.all([
      Quote.countDocuments({ businessId: b._id }), Invoice.countDocuments({ businessId: b._id }), Product.countDocuments({ businessId: b._id }),
    ]);
    console.log(`- ${b.name} [${b.billingEntityCode || "-"}] mode=${b.deploymentMode || "-"} logo=${b.logoUrl ? "yes" : "NO"} signature=${b.signatureUrl ? "yes" : "no"} GSTIN=${b.gstTaxId ? "yes" : "no"} | quotes ${quotes}, invoices ${invoices}, products ${products}  id=${b._id}`);
  }

  console.log("\nSIGN-INS (home company -> extra companies)");
  const users = await User.find({}, "name email role businessId isActive").lean();
  const memberships = await BusinessMembership.find({}, "userId businessId role status").lean();
  for (const u of users) {
    const extra = memberships.filter((m) => String(m.userId) === String(u._id) && String(m.businessId) !== String(u.businessId))
      .map((m) => `${names.get(String(m.businessId)) || m.businessId} (${m.role}${m.status ? `, ${m.status}` : ""})`);
    console.log(`- ${u.email} ${u.role}${u.isActive === false ? " OFF" : ""}: ${names.get(String(u.businessId)) || u.businessId}${extra.length ? ` + ${extra.join("; ")}` : ""}`);
  }

  console.log("\nPRODUCTS / SERVICES naming Nemnidhi, website, software ...");
  const products = await Product.find({ $or: [{ name: WORDS }, { description: WORDS }] }, "businessId name isActive archived").lean();
  products.forEach((p) => console.log(`- ${names.get(String(p.businessId))}: "${p.name}"${p.isActive === false || p.archived ? " (inactive)" : ""}`));
  if (!products.length) console.log("- none");

  console.log("\nQUOTATION LINES naming them");
  const quotes = await Quote.find({ "lineItems.productName": WORDS }, "businessId quoteNumber status lineItems.productName createdAt").lean();
  quotes.forEach((q) => console.log(`- ${names.get(String(q.businessId))}: ${q.quoteNumber} (${q.status}) ${q.lineItems.map((l) => l.productName).filter((n) => WORDS.test(n)).join(", ")}`));
  if (!quotes.length) console.log("- none");
  await mongoose.disconnect();
})().catch((error) => { console.error(error.message); process.exit(1); });
