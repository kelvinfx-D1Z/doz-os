// ============================================================
// AN INVOICE AS A WORKING SPREADSHEET
//
// The founder's ask: "export a blank excel document without the branding,
// only the numbers with the formula embedded so that every change would
// automatically calculated."
//
// So: no letterhead, no logo, no address. The lines, the rates, and live
// formulas — change a quantity and the subtotal, the VAT and the total all
// move with it.
//
// THE FORMULAS ARE THE SYSTEM'S OWN RULES
// Every one mirrors src/lib/document-math.ts cell for cell:
//
//   amount   = quantity x days x unit price   (days is a real multiplier,
//              and `unit` is a label that must never become a second one)
//   net      = MAX(0, subtotal - discount)    (the base for BOTH taxes)
//   VAT      = net x vatRate%
//   total    = net + VAT
//   WHT      = net x whtRate%
//   landing  = net - WHT   for a government client, whose VAT never arrives
//              total - WHT otherwise
//
// If those two files ever disagree, the spreadsheet a client is shown and
// the invoice the system stored disagree about what is owed. A test checks
// the workbook's arithmetic against computeTax for exactly that reason.
// ============================================================

import { computeTax, type TaxResult } from "./document-math.ts";
import { cellRef, type Sheet, type SheetRow, type CellValue } from "./xlsx-writer.ts";

export interface WorkbookLine {
  description: string;
  quantity: number;
  days: number;
  unitPrice: number;
}

export interface WorkbookInvoice {
  code: string | null;
  title: string | null;
  issuedDate: Date | string | null;
  dueDate: Date | string | null;
  lines: WorkbookLine[];
  discount: number;
  vatRate: number;
  whtRate: number;
  vatWithheldAtSource: boolean;
}

const text = (value: string): CellValue => ({ kind: "text", value });
const money = (value: number): CellValue => ({ kind: "number", value, format: "money" });
const plain = (value: number): CellValue => ({ kind: "number", value });
const percent = (value: number): CellValue => ({ kind: "number", value, format: "percent" });
const formula = (f: string): CellValue => ({ kind: "formula", formula: f, format: "money" });

function day(value: Date | string | null): string {
  if (!value) return "";
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return "";
  // ISO, because this file is read by a spreadsheet and by people in more
  // than one country. No ambiguity about which number is the month.
  return d.toISOString().slice(0, 10);
}

export interface BuiltWorkbook {
  sheet: Sheet;
  /** Where each total landed, so the route and the tests can check them. */
  refs: {
    firstLine: number;
    lastLine: number;
    subtotal: string;
    discount: string;
    net: string;
    vat: string;
    total: string;
    wht: string | null;
    landing: string | null;
  };
}

/**
 * Lay an invoice out as a sheet of numbers and formulas.
 *
 * The internal block — withholding tax and what actually lands in the bank
 * — is written only for a client who withholds, and is labelled as internal.
 * Those figures are never printed on the invoice itself; they are here
 * because this file is the founder's own working copy.
 */
export function buildInvoiceWorkbook(invoice: WorkbookInvoice): BuiltWorkbook {
  const rows: SheetRow[] = [];
  const push = (cells: Array<CellValue | null>, bold = false) => rows.push({ cells, bold });

  // A heading that identifies the document without advertising anyone: the
  // invoice number and its dates, and nothing about the company.
  push([text("Invoice"), text(invoice.code ?? "")], true);
  if (invoice.title) push([text("Reference"), text(invoice.title)]);
  push([text("Invoice date"), text(day(invoice.issuedDate))]);
  push([text("Due date"), text(day(invoice.dueDate))]);
  push([]);

  push([text("Description"), text("Qty"), text("Days"), text("Unit price"), text("Amount")], true);

  const firstLine = rows.length + 1;
  const lines = invoice.lines.length > 0 ? invoice.lines : [];
  for (const line of lines) {
    const r = rows.length + 1;
    push([
      text(line.description),
      plain(line.quantity),
      plain(line.days),
      money(line.unitPrice),
      // The one place days becomes a multiplier.
      formula(`${cellRef(1, r)}*${cellRef(2, r)}*${cellRef(3, r)}`),
    ]);
  }
  const lastLine = rows.length;

  // An invoice with no lines still exports, so the sheet is a place to
  // build one rather than an error message.
  const sumRange =
    lines.length > 0 ? `SUM(${cellRef(4, firstLine)}:${cellRef(4, lastLine)})` : "0";

  push([]);
  const subtotalRow = rows.length + 1;
  push([text("Subtotal"), null, null, null, formula(sumRange)], true);

  const discountRow = rows.length + 1;
  push([text("Discount"), null, null, null, money(invoice.discount)]);

  const netRow = rows.length + 1;
  // MAX(0, ...) because the code floors the net at zero; a discount larger
  // than the subtotal must not make the VAT negative.
  push([
    text("Net"),
    null,
    null,
    null,
    formula(`MAX(0,${cellRef(4, subtotalRow)}-${cellRef(4, discountRow)})`),
  ]);

  const vatRateRow = rows.length + 1;
  push([text("VAT rate"), null, null, null, percent(invoice.vatRate)]);

  const vatRow = rows.length + 1;
  push([
    text("VAT"),
    null,
    null,
    null,
    formula(`${cellRef(4, netRow)}*${cellRef(4, vatRateRow)}/100`),
  ]);

  const totalRow = rows.length + 1;
  push(
    [text("Total"), null, null, null, formula(`${cellRef(4, netRow)}+${cellRef(4, vatRow)}`)],
    true,
  );

  let whtRef: string | null = null;
  let landingRef: string | null = null;

  if (invoice.whtRate > 0) {
    push([]);
    push([text("Internal — not shown on the invoice")], true);

    const whtRateRow = rows.length + 1;
    push([text("WHT rate"), null, null, null, percent(invoice.whtRate)]);

    const whtRow = rows.length + 1;
    push([
      text("WHT withheld"),
      null,
      null,
      null,
      formula(`${cellRef(4, netRow)}*${cellRef(4, whtRateRow)}/100`),
    ]);
    whtRef = cellRef(4, whtRow);

    const landingRow = rows.length + 1;
    // A government client withholds the VAT as well, so it never arrives:
    // the cash is the net less the WHT, not the total less the WHT.
    const landingFormula = invoice.vatWithheldAtSource
      ? `${cellRef(4, netRow)}-${cellRef(4, whtRow)}`
      : `${cellRef(4, totalRow)}-${cellRef(4, whtRow)}`;
    push([text("Cash landing"), null, null, null, formula(landingFormula)], true);
    landingRef = cellRef(4, landingRow);

    push([
      text(
        invoice.vatWithheldAtSource
          ? "This client withholds VAT and WHT at source, so the VAT never arrives."
          : "WHT is deducted at source by the client.",
      ),
    ]);
  }

  return {
    sheet: {
      name: "Invoice",
      rows,
      columnWidths: [46, 8, 8, 16, 18],
    },
    refs: {
      firstLine,
      lastLine,
      subtotal: cellRef(4, subtotalRow),
      discount: cellRef(4, discountRow),
      net: cellRef(4, netRow),
      vat: cellRef(4, vatRow),
      total: cellRef(4, totalRow),
      wht: whtRef,
      landing: landingRef,
    },
  };
}

/**
 * What the spreadsheet's formulas will work out, computed here with the
 * system's own tax function.
 *
 * Used by the tests to prove the two agree. If this and the sheet ever
 * part company, the exported file is lying about what the client owes.
 */
export function expectedTotals(invoice: WorkbookInvoice): TaxResult {
  const subtotal = invoice.lines.reduce((s, l) => s + l.quantity * l.days * l.unitPrice, 0);
  return computeTax({
    subtotal,
    discount: invoice.discount,
    vatRate: invoice.vatRate,
    whtRate: invoice.whtRate,
    vatWithheldAtSource: invoice.vatWithheldAtSource,
  });
}

/** "INV-2026-017.xlsx" — a filename that sorts and does not need quoting. */
export function workbookFilename(invoice: { code: string | null }): string {
  const base = (invoice.code ?? "invoice").replace(/[^A-Za-z0-9._-]+/g, "-");
  return `${base}.xlsx`;
}
