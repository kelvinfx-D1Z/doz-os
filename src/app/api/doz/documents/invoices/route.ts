import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSessionUser, canIssueDocuments } from "@/lib/auth";
import { nextDocumentCode } from "@/lib/document-code";
import { duplicateInvoiceData, duplicateLines, nextCopyTitle, stripCopySuffix } from "@/lib/document-duplicate";
import { parseDocumentBody } from "@/lib/document-request";
import { lineAmount } from "@/lib/document-math";
import { readInvoiceDate, dueDateIsSane, DUE_BEFORE_ISSUED_MESSAGE } from "@/lib/document-dates";
import {
  isInvoiceContentEditable,
  INVOICE_LOCKED_MESSAGE,
  INVOICE_STATUSES,
} from "@/lib/document-editability";

// Thrown from inside a $transaction to abort it and report a 409 without
// committing any of its writes — the same pattern the quotations route
// uses for its own conditional updateMany-or-conflict transitions.
class InvoiceLockedError extends Error {}

/**
 * The company's own VAT registration, read once per document creation.
 *
 * A company that is not VAT-registered must not issue documents charging VAT.
 * The checkbox in Company settings was stored and whitelisted but never read
 * by anything, so unticking it changed no output. This is what wires it up.
 * Defaults to registered if the row does not exist yet, matching the schema
 * default.
 */
async function companyVatRegistered(): Promise<boolean> {
  const company = await db.companySettings.findUnique({
    where: { id: "singleton" },
    select: { vatRegistered: true },
  });
  return company?.vatRegistered ?? true;
}

export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!canIssueDocuments(user)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const invoices = await db.invoice.findMany({
    include: {
      lines: { orderBy: { sortOrder: "asc" } },
      account: { select: { id: true, name: true } },
      project: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return NextResponse.json({ invoices });
}

export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!canIssueDocuments(user)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  // DUPLICATE — start from an existing invoice instead of a blank one. The
  // copy is a fresh DRAFT with its own number, no payment recorded against it,
  // and no link to the quotation the original came from (that link is unique).
  // See src/lib/document-duplicate.ts.
  if (typeof body.duplicateOf === "string" && body.duplicateOf.trim()) {
    const src = await db.invoice.findUnique({
      where: { id: body.duplicateOf.trim() },
      include: { lines: { orderBy: { sortOrder: "asc" } } },
    });
    if (!src) return NextResponse.json({ error: "Invoice not found" }, { status: 404 });

    // Siblings of the same name, so the copy takes the next FREE number
    // rather than source + 1 — duplicating the original twice must not
    // produce two documents both called "(2)".
    const base = src.title ? stripCopySuffix(src.title) : null;
    const siblings = base
      ? await db.invoice.findMany({ where: { title: { startsWith: base } }, select: { title: true } })
      : [];
    const copyTitle = nextCopyTitle(src.title, siblings.map((x) => x.title ?? ""));

    const created = await db.$transaction(async (tx) => {
      const code = await nextDocumentCode(tx, "INV");
      return tx.invoice.create({
        data: {
          ...duplicateInvoiceData(src),
          title: copyTitle,
          code,
          lines: { create: duplicateLines(src.lines) },
        },
        include: { lines: { orderBy: { sortOrder: "asc" } } },
      });
      // Minting a number and inserting a document with all its lines can take
      // longer than Prisma's 5s default against a remote pooler — a copy of an
      // 18-line quotation exceeded it in testing. Failing here would leave the
      // founder with a "couldn't duplicate" error on a document that is fine.
    }, { timeout: 30_000 });
    return NextResponse.json(
      { ok: true, invoice: created, duplicatedFrom: src.code },
      { status: 201 },
    );
  }

  const parsed = parseDocumentBody(body, {
    vatRegistered: await companyVatRegistered(),
  });
  if ("error" in parsed) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  const { lines, subtotal, discount, vatRate, whtRate, vatWithheldAtSource, grossUpRate, targetNet, tax } = parsed;

  const created = await db.$transaction(async (tx) => {
    const code = await nextDocumentCode(tx, "INV");
    return tx.invoice.create({
      data: {
        code,
        projectId: body.projectId || null,
        accountId: body.accountId || null,
        title: body.title ? String(body.title).trim() : null,
        eventStart: body.eventStart ? new Date(body.eventStart) : null,
        eventEnd: body.eventEnd ? new Date(body.eventEnd) : null,
        detailLevel: body.detailLevel === "ITEMISED" ? "ITEMISED" : "SUMMARY",
        subtotal,
        discount,
        vatRate,
        tax: tax.vat,
        amount: tax.total,
        whtRate,
        whtAmount: tax.wht,
        expectedCash: tax.expectedCash,
        vatWithheldAtSource,
        grossUpRate,
        targetNet,
        paymentTerms: body.paymentTerms ? String(body.paymentTerms).trim() : null,
        // Absent means today, which is the schema default and the common case.
        ...(() => {
          const read = readInvoiceDate(body.issuedDate);
          return read.kind === "date" ? { issuedDate: read.value } : {};
        })(),
        dueDate: body.dueDate ? new Date(body.dueDate) : null,
        quotationId: body.quotationId || null,
        lines: {
          create: lines.map((l, i) => ({
            section: l.section,
            description: l.description,
            subDescription: l.subDescription ?? null,
            days: l.days,
            quantity: l.quantity,
            unitPrice: l.unitPrice,
            amount: lineAmount(l),
            sortOrder: i,
          })),
        },
      },
      include: { lines: { orderBy: { sortOrder: "asc" } } },
    });
  });

  return NextResponse.json({ invoice: created, expectedCash: tax.expectedCash }, { status: 201 });
}

export async function PATCH(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!canIssueDocuments(user)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const body = await req.json().catch(() => null);
  if (!body?.invoiceId) {
    return NextResponse.json({ error: "invoiceId required" }, { status: 400 });
  }
  const existing = await db.invoice.findUnique({ where: { id: body.invoiceId } });
  if (!existing) return NextResponse.json({ error: "not found" }, { status: 404 });

  // A CONTENT EDIT — the founder's "things are added or removed" case. It is
  // signalled by `lines` being present, exactly as on the quotations route,
  // and it is the only path here that may rewrite what the invoice says.
  // Everything below it (status, detailLevel, paymentTerms) is workflow
  // state and keeps working regardless.
  if (Array.isArray(body.lines)) {
    // Cheap 409 for the obvious case. NOT the safety net: `existing` was
    // read before this request's transaction started, so a payment landing
    // in between would slip past a check that only looks at that stale
    // read. The real guard is the conditional updateMany below.
    if (!isInvoiceContentEditable(existing.status, existing.amountPaid)) {
      return NextResponse.json({ error: INVOICE_LOCKED_MESSAGE }, { status: 409 });
    }

    // Same parser, same tax module, same line-amount helper as POST. An
    // edited invoice must total the way a freshly-created one would from
    // the same inputs — nothing is re-derived here.
    const parsed = parseDocumentBody(body, {
      vatRegistered: await companyVatRegistered(),
    });
    if ("error" in parsed) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { lines, subtotal, discount, vatRate, whtRate, vatWithheldAtSource, grossUpRate, targetNet, tax } =
      parsed;

    const read = readInvoiceDate(body.issuedDate);
    if (read.kind === "error") {
      return NextResponse.json({ error: read.message }, { status: 400 });
    }
    const issuedDate = read.kind === "date" ? read.value : null;
    // An invoice that falls due before it was raised is overdue the day it
    // is sent. See src/lib/document-dates.ts.
    const effectiveIssued = issuedDate ?? existing.issuedDate;
    if (body.dueDate && effectiveIssued && !dueDateIsSane(effectiveIssued, body.dueDate as string)) {
      return NextResponse.json({ error: DUE_BEFORE_ISSUED_MESSAGE }, { status: 400 });
    }

    let updated;
    try {
      updated = await db.$transaction(async (tx) => {
        // Compare-and-set on the two things that lock an invoice: its
        // status and the fact that nothing has been paid. A "Record
        // payment" committing between this request's read and its write
        // leaves nothing for this to match, and it reports a conflict
        // rather than silently rewriting an invoice a receipt now names.
        const flipped = await tx.invoice.updateMany({
          where: {
            id: body.invoiceId,
            status: existing.status,
            amountPaid: { lte: 0 },
          },
          data: {
            projectId: body.projectId || null,
            accountId: body.accountId || null,
            title: body.title ? String(body.title).trim() : null,
            eventStart: body.eventStart ? new Date(body.eventStart) : null,
            eventEnd: body.eventEnd ? new Date(body.eventEnd) : null,
            detailLevel: body.detailLevel === "ITEMISED" ? "ITEMISED" : "SUMMARY",
            subtotal,
            discount,
            vatRate,
            tax: tax.vat,
            amount: tax.total,
            whtRate,
            whtAmount: tax.wht,
            expectedCash: tax.expectedCash,
            vatWithheldAtSource,
            grossUpRate,
            targetNet,
            // The builder's form does not collect payment terms, so an
            // absent value means "not part of this form", not "cleared".
            paymentTerms:
              typeof body.paymentTerms === "string"
                ? body.paymentTerms.trim() || null
                : existing.paymentTerms,
            // Only moved when the caller sent one; an invoice keeps its date
            // through an edit that does not mention it.
            ...(issuedDate !== undefined && issuedDate !== null ? { issuedDate } : {}),
            dueDate: body.dueDate ? new Date(body.dueDate) : null,
            // Never touched: `code` is minted once from a reserved sequence
            // and must never move, and `status` stays where it is — an
            // edit is not a workflow move. Re-sending a corrected invoice
            // is the founder emailing it again, not a status change.
          },
        });
        if (flipped.count === 0) {
          throw new InvoiceLockedError(INVOICE_LOCKED_MESSAGE);
        }

        // Delete-then-recreate inside the same transaction, so a failure
        // partway cannot leave the invoice holding half its old lines and
        // half its new ones.
        await tx.invoiceLine.deleteMany({ where: { invoiceId: body.invoiceId } });
        await tx.invoiceLine.createMany({
          data: lines.map((l, i) => ({
            invoiceId: body.invoiceId,
            section: l.section,
            description: l.description,
            subDescription: l.subDescription ?? null,
            days: l.days,
            quantity: l.quantity,
            unitPrice: l.unitPrice,
            amount: lineAmount(l),
            sortOrder: i,
          })),
        });

        return tx.invoice.findUnique({
          where: { id: body.invoiceId },
          include: { lines: { orderBy: { sortOrder: "asc" } } },
        });
      }, { timeout: 30_000 });
    } catch (e) {
      if (e instanceof InvoiceLockedError) {
        return NextResponse.json({ error: e.message }, { status: 409 });
      }
      throw e;
    }

    return NextResponse.json({ ok: true, invoice: updated, expectedCash: tax.expectedCash });
  }

  const VALID_STATUS = [...INVOICE_STATUSES] as string[];
  const data: Record<string, unknown> = {};
  if (typeof body.status === "string") {
    if (!VALID_STATUS.includes(body.status)) {
      return NextResponse.json(
        { error: `Invalid status. One of: ${VALID_STATUS.join(", ")}` },
        { status: 400 },
      );
    }
    data.status = body.status;
  }
  if (body.detailLevel === "SUMMARY" || body.detailLevel === "ITEMISED") {
    data.detailLevel = body.detailLevel;
  }
  if (typeof body.paymentTerms === "string") {
    data.paymentTerms = body.paymentTerms.trim() || null;
  }

  const updated = await db.invoice.update({ where: { id: body.invoiceId }, data });
  return NextResponse.json({ ok: true, invoice: updated });
}

export async function DELETE(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!canIssueDocuments(user)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const body = await req.json().catch(() => null);
  if (!body?.invoiceId) {
    return NextResponse.json({ error: "invoiceId required" }, { status: 400 });
  }
  const existing = await db.invoice.findUnique({ where: { id: body.invoiceId } });
  if (!existing) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (existing.amountPaid > 0) {
    return NextResponse.json(
      { error: "This invoice has payments recorded against it and cannot be deleted." },
      { status: 409 },
    );
  }

  // amountPaid === 0 is NOT enough to prove nothing hangs off this invoice.
  // Receipt.invoiceId and PaymentConfirmation.invoiceId are both REQUIRED
  // relations, so Prisma's default Restrict makes the delete raise P2003 and
  // surface as an unhandled 500. Both are reachable with nothing paid:
  //   - a client files a payment confirmation through the portal, which
  //     deliberately does not touch amountPaid; or
  //   - the founder corrects a project's "received" figure back down, and
  //     allocateDelta unwinds amountPaid to 0 while the confirmation rows stay.
  // Count them first and say plainly what is in the way.
  const [receiptCount, confirmationCount] = await Promise.all([
    db.receipt.count({ where: { invoiceId: body.invoiceId } }),
    db.paymentConfirmation.count({ where: { invoiceId: body.invoiceId } }),
  ]);
  if (receiptCount > 0 || confirmationCount > 0) {
    const blockers: string[] = [];
    if (receiptCount > 0) {
      blockers.push(`${receiptCount} receipt${receiptCount === 1 ? "" : "s"}`);
    }
    if (confirmationCount > 0) {
      blockers.push(
        `${confirmationCount} client payment confirmation${confirmationCount === 1 ? "" : "s"}`,
      );
    }
    return NextResponse.json(
      {
        error: `This invoice cannot be deleted because ${blockers.join(" and ")} ${
          receiptCount + confirmationCount === 1 ? "is" : "are"
        } filed against it. Delete or reject those first.`,
      },
      { status: 409 },
    );
  }

  await db.$transaction([
    // Release any quotation pointing at this invoice. Without this the
    // quotation is stranded ACCEPTED with a dangling convertedInvoiceId: it
    // cannot be re-converted (409), cannot be deleted (409), and the UI hides
    // both buttons — a permanently unusable row. Sending it back to SENT
    // returns it to the state it was in before the conversion.
    db.quotation.updateMany({
      where: { convertedInvoiceId: body.invoiceId },
      data: { convertedInvoiceId: null, status: "SENT" },
    }),
    db.invoiceLine.deleteMany({ where: { invoiceId: body.invoiceId } }),
    db.invoice.delete({ where: { id: body.invoiceId } }),
  ]);
  return NextResponse.json({ ok: true });
}
