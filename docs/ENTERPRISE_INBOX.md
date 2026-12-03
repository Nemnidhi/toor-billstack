# Enterprise inbox (CRM enterprise module → BillStack)

Built 3 Dec 2026. The CRM's enterprise module (managed offices: a landlord lease and a tenant agreement per office) sends its money records to BillStack. **Nothing is booked automatically.** Each record waits in **Enterprise offices** (sidebar, Finance) until the accountant posts it, as the owner decided:

| Owner's decision (3 Dec 2026) | How it works |
|---|---|
| Tenant invoices are drafts the accountant issues | **Review & issue** opens the normal invoice form, prefilled: tenant, line, rate, GST rate, due date, and the office as centre. The CRM reference on the invoice stops a second invoice for the same charge. |
| Payments are typed in the CRM; BillStack receives them | Tenant and landlord payments arrive with their allocations (cash + TDS per charge) and are posted against the invoices and bills. |
| Fit-out: asset or expense not decided yet | Posting a fit-out asks for one or the other. *Fixed asset* puts the bill into the asset register (class Fit-out / leasehold improvements). *Expense* can still be moved into the register later from Accounting › Year end. |
| Everything goes under TOOR | The CRM's integration key belongs to the TOOR company. |

## What each record becomes

| kind | Posted as |
|---|---|
| `TENANT_CHARGE` | An invoice, issued from the invoice form. The tenant is created or updated as a customer (GSTIN, PAN, address). |
| `LANDLORD_CHARGE` | A bill (expense) under the landlord as supplier: TDS on rent (194-I, 10% suggested, from the agreement), and GST charged, or **reverse charge** when the landlord has no GSTIN (suggested, to be confirmed with the CA). |
| `DEPOSIT` | `COLLECTED` (tenant) → deposit received (2410). `PAID` (landlord) → deposit given (1210). `REFUND`, `DEDUCTION` and `ADJUSTMENT` come off this party's open deposits for the office. A tenant deposit adjusted against rent is set off from Deposits by hand. |
| `OFFICE_COST` | A bill: fit-out, electricity (Utilities), registration or stamp duty (Taxes & Fees), legal fees, other. |
| `TENANT_PAYMENT` | A receipt with the tenant's TDS (TDS receivable, matched to 26AS later), allocated to the invoices of the charges it settles. Those invoices must be issued first. |
| `LANDLORD_PAYMENT` | The cash is added to the paid amount of the landlord bills it settles. Those bills must be posted first. |

If the CRM changes or cancels a record **after** it was posted, BillStack does not change the books. The item is flagged *Changed in CRM*; the accountant corrects the document, then clicks **Mark checked**. A record cancelled before posting is skipped.

## API for the CRM

The CRM uses the same integration key it already uses for customers and invoice handoffs (`x-billstack-api-key`).

`POST /api/integrations/enterprise/items` — at most 100 per call. Sending the same record again changes nothing, unless its figures changed.

```json
{ "items": [ {
  "ref": { "type": "OBLIGATION | LEDGER | TRANSACTION", "id": "<CRM _id>" },
  "kind": "TENANT_CHARGE | LANDLORD_CHARGE | DEPOSIT | OFFICE_COST | TENANT_PAYMENT | LANDLORD_PAYMENT",
  "cancelled": false,
  "updatedAt": "2026-12-03T10:00:00Z",
  "office": { "id": "...", "code": "ENT-001", "name": "Gravity Mall 4th floor" },
  "agreement": { "id": "...", "code": "TA-12" },
  "party": { "side": "TENANT | OWNER", "id": "...", "name": "...", "legalName": "...", "gstin": "", "pan": "", "address": "", "email": "", "phone": "" },
  "charge":  { "type": "RENT | MAINTENANCE | PARKING | UTILITIES | REPAIRS | OTHER", "label": "Rent", "periodStart": "2026-12-01", "periodEnd": "2026-12-31", "dueDate": "2026-12-05", "amount": 100000, "gstPercent": 18, "gstAmount": 18000, "tdsPercent": 10, "tdsExpected": 10000, "billReference": "" },
  "deposit": { "entryType": "COLLECTED | PAID | REFUND | DEDUCTION | ADJUSTMENT", "amount": 300000, "date": "2026-11-01", "mode": "BANK_TRANSFER", "reference": "", "expectedSettlementDate": "" },
  "cost":    { "type": "FIT_OUT | ELECTRICITY | REGISTRATION | STAMP_DUTY | LEGAL_FEES | OTHER", "label": "", "date": "", "dueDate": "", "amount": 0, "gstPercent": 0, "gstAmount": 0, "vendor": "", "billNumber": "", "billingMonth": "2026-11", "details": "", "amountPaid": 0, "paymentDate": "" },
  "payment": { "date": "2026-12-06", "amount": 108000, "tdsAmount": 10000, "mode": "UPI", "reference": "UTR...", "allocations": [ { "ref": { "type": "OBLIGATION", "id": "..." }, "cash": 108000, "tds": 10000 } ] },
  "notes": ""
} ] }
```

Send only the section that matches `kind`. Amounts are rupees **before GST**, except payments, which carry the cash received or paid. A `REQUIRED` deposit row (the agreed amount, no money) and `TAX` ledger rows (the CRM's own TDS/GST checks) are not sent.

The answer has one row per item, in order: `{ ref, ok, outcome: created | updated | unchanged, status: PENDING | POSTED | SKIPPED, changedAfterPosting, posted: { type, number } }`. A bad row gives `ok: false` with an `error`, and the other rows still go through.

`POST /api/integrations/enterprise/status` with `{ "refs": [ { "type", "id" } ] }` returns the same rows. The CRM uses it to show the BillStack bill or invoice number back on its records.

An office cost with `amountPaid` goes in as a paid bill (or part-paid when less than the bill less TDS).

## CRM side (built 3 Dec 2026, branch feat/enterprise-billstack)

- **C1.** `enterpriseBillstack.service.js` sends every 10 minutes (ENTERPRISE_BILLSTACK_SYNC_INTERVAL_MS; off with ENTERPRISE_BILLSTACK_SYNC=false): charges due within ENTERPRISE_BILLSTACK_LEAD_DAYS (7) or already started, deposits, costs and payments, dated from ENTERPRISE_BILLSTACK_FROM (1 Dec 2026; older records are in the books by hand). Only new or changed records go; a record that disappears is sent once as cancelled. The office page has an **In the books** tab with the invoice / bill number and a **Send now** button (Admin / Manager).
- **C2.** A new high-severity enterprise reminder goes on WhatsApp (`enterprise_alert`) to the office's assigned member, or the Admin / Managers when nobody is assigned (ENTERPRISE_WHATSAPP_ALERTS = high / medium / low / off). A payment recorded to a landlord sends `landlord_payment_advice`; the CRM never claims the landlord's consent (owner, 3 Dec 2026), so the WhatsApp app sends only to landlords who opted in. Both stay silent until a template is chosen.
