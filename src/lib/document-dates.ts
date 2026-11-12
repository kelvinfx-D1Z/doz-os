// ============================================================
// THE DATE ON THE FACE OF AN INVOICE
//
// `Invoice.issuedDate` took the schema's `now()` when the row was created
// and nothing anywhere could change it — not the builder, not the API. So
// an invoice raised today for work delivered last month was stamped today
// and stayed that way, and the founder had no way to correct it.
//
// Pure and DB-free, so the route and the tests share one answer to "is that
// a date I can put on a document a client will read?".
// ============================================================

/** How far ahead a deliberately post-dated invoice may reasonably sit. */
export const MAX_FUTURE_DAYS = 365;

export type DateReading =
  /** The caller did not mention it: leave whatever is stored alone. */
  | { kind: "absent" }
  /** A date we can use. */
  | { kind: "date"; value: Date }
  /** Something was sent that cannot be a date, with why. */
  | { kind: "error"; message: string };

/**
 * Read an invoice date from a request body.
 *
 * Absent and unreadable are deliberately different. Absent means an edit
 * that never mentioned the date — the stored one must survive it. Unreadable
 * means he typed something wrong, and silently keeping the old date would
 * look like the edit worked.
 */
export function readInvoiceDate(raw: unknown, now: number = Date.now()): DateReading {
  if (raw === undefined) return { kind: "absent" };
  if (raw === null || raw === "") {
    return { kind: "error", message: "An invoice needs a date." };
  }
  if (typeof raw !== "string") {
    return { kind: "error", message: "That invoice date could not be read." };
  }
  const d = new Date(raw.trim());
  if (!Number.isFinite(d.getTime())) {
    return { kind: "error", message: "That invoice date could not be read." };
  }
  // A year out is a typo — a mistyped year, usually — not a post-dated
  // invoice. Dating a document into the future is allowed up to that.
  if (d.getTime() > now + MAX_FUTURE_DAYS * 86_400_000) {
    return { kind: "error", message: "That invoice date is more than a year away. Check the year." };
  }
  return { kind: "date", value: d };
}

/**
 * Whether a payment due date can follow this invoice date.
 *
 * An invoice that falls due before it was raised reads as overdue on the day
 * it is sent, and chases the client for money they were never asked for.
 * Compared by day, not by instant: an invoice dated today and due today is
 * payable on receipt, which is normal here.
 */
export function dueDateIsSane(issued: Date | string, due: Date | string): boolean {
  const i = new Date(issued);
  const d = new Date(due);
  if (!Number.isFinite(i.getTime()) || !Number.isFinite(d.getTime())) return true;
  // Truncated in UTC, not in the server's local time. These dates arrive as
  // date-only strings, which JavaScript reads as midnight UTC, and the
  // server runs in UTC while the founder is on WAT — truncating locally
  // moved a date by a day and made an invoice due on the day it was raised
  // look like it fell due the day before.
  return utcDay(d) >= utcDay(i);
}

/** Midnight UTC on the day this instant falls, as a number. */
function utcDay(d: Date): number {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export const DUE_BEFORE_ISSUED_MESSAGE = "The payment due date is before the invoice date.";
