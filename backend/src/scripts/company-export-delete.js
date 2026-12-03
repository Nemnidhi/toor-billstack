/* eslint-disable no-console */
/**
 * Take one company out of this server: export everything it holds, then (separately) delete it.
 * Built 3 Dec 2026 for the NEMNIDHI company left on OOR's server (owner: copy it to our PC, then delete).
 *
 *   node src/scripts/company-export-delete.js export <companyId> <folder>
 *       Read-only. Writes <folder>/<collection>.ejson (one document per line, Extended JSON so ids
 *       and dates survive), the company's uploaded files under <folder>/files/, and manifest.json
 *       with the counts. Nothing on the server changes.
 *   node src/scripts/company-export-delete.js delete <companyId> <folder>
 *       Preview: what would be deleted, checked against the export's manifest.
 *   node src/scripts/company-export-delete.js delete <companyId> <folder> --apply
 *       Deletes, but only if every count still matches the export (nothing new since).
 *
 * "Everything it holds": the company record, every document in every collection whose businessId is
 * the company, and the sign-ins whose home company it is (with their refresh tokens and any access
 * grants they hold elsewhere). Refuses when another company sits under it (billingParentId) or a
 * sign-in of it is the only owner / admin of another company. Uploaded files are deleted only when
 * no other company's records name them.
 */
require("../config/load-env")();
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const { BSON } = require("mongodb");

const [, , MODE, COMPANY, FOLDER] = process.argv;
const APPLY = process.argv.includes("--apply");
const UPLOADS_ROOT = path.join(process.cwd(), "uploads");

const fail = (message) => { console.error(`STOPPED: ${message}`); process.exit(1); };
if (!["export", "delete"].includes(MODE) || !/^[a-f\d]{24}$/i.test(String(COMPANY || "")) || !FOLDER) {
  fail("usage: company-export-delete.js export|delete <companyId> <folder> [--apply]");
}
const companyId = new mongoose.Types.ObjectId(COMPANY);
const folder = path.resolve(FOLDER);

/** Every "/uploads/..." path named anywhere in a document. */
const uploadPaths = (value, out = new Set()) => {
  if (typeof value === "string") { if (/^\/uploads\/[\w./-]+$/.test(value) && !value.includes("..")) out.add(value); return out; }
  if (Array.isArray(value)) { value.forEach((v) => uploadPaths(v, out)); return out; }
  if (value && typeof value === "object" && !(value instanceof mongoose.Types.ObjectId) && !(value instanceof Date)) Object.values(value).forEach((v) => uploadPaths(v, out));
  return out;
};

/** What the company holds, collection by collection (filters, not documents). */
const plan = async (db) => {
  const business = await db.collection("businesses").findOne({ _id: companyId });
  if (!business) fail(`no company ${COMPANY} on this server`);
  const children = await db.collection("businesses").countDocuments({ billingParentId: companyId });
  if (children) fail(`${children} other company/companies sit under ${business.name}; move or remove them first`);
  const users = await db.collection("users").find({ businessId: companyId }, { projection: { _id: 1, email: 1 } }).toArray();
  const userIds = users.map((u) => u._id);
  const collections = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith("system.")).sort();
  const parts = [{ collection: "businesses", filter: { _id: companyId } }];
  for (const name of collections) {
    if (name === "businesses") continue;
    parts.push({ collection: name, filter: { businessId: companyId } });
  }
  if (userIds.length) {
    // Its sign-ins' sessions and grants to other companies (the grants inside it are in the businessId part).
    if (collections.includes("refreshtokens")) parts.push({ collection: "refreshtokens", filter: { userId: { $in: userIds }, businessId: { $ne: companyId } }, label: "sign-ins' sessions elsewhere" });
    if (collections.includes("businessmemberships")) parts.push({ collection: "businessmemberships", filter: { userId: { $in: userIds }, businessId: { $ne: companyId } }, label: "sign-ins' access to other companies" });
  }
  for (const part of parts) part.count = await db.collection(part.collection).countDocuments(part.filter);
  return { business, users, parts: parts.filter((p) => p.count > 0) };
};

/** Would removing these sign-ins leave another company with no owner / admin? */
const orphanCheck = async (db, userIds) => {
  if (!userIds.length) return;
  const grants = await db.collection("businessmemberships").find({ userId: { $in: userIds }, businessId: { $ne: companyId }, role: { $in: ["owner", "admin"] } }).toArray();
  for (const grant of grants) {
    const others = await db.collection("businessmemberships").countDocuments({ businessId: grant.businessId, role: { $in: ["owner", "admin"] }, userId: { $nin: userIds } });
    const homeAdmins = await db.collection("users").countDocuments({ businessId: grant.businessId, role: { $in: ["owner", "admin"] }, isActive: { $ne: false } });
    if (!others && !homeAdmins) {
      const other = await db.collection("businesses").findOne({ _id: grant.businessId }, { projection: { name: 1 } });
      fail(`a sign-in of this company is the only owner / admin of ${other?.name || grant.businessId}; give that company another admin first`);
    }
  }
};

const run = async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const db = mongoose.connection.db;
  const { business, users, parts } = await plan(db);
  const total = parts.reduce((s, p) => s + p.count, 0);
  console.log(`Company: ${business.name} (${COMPANY})`);
  console.log(`Sign-ins whose home it is: ${users.map((u) => u.email).join(", ") || "none"}`);
  parts.forEach((p) => console.log(`  ${p.collection}${p.label ? ` (${p.label})` : ""}: ${p.count}`));
  console.log(`  total documents: ${total}`);

  if (MODE === "export") {
    if (fs.existsSync(folder) && fs.readdirSync(folder).length) fail(`${folder} is not empty; choose a new folder`);
    fs.mkdirSync(path.join(folder, "files"), { recursive: true });
    const files = new Set();
    const manifest = { company: { id: COMPANY, name: business.name }, exportedAt: new Date().toISOString(), users: users.map((u) => u.email), parts: [], files: [] };
    for (const part of parts) {
      const file = `${part.collection}${part.label ? ".elsewhere" : ""}.ejson`;
      const out = fs.createWriteStream(path.join(folder, file));
      let n = 0;
      for await (const doc of db.collection(part.collection).find(part.filter)) {
        out.write(`${BSON.EJSON.stringify(doc, { relaxed: false })}\n`);
        uploadPaths(doc, files);
        n += 1;
      }
      await new Promise((resolve) => out.end(resolve));
      manifest.parts.push({ collection: part.collection, label: part.label || "", filter: BSON.EJSON.serialize(part.filter, { relaxed: false }), file, count: n });
    }
    for (const rel of files) {
      const src = path.join(process.cwd(), rel);
      if (!src.startsWith(UPLOADS_ROOT) || !fs.existsSync(src)) { manifest.files.push({ path: rel, copied: false }); continue; }
      const dest = path.join(folder, "files", rel.replace(/^\/uploads\//, ""));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      manifest.files.push({ path: rel, copied: true, bytes: fs.statSync(dest).size });
    }
    fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifest, null, 2));
    console.log(`Exported ${manifest.parts.reduce((s, p) => s + p.count, 0)} documents and ${manifest.files.filter((f) => f.copied).length} files to ${folder}. Nothing on the server changed.`);
    return;
  }

  // delete
  const manifestFile = path.join(folder, "manifest.json");
  if (!fs.existsSync(manifestFile)) fail(`no export at ${folder}; run export first`);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  if (manifest.company?.id !== COMPANY) fail("that export is of another company");
  for (const part of parts) {
    const saved = manifest.parts.find((p) => p.collection === part.collection && (p.label || "") === (part.label || ""));
    if (!saved || saved.count !== part.count) fail(`${part.collection}${part.label ? ` (${part.label})` : ""} has ${part.count} now but the export has ${saved?.count ?? 0}; export again`);
    const lines = fs.readFileSync(path.join(folder, saved.file), "utf8").split("\n").filter(Boolean).length;
    if (lines !== saved.count) fail(`${saved.file} holds ${lines} documents, the manifest says ${saved.count}; export again`);
  }
  await orphanCheck(db, users.map((u) => u._id));

  // Files: only those no other company's records name.
  const named = new Set(manifest.files.filter((f) => f.copied).map((f) => f.path));
  const keepFiles = new Set();
  for (const rel of named) {
    const elsewhere = await db.collection("businesses").countDocuments({ _id: { $ne: companyId }, $or: [{ logoUrl: rel }, { signatureUrl: rel }] });
    if (elsewhere) keepFiles.add(rel);
  }
  const dropFiles = [...named].filter((rel) => !keepFiles.has(rel));
  console.log(`Files to delete: ${dropFiles.length}${keepFiles.size ? ` (kept, another company uses them: ${[...keepFiles].join(", ")})` : ""}`);

  if (!APPLY) { console.log("PREVIEW: nothing was deleted. Add --apply to delete."); return; }
  for (const part of parts) {
    const result = await db.collection(part.collection).deleteMany(part.filter);
    console.log(`  deleted ${result.deletedCount} from ${part.collection}${part.label ? ` (${part.label})` : ""}`);
  }
  for (const rel of dropFiles) {
    const file = path.join(process.cwd(), rel);
    if (file.startsWith(UPLOADS_ROOT) && fs.existsSync(file)) fs.unlinkSync(file);
  }
  console.log(`DONE: ${business.name} is deleted from this server. The export at ${folder} is the only copy here.`);
};

run()
  .catch((error) => { console.error(`STOPPED: ${error.message}`); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
