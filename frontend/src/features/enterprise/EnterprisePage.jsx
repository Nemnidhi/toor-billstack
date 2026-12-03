// Enterprise inbox: the CRM's managed-office records (tenant and landlord charges, deposits,
// fit-out / electricity / agreement costs, payments) waiting to go into the books. Nothing is booked
// until the accountant posts it here; a tenant charge opens the invoice form, prefilled.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { RefreshCw } from "lucide-react";
import api from "../../api/axios";
import { authStore } from "../../store/authStore";

const card = "rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900";
const th = "px-3 py-2 text-left text-[11px] font-bold uppercase tracking-wide text-slate-500";
const thr = "px-3 py-2 text-right text-[11px] font-bold uppercase tracking-wide text-slate-500";
const td = "px-3 py-2 align-top text-xs text-slate-700 dark:text-slate-300";
const tdr = "px-3 py-2 text-right align-top text-xs tabular-nums text-slate-700 dark:text-slate-300";
const input = "rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200";
const button = "flex items-center gap-1.5 rounded-xl bg-brand-600 px-3 py-1.5 text-xs font-bold text-white shadow-sm hover:bg-brand-700 disabled:opacity-50";
const ghost = "flex items-center gap-1.5 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800";
const errorText = (err) => err?.response?.data?.message || err?.message || "Something went wrong";
const day = (v) => (v ? new Date(v).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }) : "-");
const rupees = (v) => `₹ ${Number(v || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const KIND_FILTERS = [["", "All"], ["TENANT_CHARGE", "Tenant charges"], ["LANDLORD_CHARGE", "Landlord charges"], ["DEPOSIT", "Deposits"], ["OFFICE_COST", "Office costs"], ["TENANT_PAYMENT", "Tenant payments"], ["LANDLORD_PAYMENT", "Landlord payments"]];
const GST_TYPES = [["NONE", "No GST"], ["GST_RECORDED", "GST charged by landlord / vendor"], ["REVERSE_CHARGE", "Reverse charge (we pay the GST)"], ["EXEMPT", "Exempt"]];

const describe = (row) => {
  const d = row.data || {};
  if (row.kind === "TENANT_CHARGE" || row.kind === "LANDLORD_CHARGE") return `${d.label || d.chargeType}${d.periodStart ? ` · ${day(d.periodStart)}${d.periodEnd ? ` – ${day(d.periodEnd)}` : ""}` : ""}`;
  if (row.kind === "DEPOSIT") return `${{ COLLECTED: "Collected from tenant", PAID: "Paid to landlord", REFUND: "Refund", DEDUCTION: "Deduction", ADJUSTMENT: "Adjusted against rent" }[d.entryType] || d.entryType}`;
  if (row.kind === "OFFICE_COST") return `${{ FIT_OUT: "Fit-out", ELECTRICITY: "Electricity", REGISTRATION: "Registration", STAMP_DUTY: "Stamp duty", LEGAL_FEES: "Legal fees" }[d.costType] || d.label || "Cost"}${d.billingMonth ? ` · ${d.billingMonth}` : ""}${d.vendor ? ` · ${d.vendor}` : ""}`;
  return `${d.mode || ""}${d.reference ? ` · ${d.reference}` : ""}${d.tdsAmount ? ` · TDS ${rupees(d.tdsAmount)}` : ""}`;
};

const PostPanel = ({ row, onDone, onCancel }) => {
  const s = row.suggestion || {};
  const [form, setForm] = useState({ gstType: s.gstType || "NONE", gstRate: s.gstRate ?? 0, tdsRate: s.tdsRate ?? "", category: s.category || "", billNumber: row.data?.billNumber || row.data?.billReference || "", treatment: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const bill = row.kind === "LANDLORD_CHARGE" || row.kind === "OFFICE_COST";
  const fitOut = row.kind === "OFFICE_COST" && row.data?.costType === "FIT_OUT";
  const set = (key) => (event) => setForm((current) => ({ ...current, [key]: event.target.value }));
  const submit = async () => {
    setBusy(true); setError("");
    try {
      const body = bill ? { gstType: form.gstType, gstRate: Number(form.gstRate || 0), category: form.category, billNumber: form.billNumber, ...(row.kind === "LANDLORD_CHARGE" ? { tdsRate: form.tdsRate === "" ? 0 : Number(form.tdsRate) } : {}), ...(fitOut ? { treatment: form.treatment } : {}) } : {};
      await api.post(`/enterprise/items/${row._id}/post`, body);
      onDone();
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  return (
    <div className="mt-2 rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-700 dark:bg-slate-950">
      {bill ? (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          <label className="text-xs">GST<select className={`${input} mt-1 w-full`} value={form.gstType} onChange={set("gstType")}>{GST_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          {form.gstType !== "NONE" && form.gstType !== "EXEMPT" ? <label className="text-xs">GST rate %<input className={`${input} mt-1 w-full`} type="number" min="0" max="28" value={form.gstRate} onChange={set("gstRate")} /></label> : null}
          {row.kind === "LANDLORD_CHARGE" ? <label className="text-xs">TDS on rent % (0 = none)<input className={`${input} mt-1 w-full`} type="number" min="0" max="30" value={form.tdsRate} onChange={set("tdsRate")} /></label> : null}
          <label className="text-xs">Landlord / vendor bill no.<input className={`${input} mt-1 w-full`} value={form.billNumber} onChange={set("billNumber")} /></label>
          {fitOut ? (
            <label className="text-xs">Fit-out is<select className={`${input} mt-1 w-full`} value={form.treatment} onChange={set("treatment")}><option value="">Choose…</option><option value="ASSET">A fixed asset (fit-out, depreciated)</option><option value="EXPENSE">An expense this year</option></select></label>
          ) : null}
        </div>
      ) : <p className="text-xs text-slate-600 dark:text-slate-400">{row.kind === "DEPOSIT" ? "Books the deposit (or the refund / deduction off the open deposit of this party and office)." : row.kind === "TENANT_PAYMENT" ? "Records the receipt (with the TDS the tenant deducted) and settles the tenant's invoices it pays." : "Marks the landlord's bills paid by this payment."}</p>}
      {s.note ? <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">{s.note}</p> : null}
      {fitOut ? <p className="mt-2 text-xs text-slate-500">Not sure yet? Post it as an expense now; it can be moved into the asset register later from Accounting › Year end.</p> : null}
      {error ? <p className="mt-2 text-xs font-semibold text-red-600">{error}</p> : null}
      <div className="mt-3 flex gap-2">
        <button type="button" className={button} disabled={busy || (fitOut && !form.treatment)} onClick={submit}>{busy ? "Posting…" : "Post to the books"}</button>
        <button type="button" className={ghost} onClick={onCancel}>Close</button>
      </div>
    </div>
  );
};

const EnterprisePage = () => {
  const navigate = useNavigate();
  const { user } = authStore();
  const canPost = ["owner", "admin", "accountant"].includes(user?.role);
  const [tab, setTab] = useState("inbox");
  const [status, setStatus] = useState("PENDING");
  const [kind, setKind] = useState("");
  const [data, setData] = useState({ rows: [], counts: {} });
  const [offices, setOffices] = useState([]);
  const [open, setOpen] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const [items, summary] = await Promise.all([
        api.get("/enterprise/items", { params: { status: status === "CHANGED" ? "" : status, changed: status === "CHANGED" ? "true" : undefined, kind: kind || undefined } }),
        api.get("/enterprise/offices"),
      ]);
      setData(items.data.data); setOffices(summary.data.data);
    } catch (err) { setError(errorText(err)); } finally { setLoading(false); }
  }, [status, kind]);
  useEffect(() => { load(); }, [load]);

  const issueInvoice = async (row) => {
    setError("");
    try {
      const { data: response } = await api.get(`/enterprise/items/${row._id}/invoice-draft`);
      const draft = response.data;
      sessionStorage.setItem("billstack-invoice-handoff-customer", draft.customerId || "");
      sessionStorage.setItem("billstack-invoice-billing-context", JSON.stringify(draft.billingContext));
      navigate("/dashboard/invoices?action=create");
    } catch (err) { setError(errorText(err)); }
  };
  const act = async (row, path, body) => {
    setError("");
    try { await api.post(`/enterprise/items/${row._id}/${path}`, body); await load(); } catch (err) { setError(errorText(err)); }
  };
  const skip = (row) => {
    const reason = window.prompt("Why skip this item? (e.g. already entered in BillStack by hand)");
    if (reason) act(row, "skip", { reason });
  };

  const counts = data.counts || {};
  const totals = useMemo(() => offices.reduce((t, o) => ({ tenant: t.tenant + o.tenantCharges, landlord: t.landlord + o.landlordCharges, costs: t.costs + o.officeCosts, margin: t.margin + o.margin }), { tenant: 0, landlord: 0, costs: 0, margin: 0 }), [offices]);

  return (
    <div className="space-y-5">
      <section className={card}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-lg font-bold text-slate-900 dark:text-white">Enterprise offices</h1>
            <p className="mt-1 max-w-3xl text-xs text-slate-500">Rent, deposits, fit-out, electricity and payments of the managed offices, sent by the CRM. Nothing is in the books until it is posted here. Tenant charges open the invoice form, ready to check and issue.</p>
          </div>
          <button type="button" className={ghost} onClick={load} disabled={loading}><RefreshCw size={14} /> Refresh</button>
        </div>
        <div className="mt-4 flex flex-wrap gap-2 text-xs">
          {[["inbox", "Inbox"], ["offices", "By office"]].map(([key, label]) => <button key={key} type="button" className={tab === key ? button : ghost} onClick={() => setTab(key)}>{label}</button>)}
        </div>
        {error ? <p className="mt-3 text-xs font-semibold text-red-600">{error}</p> : null}
      </section>

      {tab === "offices" ? (
        <section className={`${card} overflow-x-auto`}>
          <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
            <thead><tr><th className={th}>Office</th><th className={thr}>Tenant billed</th><th className={thr}>Landlord billed</th><th className={thr}>Office costs</th><th className={thr}>Margin</th><th className={thr}>Received</th><th className={thr}>Paid</th><th className={thr}>Deposit held</th><th className={thr}>Deposit given</th><th className={thr}>Waiting</th></tr></thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {offices.map((o) => (
                <tr key={o.officeId}>
                  <td className={td}><span className="font-semibold">{o.name || o.code}</span>{o.code ? <span className="block text-[11px] text-slate-500">{o.code}</span> : null}</td>
                  <td className={tdr}>{rupees(o.tenantCharges)}</td><td className={tdr}>{rupees(o.landlordCharges)}</td><td className={tdr}>{rupees(o.officeCosts)}</td>
                  <td className={`${tdr} font-semibold ${o.margin < 0 ? "text-red-600" : "text-emerald-700"}`}>{rupees(o.margin)}</td>
                  <td className={tdr}>{rupees(o.received)}</td><td className={tdr}>{rupees(o.paid)}</td><td className={tdr}>{rupees(o.depositFromTenant)}</td><td className={tdr}>{rupees(o.depositToLandlord)}</td><td className={tdr}>{o.pending}</td>
                </tr>
              ))}
              {offices.length ? (
                <tr className="font-semibold"><td className={td}>All offices</td><td className={tdr}>{rupees(totals.tenant)}</td><td className={tdr}>{rupees(totals.landlord)}</td><td className={tdr}>{rupees(totals.costs)}</td><td className={tdr}>{rupees(totals.margin)}</td><td className={td} colSpan={5} /></tr>
              ) : <tr><td className={td} colSpan={10}>Nothing from the CRM yet.</td></tr>}
            </tbody>
          </table>
          <p className="mt-3 text-[11px] text-slate-500">Amounts before GST. Margin = tenant billed − landlord billed − office costs (fit-out included at cost, whether or not it is capitalised).</p>
        </section>
      ) : (
        <section className={card}>
          <div className="flex flex-wrap items-center gap-2">
            {[["PENDING", `Waiting (${counts.pending || 0})`], ["POSTED", `Posted (${counts.posted || 0})`], ["CHANGED", `Changed in CRM (${counts.changed || 0})`], ["SKIPPED", `Skipped (${counts.skipped || 0})`]].map(([key, label]) => (
              <button key={key} type="button" className={status === key ? button : ghost} onClick={() => setStatus(key)}>{label}</button>
            ))}
            <select className={input} value={kind} onChange={(event) => setKind(event.target.value)}>{KIND_FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          </div>
          <div className="mt-4 overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
              <thead><tr><th className={th}>Date</th><th className={th}>Office</th><th className={th}>Type</th><th className={th}>Party</th><th className={th}>Details</th><th className={thr}>Amount</th><th className={th}>In the books</th><th className={th} /></tr></thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {data.rows.map((row) => (
                  <tr key={row._id}>
                    <td className={td}>{day(row.date)}</td>
                    <td className={td}>{row.office?.name}</td>
                    <td className={td}>{row.kindLabel}</td>
                    <td className={td}>{row.party?.name}{row.party?.gstin ? <span className="block text-[11px] text-slate-500">{row.party.gstin}</span> : null}</td>
                    <td className={td}>
                      {describe(row)}
                      {row.changedAfterPosting ? <span className="mt-1 block text-[11px] font-semibold text-amber-700">Changed in the CRM after posting: correct the {row.posted?.type?.toLowerCase().replace("_", " ")} {row.posted?.number}, then mark checked.</span> : null}
                      {row.lastError && row.status === "PENDING" ? <span className="mt-1 block text-[11px] text-red-600">{row.lastError}</span> : null}
                      {row.status === "SKIPPED" ? <span className="mt-1 block text-[11px] text-slate-500">Skipped: {row.skipReason}</span> : null}
                      {open === row._id ? <PostPanel row={row} onCancel={() => setOpen("")} onDone={() => { setOpen(""); load(); }} /> : null}
                    </td>
                    <td className={tdr}>{rupees(row.amount)}</td>
                    <td className={td}>{row.status === "POSTED" ? <span className="font-semibold text-emerald-700">{row.posted?.number}</span> : row.status === "SKIPPED" ? "—" : "Waiting"}</td>
                    <td className={`${td} whitespace-nowrap`}>
                      {canPost && row.status === "PENDING" ? (
                        <div className="flex flex-wrap gap-1.5">
                          {row.kind === "TENANT_CHARGE" ? <button type="button" className={button} onClick={() => issueInvoice(row)}>Review &amp; issue</button> : <button type="button" className={button} onClick={() => setOpen(open === row._id ? "" : row._id)}>Post…</button>}
                          <button type="button" className={ghost} onClick={() => skip(row)}>Skip</button>
                        </div>
                      ) : null}
                      {canPost && row.status === "SKIPPED" && row.skipReason !== "Cancelled in the CRM" ? <button type="button" className={ghost} onClick={() => act(row, "reopen")}>Reopen</button> : null}
                      {canPost && row.changedAfterPosting ? <button type="button" className={ghost} onClick={() => act(row, "acknowledge", { note: "corrected" })}>Mark checked</button> : null}
                    </td>
                  </tr>
                ))}
                {!data.rows.length ? <tr><td className={td} colSpan={8}>{loading ? "Loading…" : "Nothing here."}</td></tr> : null}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
};

export default EnterprisePage;
