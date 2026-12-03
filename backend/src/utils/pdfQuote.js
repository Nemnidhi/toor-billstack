// The quotation PDF, laid out like the tax invoice (pdfInvoice.js): the company's logo, address, GSTIN
// and contacts, the customer's address and GSTIN, SAC per line, the CGST / SGST or IGST split, the
// amount in words, the signature and the terms. A quotation is not a tax invoice, so it carries no
// payment rows and says "QUOTATION".
const pdfMake = require("pdfmake/build/pdfmake");
const pdfFonts = require("pdfmake/build/vfs_fonts");
const { states } = require("../../../shared/gst-policy.cjs");
const { loadUploadedImage, resolveItemHsnSac, amountInWords } = require("./pdfInvoice");

pdfMake.vfs = pdfFonts;

const compact = (value) => String(value || "").trim();
const numeric = (value) => Number(value || 0);
const money = (value) => numeric(value).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatDate = (value) => (value ? new Date(value).toLocaleDateString("en-GB") : "");
const optionalLine = (label, value) => (compact(value) ? { text: [{ text: `${label}: `, bold: true }, compact(value)], margin: [0, 1, 0, 1] } : null);
const cell = (text = "", options = {}) => ({ text, ...options });
const blueCell = (text, options = {}) => cell(text, { fillColor: "#d9effb", ...options });
const borderLayout = {
  hLineColor: () => "#111827", vLineColor: () => "#111827",
  hLineWidth: () => 0.75, vLineWidth: () => 0.75,
  paddingLeft: () => 5, paddingRight: () => 5, paddingTop: () => 5, paddingBottom: () => 5,
};

// The Office On Rent's own details, used only where the company profile has not filled them yet.
const TOOR = {
  name: "THE OFFICE ON RENT",
  gstin: "23CGZPB7175E1Z5",
  address: "Gravity Mall, Vijay Nagar, Indore, Madhya Pradesh - 452010",
  phone: "83495-23485",
  email: "info@theofficeonrent.com",
  logoUrl: "/uploads/logos/6ab5011de114ca233484c92e-1791194584876-d1fb73ff55a65b7590585ad4.png",
};

const lineTaxable = (item) => numeric(item.taxableAmount) || numeric(item.rate) * numeric(item.quantity || 1) - numeric(item.discount);

const buildQuotePdfDefinition = ({ quote, business = {} }) => {
  const snapshot = quote.gstSnapshot || {};
  const sellerSnap = quote.businessSnapshot || {};
  const populated = quote.customerId && typeof quote.customerId === "object" && quote.customerId.name ? quote.customerId : {};
  const customer = { ...populated, ...(quote.customerSnapshot || {}) };

  let businessName = compact(business.name || sellerSnap.name);
  const isToorEntity = /OFFICE\s*ON\s*RENT/i.test(businessName) || businessName.toUpperCase() === "TOOR";
  if (isToorEntity) businessName = TOOR.name;
  if (!businessName) businessName = "Quotation";

  const businessGstin = compact(business.gstTaxId || business.gstConfiguration?.gstin || sellerSnap.gstNumber || (isToorEntity ? TOOR.gstin : ""));
  const businessAddress = compact(business.address || sellerSnap.address || (isToorEntity ? TOOR.address : ""));
  const businessPhone = compact(business.phone || sellerSnap.phone || (isToorEntity ? TOOR.phone : ""));
  const businessEmail = compact(business.email || business.billingEmail || sellerSnap.email || (isToorEntity ? TOOR.email : ""));
  const logo = loadUploadedImage(business.logoUrl || (isToorEntity ? TOOR.logoUrl : ""));
  const signature = loadUploadedImage(business.signatureUrl || "");

  const rawCustomerGstin = compact(customer.gstNumber || customer.gstin);
  const sellerStateCode = compact(businessGstin.slice(0, 2) || business.gstConfiguration?.stateCode);
  const posCode = compact(quote.placeOfSupplyCode || snapshot.placeOfSupplyCode || rawCustomerGstin.slice(0, 2));
  const placeOfSupply = posCode && states?.[posCode] ? `${states[posCode]} (${posCode})` : compact(customer.state);
  const isInterState = Boolean(posCode && sellerStateCode && posCode !== sellerStateCode);

  const lineItems = quote.lineItems || [];
  const totalTax = numeric(quote.totalTax ?? snapshot.totalTax);
  const totalDiscount = numeric(quote.totalDiscount);
  const taxableValue = numeric(snapshot.taxableValue) || lineItems.reduce((sum, line) => sum + lineTaxable(line), 0);

  let cgst = numeric(snapshot.cgst);
  let sgst = numeric(snapshot.sgst);
  let igst = numeric(snapshot.igst);
  if (totalTax > 0 && !cgst && !sgst && !igst) {
    if (isInterState) igst = totalTax;
    else { cgst = Math.round((totalTax / 2) * 100) / 100; sgst = Math.round((totalTax - cgst) * 100) / 100; }
  }
  let taxRate = numeric(lineItems[0]?.taxRate);
  if (!taxRate && taxableValue > 0 && totalTax > 0) taxRate = Math.round((totalTax / taxableValue) * 100);
  const halfRate = taxRate ? `${taxRate / 2}%` : "";
  const taxRows = [
    ...(cgst > 0 ? [[`CGST${halfRate ? ` (${halfRate})` : ""}`, cgst]] : []),
    ...(sgst > 0 ? [[`SGST${halfRate ? ` (${halfRate})` : ""}`, sgst]] : []),
    ...(igst > 0 ? [[`IGST${taxRate ? ` (${taxRate}%)` : ""}`, igst]] : []),
  ];

  const sacContext = { isToorEntity };
  const sacOf = (item) => resolveItemHsnSac({ ...item, hsnSacCode: item.hsnSac }, sacContext) || "-";
  const itemBottomSpace = lineItems.length > 0 && lineItems.length <= 4 ? Math.floor(110 / lineItems.length) : 7;
  const items = lineItems.map((item, index) => {
    const itemCell = (text = "", options = {}) => cell(text, { margin: [0, 0, 0, itemBottomSpace], ...options });
    const discount = item.discountType === "amount" ? money(item.discount ?? item.discountValue) : `${numeric(item.discountValue)}%`;
    const qty = numeric(item.quantity || 1);
    return [
      itemCell(String(index + 1), { alignment: "center" }),
      { stack: [{ text: compact(item.productName), bold: true }, ...(compact(item.description) ? [{ text: compact(item.description), fontSize: 8, margin: [0, 3, 0, 0] }] : [])], margin: [0, 0, 0, itemBottomSpace] },
      itemCell(sacOf(item), { alignment: "center" }),
      itemCell(qty % 1 ? qty.toFixed(2) : String(qty), { alignment: "center" }),
      itemCell(money(item.rate), { alignment: "right" }),
      itemCell(discount, { alignment: "right" }),
      itemCell(money(totalTax > 0 ? lineTaxable(item) : item.itemTotal), { alignment: "right" }),
    ];
  });

  // One row per SAC in the tax summary.
  const bySac = new Map();
  lineItems.forEach((item) => {
    const row = bySac.get(sacOf(item)) || { taxable: 0, tax: 0 };
    row.taxable += lineTaxable(item);
    row.tax += numeric(item.taxAmount || item.tax);
    bySac.set(sacOf(item), row);
  });
  const sacRows = [...bySac.entries()].map(([sac, row]) => {
    const half = Math.round((row.tax / 2) * 100) / 100;
    return [
      cell(sac, { alignment: "center" }),
      cell(money(row.taxable), { alignment: "right" }),
      cell(!isInterState && row.tax ? money(half) : "-", { alignment: "right" }),
      cell(!isInterState && row.tax ? money(row.tax - half) : "-", { alignment: "right" }),
      cell(isInterState && row.tax ? money(row.tax) : "-", { alignment: "right" }),
      cell(`₹ ${money(row.tax)}`, { alignment: "right" }),
    ];
  });

  const terms = compact(quote.termsAndConditions) || compact(business.quoteTerms) || compact(business.invoiceTerms);
  const showTaxSummary = Boolean(totalTax > 0 || businessGstin) && sacRows.length > 0;
  const extraRow = (label, value) => [cell(""), cell(label, { italics: true, alignment: "right" }), cell(""), cell(""), cell(""), cell(""), cell(`₹ ${money(value)}`, { alignment: "right" })];

  return {
    info: { title: `QUOTATION ${compact(quote.quoteNumber)}`, subject: `Quotation total ${numeric(quote.grandTotal).toFixed(2)}` },
    pageSize: "A4",
    pageMargins: [28, 24, 28, 26],
    content: [
      { columns: [{ text: "QUOTATION", fontSize: 13, bold: true }, { text: "NOT A TAX INVOICE", fontSize: 9, color: "#667085", alignment: "right" }], margin: [0, 0, 0, 14] },
      {
        table: { widths: ["*", "*"], body: [[
          { stack: [
            ...(logo ? [{ image: logo, fit: [120, 48], alignment: "left", margin: [0, 0, 0, 6] }] : []),
            { text: businessName, fontSize: 14, bold: true, color: "#0369a1", margin: [0, 0, 0, 3] },
            optionalLine("Address", businessAddress),
            optionalLine("GSTIN", businessGstin),
            optionalLine("Mobile", businessPhone),
            optionalLine("Email", businessEmail),
          ].filter(Boolean) },
          { table: { widths: ["*", "*", "*"], body: [[
            { stack: [{ text: "Quotation No.", bold: true }, { text: compact(quote.quoteNumber), margin: [0, 4, 0, 0] }] },
            { stack: [{ text: "Date", bold: true }, { text: formatDate(quote.quoteDate || quote.createdAt), margin: [0, 4, 0, 0] }] },
            { stack: [{ text: "Valid until", bold: true }, { text: quote.validUntil ? formatDate(quote.validUntil) : "-", margin: [0, 4, 0, 0] }] },
          ]] }, layout: "noBorders", margin: [5, 15, 0, 0] },
        ]] }, layout: borderLayout,
      },
      {
        table: { widths: ["*"], body: [[{ stack: [
          { text: "QUOTATION FOR", fontSize: 9, bold: true, color: "#475467", margin: [0, 0, 0, 4] },
          ...(compact(customer.name) ? [{ text: compact(customer.name), bold: true, fontSize: 10, margin: [0, 0, 0, 3] }] : []),
          optionalLine("Address", customer.address || customer.billingAddress),
          { text: [{ text: "GSTIN: ", bold: true }, rawCustomerGstin || "-"], margin: [0, 1, 0, 1] },
          optionalLine("Place of Supply", placeOfSupply),
          optionalLine("Mobile", customer.phone),
          optionalLine("Email", customer.email),
        ].filter(Boolean), margin: [1, 2, 1, 6] }]] }, layout: borderLayout,
      },
      {
        table: { headerRows: 1, widths: [22, "*", 50, 30, 62, 52, 68], body: [
          ["No.", "SERVICES", "HSN/SAC", "QTY", "RATE", "Discount", totalTax > 0 ? "Taxable Value" : "Total"].map((text) => blueCell(text, { alignment: "center", bold: true })),
          ...items,
          ...taxRows.map(([label, value]) => extraRow(label, value)),
          ...(numeric(quote.shippingCharges) ? [extraRow("Other charges", quote.shippingCharges)] : []),
          ...(numeric(quote.roundOff) ? [extraRow("Round off", quote.roundOff)] : []),
          [
            blueCell(""), blueCell("TOTAL", { bold: true, alignment: "right" }), blueCell(""), blueCell(""), blueCell(""),
            blueCell(totalDiscount > 0 ? `₹ ${money(totalDiscount)}` : "", { bold: true, alignment: "right" }),
            blueCell(`₹ ${money(quote.grandTotal)}`, { bold: true, alignment: "right" }),
          ],
        ] }, layout: borderLayout,
      },
      ...(showTaxSummary ? [{
        margin: [0, 7, 0, 0],
        table: { headerRows: 1, widths: [60, "*", 65, 65, 65, 70], body: [
          ["HSN/SAC", "Taxable Value", "CGST", "SGST", "IGST", "Total Tax"].map((text) => blueCell(text, { alignment: "center", fontSize: 8, bold: true })),
          ...sacRows,
          [
            cell("Total", { bold: true, alignment: "right" }),
            cell(money(taxableValue), { bold: true, alignment: "right" }),
            cell(cgst ? money(cgst) : "-", { bold: true, alignment: "right" }),
            cell(sgst ? money(sgst) : "-", { bold: true, alignment: "right" }),
            cell(igst ? money(igst) : "-", { bold: true, alignment: "right" }),
            cell(`₹ ${money(totalTax)}`, { bold: true, alignment: "right" }),
          ],
        ] }, layout: borderLayout,
      }] : []),
      {
        margin: [0, 12, 0, 0],
        table: { widths: ["*"], body: [
          [{ stack: [{ text: "Quotation total (in words)", fontSize: 9, bold: true }, { text: amountInWords(quote.grandTotal), margin: [0, 4, 0, 0] }] }],
          [{ stack: [
            ...(signature ? [{ image: signature, fit: [105, 48], alignment: "center", margin: [0, 4, 0, 3] }] : [{ text: "", margin: [0, 24, 0, 0] }]),
            { text: "Authorised Signatory For", alignment: "center", fontSize: 9 },
            { text: businessName, alignment: "center", fontSize: 10, bold: true, margin: [0, 2, 0, 0] },
          ] }],
        ] }, layout: borderLayout,
      },
      { text: "Terms & Conditions", bold: true, margin: [0, 10, 0, 3] },
      { text: terms || "This quotation is valid as per the commercial discussion. GST is charged at the rate in force on the invoice date. An invoice is raised after the quotation is accepted.", fontSize: 8.5 },
    ],
    defaultStyle: { fontSize: 9, color: "#111827" },
  };
};

const generateQuotePdfBuffer = ({ quote, business }) => new Promise((resolve) => {
  pdfMake.createPdf(buildQuotePdfDefinition({ quote, business })).getBuffer((buffer) => resolve(Buffer.from(buffer)));
});

module.exports = { buildQuotePdfDefinition, generateQuotePdfBuffer };
