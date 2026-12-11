import { db } from "@/lib/db";
import { getSessionUser, canIssueDocuments } from "@/lib/auth";
import { buildInvoiceWorkbook, workbookFilename } from "@/lib/invoice-workbook";
import { buildXlsx } from "@/lib/xlsx-writer";

// Download one invoice as a working spreadsheet: no letterhead, just the
// numbers and the formulas that tie them together. See
// src/lib/invoice-workbook.ts for what goes in it and why.
//
// Gated like every other document surface — this carries line-level costs
// and, for a government client, the internal cash-landing figure.

export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return new Response("unauthorized", { status: 401 });
  if (!canIssueDocuments(user)) return new Response("forbidden", { status: 403 });

  const id = new URL(req.url).searchParams.get("id")?.trim();
  if (!id) return new Response("id required", { status: 400 });

  const invoice = await db.invoice.findUnique({
    where: { id },
    include: { lines: { orderBy: { sortOrder: "asc" } } },
  });
  if (!invoice) return new Response("not found", { status: 404 });

  const built = buildInvoiceWorkbook({
    code: invoice.code,
    title: invoice.title,
    issuedDate: invoice.issuedDate,
    dueDate: invoice.dueDate,
    discount: invoice.discount,
    vatRate: invoice.vatRate,
    whtRate: invoice.whtRate,
    vatWithheldAtSource: invoice.vatWithheldAtSource,
    lines: invoice.lines.map((l) => ({
      // The sub-description is part of what the line is, so it travels with
      // the description rather than being dropped on the way out.
      description: l.subDescription ? `${l.description} — ${l.subDescription}` : l.description,
      quantity: l.quantity,
      days: l.days,
      unitPrice: l.unitPrice,
    })),
  });

  const file = buildXlsx(built.sheet);
  return new Response(new Uint8Array(file), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${workbookFilename(invoice)}"`,
      "Content-Length": String(file.length),
      // A spreadsheet of live figures must never be served from a cache.
      "Cache-Control": "no-store",
    },
  });
}
