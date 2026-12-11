// ============================================================
// A MINIMAL .XLSX WRITER
//
// An .xlsx file is a zip of XML parts. This writes the few that a
// single-sheet workbook needs, and nothing else.
//
// WHY NOT A LIBRARY
// The job is one sheet, numbers, formulas and two number formats. exceljs
// and SheetJS are each a megabyte or more of bundle for that, in a
// serverless function that currently has no spreadsheet dependency at all.
// This is ~150 lines, has no dependencies, and is tested against a real
// spreadsheet reader.
//
// FORMULAS, NOT VALUES
// Cells carrying a formula are written with the formula and NO cached
// value, and the workbook asks for a full recalculation on load. That is
// the whole point of the export: the founder changes a quantity and every
// figure below it moves. A cached value would show the old number until
// something forced a recalculation.
// ============================================================

import { deflateRawSync, crc32 } from "node:zlib";

export type CellValue =
  | { kind: "text"; value: string }
  | { kind: "number"; value: number; format?: NumberFormat }
  | { kind: "formula"; formula: string; format?: NumberFormat };

/** The formats this writer knows. Keep in step with STYLE_INDEX below. */
export type NumberFormat = "plain" | "money" | "percent";

export interface SheetRow {
  cells: Array<CellValue | null>;
  /** Renders the row's text in bold — used for headings and totals. */
  bold?: boolean;
}

export interface Sheet {
  name: string;
  rows: SheetRow[];
  /** Column widths in characters, left to right. */
  columnWidths?: number[];
}

/** Style ids, in the order the cellXfs below declares them. */
const STYLE_INDEX: Record<string, number> = {
  "plain:normal": 0,
  "plain:bold": 1,
  "money:normal": 2,
  "money:bold": 3,
  "percent:normal": 4,
  "percent:bold": 5,
};

function styleFor(format: NumberFormat | undefined, bold: boolean | undefined): number {
  return STYLE_INDEX[`${format ?? "plain"}:${bold ? "bold" : "normal"}`] ?? 0;
}

/** A1, B2, AA10 — a column index (0-based) and row number (1-based). */
export function cellRef(column: number, row: number): string {
  let name = "";
  let n = column;
  do {
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `${name}${row}`;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    // Control characters are not legal in XML 1.0 and make Excel offer to
    // repair the file. A description typed with a stray tab should not do
    // that, so they are dropped rather than escaped.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

function sheetXml(sheet: Sheet): string {
  const cols = sheet.columnWidths?.length
    ? `<cols>${sheet.columnWidths
        .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
        .join("")}</cols>`
    : "";

  const rows = sheet.rows
    .map((row, rowIndex) => {
      const rowNumber = rowIndex + 1;
      const cells = row.cells
        .map((cell, columnIndex) => {
          if (!cell) return "";
          const ref = cellRef(columnIndex, rowNumber);
          if (cell.kind === "text") {
            const style = styleFor("plain", row.bold);
            return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(cell.value)}</t></is></c>`;
          }
          if (cell.kind === "number") {
            const style = styleFor(cell.format, row.bold);
            const v = Number.isFinite(cell.value) ? cell.value : 0;
            return `<c r="${ref}" s="${style}"><v>${v}</v></c>`;
          }
          const style = styleFor(cell.format, row.bold);
          // No <v>: Excel computes it on load. See the note at the top.
          return `<c r="${ref}" s="${style}"><f>${escapeXml(cell.formula)}</f></c>`;
        })
        .join("");
      return `<row r="${rowNumber}">${cells}</row>`;
    })
    .join("");

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${cols}<sheetData>${rows}</sheetData></worksheet>`;
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

const WORKBOOK_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;

/**
 * Two custom number formats and six cell styles.
 *
 * 164 is money with thousands separators and no currency symbol — the file
 * is a calculator, not a document, and a hard-coded ₦ would be wrong the
 * moment a figure is pasted into another sheet.
 */
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="#,##0.00"/><numFmt numFmtId="165" formatCode="0.00&quot;%&quot;"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="6"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

function workbookXml(sheetName: string): string {
  // fullCalcOnLoad makes the reader work out every formula when the file is
  // opened, because none of them is written with a cached value.
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="0" fullCalcOnLoad="1"/></workbook>`;
}

// ---- the zip container ---------------------------------------------------

interface ZipEntry {
  name: string;
  data: Buffer;
}

function dosDateTime(d: Date): { time: number; date: number } {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

/**
 * Build a zip from the parts. Deflated, with a central directory — the
 * shape every spreadsheet reader expects of an .xlsx.
 */
function zip(entries: ZipEntry[], now: Date): Buffer {
  const { time, date } = dosDateTime(now);
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data);
    const sum = crc32(entry.data);

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0); // local file header
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // extra field length
    nameBytes.copy(local, 30);
    locals.push(local, compressed);

    const dir = Buffer.alloc(46 + nameBytes.length);
    dir.writeUInt32LE(0x02014b50, 0); // central directory header
    dir.writeUInt16LE(20, 4); // version made by
    dir.writeUInt16LE(20, 6); // version needed
    dir.writeUInt16LE(0, 8);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt16LE(time, 12);
    dir.writeUInt16LE(date, 14);
    dir.writeUInt32LE(sum, 16);
    dir.writeUInt32LE(compressed.length, 20);
    dir.writeUInt32LE(entry.data.length, 24);
    dir.writeUInt16LE(nameBytes.length, 28);
    dir.writeUInt16LE(0, 30); // extra
    dir.writeUInt16LE(0, 32); // comment
    dir.writeUInt16LE(0, 34); // disk number
    dir.writeUInt16LE(0, 36); // internal attrs
    dir.writeUInt32LE(0, 38); // external attrs
    dir.writeUInt32LE(offset, 42);
    nameBytes.copy(dir, 46);
    central.push(dir);

    offset += local.length + compressed.length;
  }

  const centralBuffer = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // end of central directory
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuffer, end]);
}

/** One sheet, as a complete .xlsx file. */
export function buildXlsx(sheet: Sheet, now: Date = new Date()): Buffer {
  return zip(
    [
      { name: "[Content_Types].xml", data: Buffer.from(CONTENT_TYPES, "utf8") },
      { name: "_rels/.rels", data: Buffer.from(ROOT_RELS, "utf8") },
      { name: "xl/workbook.xml", data: Buffer.from(workbookXml(sheet.name), "utf8") },
      { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(WORKBOOK_RELS, "utf8") },
      { name: "xl/styles.xml", data: Buffer.from(STYLES, "utf8") },
      { name: "xl/worksheets/sheet1.xml", data: Buffer.from(sheetXml(sheet), "utf8") },
    ],
    now,
  );
}
