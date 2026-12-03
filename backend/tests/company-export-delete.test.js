// company-export-delete.js against a throw-away replica-set database:
//   TEST_MONGO_URI="mongodb://127.0.0.1:27027/billstack_company_delete_test?replicaSet=rs0&directConnection=true" node --test tests/company-export-delete.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const mongoose = require("mongoose");

const MONGO_URI = process.env.TEST_MONGO_URI;
const SCRIPT = path.join(__dirname, "..", "src", "scripts", "company-export-delete.js");
const oid = () => new mongoose.Types.ObjectId();

let work;
let db;
const ids = {};
const run = (...args) => {
  try {
    return { ok: true, out: execFileSync(process.execPath, [SCRIPT, ...args], { cwd: work, env: { ...process.env, MONGO_URI, BILLSTACK_ENV_FILE: path.join(work, "none.env") }, encoding: "utf8" }) };
  } catch (error) {
    return { ok: false, out: `${error.stdout || ""}${error.stderr || ""}` };
  }
};

test.before(async () => {
  assert.ok(MONGO_URI, "Set TEST_MONGO_URI to a throw-away replica-set database");
  assert.ok(!/27018\/billstack(\?|$)/.test(MONGO_URI), "Refusing to run against the live BillStack database");
  await mongoose.connect(MONGO_URI);
  db = mongoose.connection.db;
  await db.dropDatabase();
  work = fs.mkdtempSync(path.join(os.tmpdir(), "company-delete-"));
  fs.mkdirSync(path.join(work, "uploads", "logos"), { recursive: true });
  Object.assign(ids, { gone: oid(), keep: oid(), goneUser: oid(), keepUser: oid() });
  // The keeping company's logo was uploaded by the going company's sign-in (its file name starts with that id).
  const goneLogo = `/uploads/logos/${ids.gone}-1-a.png`;
  const keepLogo = `/uploads/logos/${ids.gone}-2-b.png`;
  fs.writeFileSync(path.join(work, goneLogo), "gone-logo");
  fs.writeFileSync(path.join(work, keepLogo), "keep-logo");
  await db.collection("businesses").insertMany([
    { _id: ids.gone, name: "NEMNIDHI", logoUrl: goneLogo },
    { _id: ids.keep, name: "THE OFFICE ON RENT", logoUrl: keepLogo },
  ]);
  await db.collection("users").insertMany([
    { _id: ids.goneUser, businessId: ids.gone, email: "info@gone.test", role: "owner" },
    { _id: ids.keepUser, businessId: ids.keep, email: "admin@keep.test", role: "owner" },
  ]);
  await db.collection("invoices").insertMany([{ businessId: ids.gone, invoiceNumber: "N-1", date: new Date("2026-11-01") }, { businessId: ids.keep, invoiceNumber: "T-1" }]);
  await db.collection("quotes").insertOne({ businessId: ids.gone, quoteNumber: "Q-1", items: [{ name: "Website" }] });
  await db.collection("businessmemberships").insertMany([
    { userId: ids.goneUser, businessId: ids.keep, role: "admin" },
    { userId: ids.keepUser, businessId: ids.gone, role: "admin" },
  ]);
  await db.collection("refreshtokens").insertOne({ userId: ids.goneUser, businessId: ids.keep, tokenHash: "x" });
});

test.after(async () => {
  if (db) await db.dropDatabase();
  await mongoose.disconnect();
  if (work) fs.rmSync(work, { recursive: true, force: true });
});

test("export copies everything, delete removes only that company and keeps a logo another company uses", async () => {
  const out = path.join(work, "export");
  const exported = run("export", String(ids.gone), out);
  assert.ok(exported.ok, exported.out);
  const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8"));
  const count = (c, label = "") => manifest.parts.find((p) => p.collection === c && p.label === label)?.count || 0;
  assert.equal(count("businesses"), 1);
  assert.equal(count("users"), 1);
  assert.equal(count("invoices"), 1);
  assert.equal(count("quotes"), 1);
  assert.equal(count("businessmemberships"), 1);
  assert.equal(count("businessmemberships", "sign-ins' access to other companies"), 1);
  assert.equal(count("refreshtokens", "sign-ins' sessions elsewhere"), 1);
  assert.match(fs.readFileSync(path.join(out, "invoices.ejson"), "utf8"), /"\$date"/, "dates kept as dates");
  assert.equal(fs.readFileSync(path.join(out, "files", "logos", `${ids.gone}-1-a.png`), "utf8"), "gone-logo");
  assert.equal(run("export", String(ids.gone), out).ok, false, "never writes over an export");

  const preview = run("delete", String(ids.gone), out);
  assert.ok(preview.ok, preview.out);
  assert.match(preview.out, /PREVIEW/);
  assert.equal(await db.collection("invoices").countDocuments({ businessId: ids.gone }), 1, "preview deletes nothing");

  await db.collection("invoices").insertOne({ businessId: ids.gone, invoiceNumber: "N-2" });
  assert.match(run("delete", String(ids.gone), out, "--apply").out, /export again/, "refuses when something was added after the export");
  await db.collection("invoices").deleteOne({ invoiceNumber: "N-2" });

  const applied = run("delete", String(ids.gone), out, "--apply");
  assert.ok(applied.ok, applied.out);
  assert.equal(await db.collection("businesses").countDocuments({ _id: ids.gone }), 0);
  assert.equal(await db.collection("users").countDocuments({ _id: ids.goneUser }), 0);
  assert.equal(await db.collection("invoices").countDocuments({ businessId: ids.gone }), 0);
  assert.equal(await db.collection("quotes").countDocuments({}), 0);
  assert.equal(await db.collection("businessmemberships").countDocuments({}), 0);
  assert.equal(await db.collection("refreshtokens").countDocuments({}), 0);
  // The other company is untouched.
  assert.equal(await db.collection("businesses").countDocuments({ _id: ids.keep }), 1);
  assert.equal(await db.collection("invoices").countDocuments({ businessId: ids.keep }), 1);
  assert.equal(await db.collection("users").countDocuments({ _id: ids.keepUser }), 1);
  assert.ok(!fs.existsSync(path.join(work, "uploads", "logos", `${ids.gone}-1-a.png`)), "its own logo is deleted");
  assert.ok(fs.existsSync(path.join(work, "uploads", "logos", `${ids.gone}-2-b.png`)), "a logo another company uses is kept");
});

test("refuses to leave another company without an owner or admin", async () => {
  const lone = oid();
  const solo = oid();
  const user = oid();
  await db.collection("businesses").insertMany([{ _id: lone, name: "Leaving" }, { _id: solo, name: "Depends on it" }]);
  await db.collection("users").insertOne({ _id: user, businessId: lone, email: "only@admin.test", role: "owner" });
  await db.collection("businessmemberships").insertOne({ userId: user, businessId: solo, role: "admin" });
  const out = path.join(work, "export2");
  assert.ok(run("export", String(lone), out).ok);
  const result = run("delete", String(lone), out, "--apply");
  assert.equal(result.ok, false);
  assert.match(result.out, /only owner \/ admin of Depends on it/);
  assert.equal(await db.collection("businesses").countDocuments({ _id: lone }), 1);
});
