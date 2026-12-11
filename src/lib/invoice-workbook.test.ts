import test from "node:test";
import assert from "node:assert/strict";
import { buildInvoiceWorkbook, expectedTotals, workbookFilename, type WorkbookInvoice } from "./invoice-workbook.ts";
import { buildXlsx, cellRef } from "./xlsx-writer.ts";

const INVOICE: WorkbookInvoice = {
  code: "INV-2026-017",
  title: "MEDIA PRODUCTION TRAINING",
  issuedDate: "2026-11-06T08:29:52.276Z",
  dueDate: "2026-11-12T00:00:00.000Z",
  lines: [
    { description: "LED screen (6sqm)", quantity: 9, days: 1, unitPrice: 150_000 },
    { description: "Sound system", quantity: 1, days: 2, unitPrice: 350_000 },
  ],
  discount: 0,
  vatRate: 7.5,
  whtRate: 0,
  vatWithheldAtSource: false,
};

/** The formula written into a cell, by its A1 reference. */
function formulaAt(built: ReturnType<typeof buildInvoiceWorkbook>, ref: string): string | null {
  for (let r = 0; r < built.sheet.rows.length; r++) {
    for (let c = 0; c < built.sheet.rows[r].cells.length; c++) {
      if (cellRef(c, r + 1) !== ref) continue;
      const cell = built.sheet.rows[r].cells[c];
      return cell && cell.kind === "formula" ? cell.formula : null;
    }
  }
  return null;
}

test("every money cell below the lines is a formula, not a frozen number", () => {
  // The whole point of the export: change a quantity and the rest moves.
  const b = buildInvoiceWorkbook(INVOICE);
  for (const ref of [b.refs.subtotal, b.refs.net, b.refs.vat, b.refs.total]) {
    assert.ok(formulaAt(b, ref), `${ref} should carry a formula`);
  }
});

test("a line's amount is quantity x days x unit price", () => {
  // Days is a real multiplier here and nowhere else — `unit` is a label.
  const b = buildInvoiceWorkbook(INVOICE);
  assert.equal(formulaAt(b, cellRef(4, b.refs.firstLine)), "B7*C7*D7");
  assert.equal(formulaAt(b, cellRef(4, b.refs.lastLine)), "B8*C8*D8");
});

test("the subtotal sums exactly the line rows, and no others", () => {
  // A SUM that reached one row too far would swallow the subtotal itself.
  const b = buildInvoiceWorkbook(INVOICE);
  assert.equal(formulaAt(b, b.refs.subtotal), "SUM(E7:E8)");
});

test("THE FORMULAS AGREE WITH THE SYSTEM'S OWN TAX RULES", () => {
  // Worked by hand the way Excel would, then checked against computeTax.
  // If these part company, the sheet and the invoice disagree about what
  // the client owes.
  const b = buildInvoiceWorkbook(INVOICE);
  const lineTotal = 9 * 1 * 150_000 + 1 * 2 * 350_000; // 2,050,000
  const net = Math.max(0, lineTotal - INVOICE.discount);
  const vat = (net * INVOICE.vatRate) / 100;

  const expected = expectedTotals(INVOICE);
  assert.equal(expected.net, net);
  assert.equal(expected.vat, vat);
  assert.equal(expected.total, net + vat);
  assert.equal(expected.total, 2_203_750);

  assert.equal(formulaAt(b, b.refs.net), "MAX(0,E10-E11)");
  assert.equal(formulaAt(b, b.refs.vat), "E12*E13/100");
  assert.equal(formulaAt(b, b.refs.total), "E12+E14");
});

test("THE NET IS FLOORED AT ZERO, as the code floors it", () => {
  // A discount larger than the subtotal must not produce negative VAT.
  const b = buildInvoiceWorkbook({ ...INVOICE, discount: 9_000_000 });
  assert.match(formulaAt(b, b.refs.net) ?? "", /^MAX\(0,/);
  assert.equal(expectedTotals({ ...INVOICE, discount: 9_000_000 }).net, 0);
});

test("VAT and WHT are both taken on the net, never on the subtotal", () => {
  const withDiscount: WorkbookInvoice = { ...INVOICE, discount: 50_000, whtRate: 5 };
  const b = buildInvoiceWorkbook(withDiscount);
  assert.ok(formulaAt(b, b.refs.vat)?.startsWith(b.refs.net));
  assert.ok(formulaAt(b, b.refs.wht!)?.startsWith(b.refs.net));
});

// ---- the government case -------------------------------------------------

const GOVERNMENT: WorkbookInvoice = {
  ...INVOICE,
  whtRate: 5,
  vatWithheldAtSource: true,
};

test("A GOVERNMENT CLIENT'S CASH IS NET MINUS WHT, not total minus WHT", () => {
  // The VAT never arrives, so subtracting only the WHT from the total
  // would overstate what lands in the bank by the whole VAT.
  const b = buildInvoiceWorkbook(GOVERNMENT);
  assert.equal(formulaAt(b, b.refs.landing!), `${b.refs.net}-${b.refs.wht}`);

  const t = expectedTotals(GOVERNMENT);
  assert.equal(t.expectedCash, t.net - t.wht);
  assert.equal(t.expectedCash, 1_947_500);
  assert.notEqual(t.expectedCash, t.total - t.wht);
});

test("a commercial client who withholds pays the VAT, so cash is total minus WHT", () => {
  const commercial = { ...INVOICE, whtRate: 5, vatWithheldAtSource: false };
  const b = buildInvoiceWorkbook(commercial);
  assert.equal(formulaAt(b, b.refs.landing!), `${b.refs.total}-${b.refs.wht}`);
  const t = expectedTotals(commercial);
  assert.equal(t.expectedCash, t.total - t.wht);
});

test("the internal block appears only when something is withheld", () => {
  // WHT and cash landing are never printed on an invoice. They are here
  // because this file is his working copy, and only when they apply.
  const plain = buildInvoiceWorkbook(INVOICE);
  assert.equal(plain.refs.wht, null);
  assert.equal(plain.refs.landing, null);
  const flat = JSON.stringify(plain.sheet.rows);
  assert.doesNotMatch(flat, /WHT|Cash landing/);

  const gov = buildInvoiceWorkbook(GOVERNMENT);
  assert.ok(gov.refs.wht);
  assert.match(JSON.stringify(gov.sheet.rows), /Internal — not shown on the invoice/);
});

// ---- no branding ---------------------------------------------------------

test("NO BRANDING: the sheet carries nothing about the company", () => {
  // "A blank excel document without the branding, only the numbers."
  const flat = JSON.stringify(buildInvoiceWorkbook(GOVERNMENT).sheet);
  for (const word of ["D1Z", "Digit One Zero", "d1zmedia", "Abuja", "Jabi", "RC ", "TIN"]) {
    assert.doesNotMatch(flat, new RegExp(word, "i"), `found "${word}" in the export`);
  }
});

test("but the invoice number and dates are there, so a file can be told apart", () => {
  const flat = JSON.stringify(buildInvoiceWorkbook(INVOICE).sheet);
  assert.match(flat, /INV-2026-017/);
  assert.match(flat, /2026-11-06/, "ISO dates, unambiguous in any country");
});

// ---- edges ---------------------------------------------------------------

test("an invoice with no lines still exports a usable sheet", () => {
  const empty = buildInvoiceWorkbook({ ...INVOICE, lines: [] });
  assert.equal(formulaAt(empty, empty.refs.subtotal), "0");
  assert.ok(formulaAt(empty, empty.refs.total), "the totals still compute");
});

test("a description with a quote or an ampersand does not break the file", () => {
  const odd = buildInvoiceWorkbook({
    ...INVOICE,
    lines: [{ description: 'LED "wall" & truss <6m>', quantity: 1, days: 1, unitPrice: 1000 }],
  });
  const xml = buildXlsx(odd.sheet).toString("latin1");
  assert.ok(xml.length > 0);
  assert.doesNotThrow(() => buildXlsx(odd.sheet));
});

test("the filename is the invoice number, and safe to write to disk", () => {
  assert.equal(workbookFilename({ code: "INV-2026-017" }), "INV-2026-017.xlsx");
  assert.equal(workbookFilename({ code: null }), "invoice.xlsx");
  assert.equal(workbookFilename({ code: "INV/2026 017" }), "INV-2026-017.xlsx");
});

test("the file is a zip, as every spreadsheet reader expects", () => {
  const buf = buildXlsx(buildInvoiceWorkbook(INVOICE).sheet);
  assert.equal(buf[0], 0x50, "P");
  assert.equal(buf[1], 0x4b, "K");
  assert.ok(buf.length > 500);
});
