import test from "node:test";
import assert from "node:assert/strict";
import { readInvoiceDate, dueDateIsSane, MAX_FUTURE_DAYS } from "./document-dates.ts";

// 12 November 2026, the day the founder asked for this.
const NOW = new Date("2026-11-12T10:00:00Z").getTime();

test("THE REAL CASE: an invoice stamped 6 Nov can be moved to 28 Oct", () => {
  // INV-2026-017, MEDIA PRODUCTION TRAINING. It carried the day it was
  // created because nothing could ever set the date.
  const r = readInvoiceDate("2026-10-28", NOW);
  assert.equal(r.kind, "date");
  assert.equal(r.kind === "date" && r.value.toISOString().slice(0, 10), "2026-10-28");
});

test("ABSENT IS NOT THE SAME AS WRONG", () => {
  // An edit that changes a line and never mentions the date must leave the
  // date alone. Something unreadable must not pass as "leave it alone",
  // because then a typo looks like a successful edit.
  assert.equal(readInvoiceDate(undefined, NOW).kind, "absent");
  assert.equal(readInvoiceDate("not a date", NOW).kind, "error");
  assert.equal(readInvoiceDate("", NOW).kind, "error");
  assert.equal(readInvoiceDate(null, NOW).kind, "error");
  assert.equal(readInvoiceDate(20261028, NOW).kind, "error");
});

test("back-dating is the whole point, and is allowed as far back as he likes", () => {
  // Invoicing in November for work delivered in July is ordinary here.
  assert.equal(readInvoiceDate("2026-07-01", NOW).kind, "date");
  assert.equal(readInvoiceDate("2024-01-15", NOW).kind, "date");
});

test("a modest post-date is allowed; a mistyped year is refused", () => {
  assert.equal(readInvoiceDate("2026-12-31", NOW).kind, "date");
  const far = readInvoiceDate("2126-11-12", NOW);
  assert.equal(far.kind, "error");
  assert.match(far.kind === "error" ? far.message : "", /Check the year/);
});

test("the boundary is a year, and it is not off by a day", () => {
  const justInside = new Date(NOW + (MAX_FUTURE_DAYS - 1) * 86_400_000).toISOString();
  const justOutside = new Date(NOW + (MAX_FUTURE_DAYS + 1) * 86_400_000).toISOString();
  assert.equal(readInvoiceDate(justInside, NOW).kind, "date");
  assert.equal(readInvoiceDate(justOutside, NOW).kind, "error");
});

test("an ISO datetime works as well as a plain date", () => {
  assert.equal(readInvoiceDate("2026-10-28T09:30:00.000Z", NOW).kind, "date");
});

// ---- the due date has to follow it --------------------------------------

test("AN INVOICE CANNOT FALL DUE BEFORE IT WAS RAISED", () => {
  // Otherwise it is overdue the day it is sent, and chases a client for
  // money they were never asked for.
  assert.equal(dueDateIsSane("2026-10-28", "2026-10-01"), false);
  assert.equal(dueDateIsSane("2026-10-28", "2026-11-27"), true);
});

test("due on the day it is raised is payable on receipt, which is normal", () => {
  assert.equal(dueDateIsSane("2026-10-28", "2026-10-28"), true);
  // And the time of day on either must not decide it.
  assert.equal(dueDateIsSane("2026-10-28T23:00:00Z", "2026-10-28T01:00:00Z"), true);
});

test("an unreadable date does not fail the sanity check — that is the reader's job", () => {
  assert.equal(dueDateIsSane("nonsense", "2026-10-01"), true);
  assert.equal(dueDateIsSane("2026-10-28", "nonsense"), true);
});
