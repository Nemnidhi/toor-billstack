// The quotation PDF follows the invoice layout: seller GSTIN and address, the customer's GSTIN, SAC per
// line, the CGST / SGST split, amount in words; and no software branding.
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildQuotePdfDefinition } = require("../src/utils/pdfQuote");

const textOf = (node) => JSON.stringify(node);

test("an OOR quotation carries the seller, customer GSTIN, SAC and the tax split", () => {
  const quote = {
    quoteNumber: "QT-0001", createdAt: new Date("2026-12-01"), placeOfSupplyCode: "23", subtotal: 10000, totalTax: 1800, grandTotal: 11800,
    gstSnapshot: { cgst: 900, sgst: 900, igst: 0, taxableValue: 10000, totalTax: 1800 },
    customerSnapshot: { name: "Acme Pvt Ltd", address: "AB Road, Indore", gstNumber: "23ABCDE1234F1Z5" },
    lineItems: [{ productName: "Coworking desk", quantity: 2, rate: 5000, taxRate: 18, taxableAmount: 10000, taxAmount: 1800, itemTotal: 11800 }],
  };
  const text = textOf(buildQuotePdfDefinition({ quote, business: { name: "The Office On Rent" } }));
  for (const expected of ["QUOTATION", "THE OFFICE ON RENT", "23CGZPB7175E1Z5", "Gravity Mall", "23ABCDE1234F1Z5", "9985", "CGST (9%)", "SGST (9%)", "Madhya Pradesh (23)", "Eleven Thousand Eight Hundred Rupees"]) {
    assert.ok(text.includes(expected), `missing ${expected}`);
  }
  assert.ok(!/nemnidhi/i.test(text));
});

test("another state's customer is charged IGST", () => {
  const quote = { quoteNumber: "QT-2", placeOfSupplyCode: "27", totalTax: 180, grandTotal: 1180, customerSnapshot: { name: "B" },
    lineItems: [{ productName: "Virtual office", quantity: 1, rate: 1000, taxRate: 18, taxableAmount: 1000, taxAmount: 180, itemTotal: 1180 }] };
  const text = textOf(buildQuotePdfDefinition({ quote, business: { name: "THE OFFICE ON RENT" } }));
  assert.ok(text.includes("IGST (18%)"));
  assert.ok(!text.includes("CGST ("));
});
