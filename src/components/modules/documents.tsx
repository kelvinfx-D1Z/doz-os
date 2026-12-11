"use client";

import { useCallback, useEffect, useState } from "react";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription,
} from "@/components/ui/dialog";
import { SectionHeader, EmptyState, StatusBadge } from "@/components/doz/ui-primitives";
import { useCurrentUser } from "@/hooks/use-current-user";
import { formatNGN, formatDate } from "@/lib/format";
import { collectableAmount, MONEY_EPSILON } from "@/lib/received-allocation";
import { isInvoiceContentEditable } from "@/lib/document-editability";
import { FileText, Plus, Loader2, ExternalLink, ArrowRightLeft, Banknote, Trash2, Send, Receipt as ReceiptIcon, Pencil, Copy, Wallet, Building2, AlertTriangle, Sheet as SheetIcon } from "lucide-react";
import { toast } from "sonner";
import { DocumentBuilder, type EditableDocument } from "@/components/modules/documents/document-builder";
import { CatalogueEditor } from "@/components/modules/documents/catalogue-editor";
import { RateCard } from "@/components/modules/documents/rate-card";
import { Budgets } from "@/components/modules/documents/budgets";
import { CompanySettingsDialog } from "@/components/doz/company-settings-dialog";

// Documents — quotations, invoices and receipts for clients. Reads/writes the
// same Invoice rows Finance and the client portal already use; this is not a
// second store or a second status vocabulary, just a founder-facing front end
// for issuing the paperwork.
//
// Money-only surface: gated FOUNDER-or-explicitly-granted at the app-shell
// nav level, matching canIssueDocuments() on the server.

interface AccountRef { id: string; name: string }
interface ProjectRef { id: string; name: string }
interface DocLine {
  id: string;
  section: string | null;
  description: string;
  subDescription: string | null;
  days: number;
  quantity: number;
  unitPrice: number;
  amount: number;
}

export interface Quotation {
  id: string;
  code: string;
  status: string;
  title: string | null;
  eventStart: string | null;
  eventEnd: string | null;
  total: number;
  subtotal: number;
  discount: number;
  vatRate: number;
  tax: number;
  whtRate: number;
  vatWithheldAtSource: boolean;
  targetNet: number | null;
  detailLevel: string;
  validUntil: string | null;
  convertedInvoiceId: string | null;
  createdAt: string;
  account: AccountRef | null;
  project: ProjectRef | null;
  lines: DocLine[];
}

export interface Invoice {
  id: string;
  code: string | null;
  status: string;
  title: string | null;
  amount: number;
  expectedCash: number;
  amountPaid: number;
  whtRate: number;
  vatWithheldAtSource: boolean;
  // Present on the row all along — the API returns the whole invoice — but
  // only typed here once the builder needed to reopen one for editing.
  eventStart: string | null;
  eventEnd: string | null;
  subtotal: number;
  discount: number;
  vatRate: number;
  targetNet: number | null;
  detailLevel: string;
  /** The date on the face of the invoice — editable, unlike the code. */
  issuedDate: string | null;
  dueDate: string | null;
  quotationId: string | null;
  createdAt: string;
  account: AccountRef | null;
  project: ProjectRef | null;
  lines: DocLine[];
}

interface ReceiptRow {
  id: string;
  code: string;
  amount: number;
  method: string | null;
  reference: string | null;
  receivedAt: string;
  balanceAfter: number;
  invoice: { id: string; code: string | null; amount: number; account: { name: string } | null } | null;
}

/** Opens the print route in a new tab — never in-app, so a client link never
 * carries the founder's own navigation chrome around it. */
function openDocument(type: "quotation" | "invoice" | "receipt", id: string) {
  window.open(`/documents/${type}/${id}/print`, "_blank", "noopener,noreferrer");
}

export function DocumentsModule() {
  const { user } = useCurrentUser();
  const isFounder = user?.role === "FOUNDER";
  const [quotations, setQuotations] = useState<Quotation[] | null>(null);
  const [invoices, setInvoices] = useState<Invoice[] | null>(null);
  const [receipts, setReceipts] = useState<ReceiptRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [paymentTarget, setPaymentTarget] = useState<Invoice | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Budgets is first in the chain (Budget -> Quotation -> Invoice ->
  // Receipt) and now the default view too — this whole tab exists because
  // the founder opened Documents looking for his budget and it wasn't
  // there; being first in the tab strip but not what loads would only half
  // answer that.
  const [activeTab, setActiveTab] = useState("budgets");
  // Set only by Budgets' "Create quotation" action, so the builder opens
  // with that project already chosen. Cleared whenever the builder closes,
  // so the plain "New document" button never inherits a stale preselection.
  const [quotationProjectId, setQuotationProjectId] = useState<string | undefined>(undefined);

  // The founder does not always come at this from the Budgets tab. He may be
  // looking at his quotations and want to raise the next one from a budget he
  // has already priced, so the picker lives here too rather than making him
  // navigate away and come back.
  const [budgetPickerOpen, setBudgetPickerOpen] = useState(false);
  const [pickable, setPickable] = useState<{ id: string; name: string; code: string | null; pricingStage: string }[] | null>(null);
  // Set only by a DRAFT quotation's own "Edit" action. Mutually exclusive
  // with quotationProjectId in practice (Edit opens on an existing
  // quotation, not a fresh one), and cleared the same way: whenever the
  // builder closes.
  const [editingDocument, setEditingDocument] = useState<EditableDocument | null>(null);

  // The header of every document — legal name, RC, TIN — and the payment
  // block at the foot of an invoice come from one CompanySettings row. It
  // was only reachable from the avatar menu, which is not where anyone is
  // standing when they notice an invoice has no account number on it. So
  // the way in lives here too, next to the documents it prints on.
  const [companyOpen, setCompanyOpen] = useState(false);
  // What the row is still missing, by label. Empty means nothing to warn
  // about; null means we have not looked yet — not the same thing, so the
  // banner does not flash on first paint.
  const [companyGaps, setCompanyGaps] = useState<string[] | null>(null);

  const loadCompany = useCallback(() => {
    if (!isFounder) return;
    fetch("/api/doz/company", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        const c = j?.company;
        if (!c) return;
        const gaps: string[] = [];
        // An invoice prints the payment block only when a bank detail
        // exists, so a blank row means the client is asked to pay with
        // nowhere to pay. That is the one worth interrupting for.
        if (!c.bankName || !c.bankAccount || !c.bankAccountName) gaps.push("bank account");
        if (!c.tin) gaps.push("TIN");
        if (!c.rcNumber) gaps.push("RC number");
        setCompanyGaps(gaps);
      })
      .catch(() => setCompanyGaps(null));
  }, [isFounder]);

  useEffect(() => { loadCompany(); }, [loadCompany]);

  const loadAll = useCallback(() => {
    return Promise.all([
      fetch("/api/doz/documents/quotations").then((r) => r.json().then((j) => ({ ok: r.ok, status: r.status, j }))),
      fetch("/api/doz/documents/invoices").then((r) => r.json().then((j) => ({ ok: r.ok, status: r.status, j }))),
      fetch("/api/doz/documents/receipts").then((r) => r.json().then((j) => ({ ok: r.ok, status: r.status, j }))),
    ]).then(([q, i, r]) => {
      if (!q.ok) throw new Error(q.j?.error || `Failed to load quotations (${q.status})`);
      if (!i.ok) throw new Error(i.j?.error || `Failed to load invoices (${i.status})`);
      if (!r.ok) throw new Error(r.j?.error || `Failed to load receipts (${r.status})`);
      setQuotations(q.j.quotations ?? []);
      setInvoices(i.j.invoices ?? []);
      setReceipts(r.j.receipts ?? []);
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadAll().catch((e) => {
      if (!cancelled) setError(e instanceof Error ? e.message : "Failed to load documents");
    });
    return () => {
      cancelled = true;
    };
  }, [loadAll]);

  // Budgets' "Create quotation" hand-off — the step that closes the
  // founder's gap: land in the document builder with the project already
  // chosen, rather than an empty picker he has to remember to fill in.
  function openBudgetPicker() {
    setBudgetPickerOpen(true);
    setPickable(null);
    fetch("/api/doz/projects")
      .then((r) => r.json())
      .then((d) => setPickable(d?.projects ?? []))
      .catch(() => setPickable([]));
  }

  function openQuotationBuilderFor(projectId: string) {
    setQuotationProjectId(projectId);
    setBuilderOpen(true);
  }

  // The founder's own request: "i can't edit the quotation... i need to
  // edit it before sending." Reopens the same builder, prefilled from this
  // document, saving back to it (PATCH) instead of minting a new one.
  //
  // The row only renders the action where the edit is allowed, and the
  // server refuses it regardless — a quotation must still be DRAFT, and an
  // invoice must have no money recorded against it. See
  // src/lib/document-editability.ts for why those two rules differ.
  function openEditQuotation(q: Quotation) {
    setEditingDocument({ ...q, kind: "QUOTATION" });
    setBuilderOpen(true);
  }

  // "in some cases we might still need to be able to edit the invoice, as
  // there are last minute changes to a client's needs." Same builder, same
  // grid, PATCHed back onto the same invoice number.
  function openEditInvoice(inv: Invoice) {
    setEditingDocument({
      ...inv,
      kind: "INVOICE",
      // Every invoice has a code; the row types it nullable because the
      // column is. Falling back to the id keeps the dialog title honest
      // rather than reading "Edit undefined" if one ever arrived without.
      code: inv.code ?? inv.id.slice(0, 8),
      // An invoice has a due date, not a validity window.
      validUntil: null,
    });
    setBuilderOpen(true);
  }

  async function convertToInvoice(q: Quotation) {
    setBusyId(q.id);
    try {
      const r = await fetch("/api/doz/documents/convert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quotationId: q.id }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || `Failed (${r.status})`);
      toast.success(`Converted to invoice ${j.invoice?.code ?? ""}`.trim());
      await loadAll();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't convert", { duration: 8000 });
    } finally {
      setBusyId(null);
    }
  }

  // DRAFT -> SENT. The draft state is deliberate: the founder prepares a
  // document without it going live, and nothing else in the app can move it
  // off DRAFT except a payment landing on it. Until this existed the PATCH
  // handlers on both routes were unreachable, so an invoice stayed invisible
  // to Finance and the client portal forever.
  // Start a new document from an existing one. The server mints a fresh
  // number and returns a DRAFT — no payment, no status, no conversion link
  // carried over. See src/lib/document-duplicate.ts.
  // The founder quoted without budgeting first. Turn the quotation back into
  // a cost sheet using the rate card's BP for each line, so the job has a
  // margin without him building the sheet by hand. Creates the project too if
  // the quotation has none — quoting first is exactly that case.
  async function buildBudget(id: string, code: string) {
    setBusyId(id);
    try {
      const r = await fetch("/api/doz/documents/quotations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ buildBudgetFor: id }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || `Failed (${r.status})`);
      toast.success(`Budget built from ${code}`, {
        description: j?.message,
        duration: j?.uncosted?.length ? 10000 : 5000,
      });
      await loadAll();
    } catch (e) {
      toast.error("Couldn't build that budget", {
        description: e instanceof Error ? e.message : undefined,
        duration: 8000,
      });
    } finally {
      setBusyId(null);
    }
  }

  async function duplicate(kind: "quotation" | "invoice", id: string, code: string) {
    setBusyId(id);
    try {
      const r = await fetch(`/api/doz/documents/${kind}s`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ duplicateOf: id }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || `Failed (${r.status})`);
      const made = j?.quotation?.code ?? j?.invoice?.code ?? "a new draft";
      toast.success(`${code} copied to ${made} — edit it before sending.`);
      await loadAll();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't duplicate", { duration: 8000 });
    } finally {
      setBusyId(null);
    }
  }

  async function markSent(kind: "quotation" | "invoice", id: string, code: string) {
    setBusyId(id);
    try {
      const endpoint =
        kind === "quotation"
          ? "/api/doz/documents/quotations"
          : "/api/doz/documents/invoices";
      const r = await fetch(endpoint, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          kind === "quotation"
            ? { quotationId: id, status: "SENT" }
            : { invoiceId: id, status: "SENT" },
        ),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || `Failed (${r.status})`);
      toast.success(`${code} marked as sent`);
      await loadAll();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't mark as sent", { duration: 8000 });
    } finally {
      setBusyId(null);
    }
  }

  async function deleteQuotation(q: Quotation) {
    if (!confirm(`Delete quotation ${q.code}? This cannot be undone.`)) return;
    setBusyId(q.id);
    try {
      const r = await fetch("/api/doz/documents/quotations", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quotationId: q.id }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || `Failed (${r.status})`);
      toast.success(`${q.code} deleted`);
      await loadAll();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't delete", { duration: 8000 });
    } finally {
      setBusyId(null);
    }
  }

  async function deleteInvoice(inv: Invoice) {
    if (!confirm(`Delete invoice ${inv.code ?? inv.id}? This cannot be undone.`)) return;
    setBusyId(inv.id);
    try {
      const r = await fetch("/api/doz/documents/invoices", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invoiceId: inv.id }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || `Failed (${r.status})`);
      toast.success(`${inv.code ?? "Invoice"} deleted`);
      await loadAll();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't delete", { duration: 8000 });
    } finally {
      setBusyId(null);
    }
  }

  if (error) return <Card className="p-6"><p className="text-sm text-destructive">{error}</p></Card>;
  if (!quotations || !invoices || !receipts) {
    return <div className="space-y-3"><Skeleton className="h-16 w-full" /><Skeleton className="h-24 w-full" /><Skeleton className="h-24 w-full" /></div>;
  }

  return (
    <div className="space-y-5">
      <SectionHeader
        icon={<FileText className="h-4 w-4" />}
        title="Documents"
        description="Quotations, invoices and receipts — issued from the same numbers Finance already tracks"
        action={
          <div className="flex gap-2">
            {isFounder && (
              <Button variant="outline" className="gap-1.5" onClick={() => setCompanyOpen(true)}>
                <Building2 className="h-4 w-4" /> Company details
              </Button>
            )}
            {isFounder && (
              <Button variant="outline" className="gap-1.5" onClick={openBudgetPicker}>
                <Wallet className="h-4 w-4" /> From a budget
              </Button>
            )}
            <Button className="gap-1.5" onClick={() => setBuilderOpen(true)}>
              <Plus className="h-4 w-4" /> New document
            </Button>
          </div>
        }
      />

      {isFounder && companyGaps !== null && companyGaps.length > 0 && (
        <Card className="flex items-start gap-3 border-amber-500/30 bg-amber-500/5 p-4">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">
              Your documents are printing without your {companyGaps.join(", ")}.
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {companyGaps.includes("bank account")
                ? "An invoice with no bank details asks the client to pay with nowhere to pay it."
                : "These print in the footer of every quotation, invoice and receipt."}
            </p>
          </div>
          <Button size="sm" variant="outline" className="shrink-0 gap-1.5" onClick={() => setCompanyOpen(true)}>
            <Building2 className="h-3.5 w-3.5" /> Fill them in
          </Button>
        </Card>
      )}

      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList>
          {/* First in the chain (Budget -> Quotation -> Invoice -> Receipt),
              so it goes first here too. Not founder-only — a production
              manager or freelancer needs to reach their own budgets. */}
          <TabsTrigger value="budgets">Budgets</TabsTrigger>
          <TabsTrigger value="quotations">Quotations</TabsTrigger>
          <TabsTrigger value="invoices">Invoices</TabsTrigger>
          <TabsTrigger value="receipts">Receipts</TabsTrigger>
          {isFounder && <TabsTrigger value="catalogue">Catalogue</TabsTrigger>}
          {isFounder && <TabsTrigger value="rate-card">Rate Card</TabsTrigger>}
        </TabsList>

        <TabsContent value="budgets">
          <Budgets onCreateQuotation={openQuotationBuilderFor} />
        </TabsContent>

        <TabsContent value="quotations">
          <div className="space-y-3">
            {quotations.length === 0 ? (
              <EmptyState icon={<FileText className="h-8 w-8" />} title="No quotations yet" hint="Create one to send a client a priced proposal." />
            ) : (
              quotations.map((q) => (
                <QuotationRow
                  key={q.id}
                  q={q}
                  busy={busyId === q.id}
                  onConvert={() => convertToInvoice(q)}
                  onDelete={() => deleteQuotation(q)}
                  onMarkSent={() => markSent("quotation", q.id, q.code)}
                  onEdit={() => openEditQuotation(q)}
                  onDuplicate={() => duplicate("quotation", q.id, q.code)}
                  onBuildBudget={() => buildBudget(q.id, q.code)}
                />
              ))
            )}
          </div>
        </TabsContent>

        <TabsContent value="invoices">
          <div className="space-y-3">
            {invoices.length === 0 ? (
              <EmptyState icon={<Banknote className="h-8 w-8" />} title="No invoices yet" hint="Convert a quotation, or create an invoice directly." />
            ) : (
              invoices.map((inv) => (
                <InvoiceRow
                  key={inv.id}
                  inv={inv}
                  busy={busyId === inv.id}
                  onDelete={() => deleteInvoice(inv)}
                  onRecordPayment={() => setPaymentTarget(inv)}
                  onMarkSent={() => markSent("invoice", inv.id, inv.code ?? "Invoice")}
                  onEdit={() => openEditInvoice(inv)}
                  onDuplicate={() => duplicate("invoice", inv.id, inv.code ?? "this invoice")}
                />
              ))
            )}
          </div>
        </TabsContent>

        <TabsContent value="receipts">
          <div className="space-y-3">
            {receipts.length === 0 ? (
              <EmptyState icon={<ReceiptIcon className="h-8 w-8" />} title="No receipts yet" hint="Receipts appear here once a payment is recorded against an invoice." />
            ) : (
              receipts.map((r) => <ReceiptRowCard key={r.id} r={r} />)
            )}
          </div>
        </TabsContent>

        {isFounder && (
          <TabsContent value="catalogue">
            <CatalogueEditor />
          </TabsContent>
        )}

        {isFounder && (
          <TabsContent value="rate-card">
            <RateCard />
          </TabsContent>
        )}
      </Tabs>

      <CompanySettingsDialog
        open={companyOpen}
        onOpenChange={(v) => { setCompanyOpen(v); if (!v) loadCompany(); }}
      />

      <Dialog open={budgetPickerOpen} onOpenChange={setBudgetPickerOpen}>
        <DialogContent className="sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle>Quote from a budget</DialogTitle>
            <DialogDescription>
              A budget brings its lines straight in. One you have already priced
              uses those figures; one you have not is quoted from the rate card,
              falling back to the section markup — check those before sending.
            </DialogDescription>
          </DialogHeader>
          {pickable === null ? (
            <Skeleton className="h-24 w-full" />
          ) : pickable.length === 0 ? (
            <p className="text-sm text-muted-foreground">No projects yet.</p>
          ) : (
            <div className="max-h-[50vh] space-y-1.5 overflow-y-auto">
              {/* Every budget is selectable. Requiring OFFICIAL blocked the
                  founder from quoting a budget he had approved through the
                  cost sheet — two different things called approval. An
                  unconverted budget quotes at its suggested prices (rate card,
                  then markup), which is what converting would have written. */}
              {pickable.map((p) => {
                const priced = p.pricingStage === "OFFICIAL";
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => { setBudgetPickerOpen(false); openQuotationBuilderFor(p.id); }}
                    className="flex w-full items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-left text-sm hover:bg-muted/50"
                  >
                    <span className="min-w-0 truncate">
                      {p.code && <span className="mr-2 font-mono text-[10px] text-muted-foreground">{p.code}</span>}
                      {p.name}
                    </span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {priced ? "Priced" : "At suggested prices"}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <DocumentBuilder
        // Forces a fresh mount whenever the preselected project changes, or
        // a different quotation is opened for editing, so DocumentBuilder
        // can seed all of its state once at construction — via useState
        // initializers — instead of effects syncing props into state after
        // the fact. The plain "New document" flow never changes this key,
        // so it keeps behaving exactly as before: one persistent instance
        // across repeated opens.
        key={editingDocument ? `edit-${editingDocument.id}` : (quotationProjectId ?? "__manual__")}
        open={builderOpen}
        onOpenChange={(open) => {
          setBuilderOpen(open);
          if (!open) {
            setQuotationProjectId(undefined);
            setEditingDocument(null);
          }
        }}
        onSaved={() => {
          loadAll().catch(() => {});
          // Land on the tab the document actually lives on. Sending the
          // founder to Quotations after editing an invoice would leave him
          // looking for a change he could not see.
          setActiveTab(editingDocument?.kind === "INVOICE" ? "invoices" : "quotations");
        }}
        initialProjectId={quotationProjectId}
        initialDocument={editingDocument}
      />
      <RecordPaymentDialog
        invoice={paymentTarget}
        onOpenChange={(open) => { if (!open) setPaymentTarget(null); }}
        onSaved={() => loadAll().catch(() => {})}
      />
    </div>
  );
}

// Says what the quotation's own status actually is, rather than a single
// "Sent" caught-all for every non-DRAFT status — labelling an EXPIRED or
// DECLINED quotation "Sent" would be a small lie in the founder's own
// ledger about a document that never got that far or didn't land.
function quotationLockedReason(status: string): string {
  switch (status) {
    case "SENT":
      return "Sent — create a new quotation to change it.";
    case "ACCEPTED":
      return "Accepted — create a new quotation to change it.";
    case "DECLINED":
      return "Declined — create a new quotation to change it.";
    case "EXPIRED":
      return "Expired — create a new quotation to change it.";
    default:
      return "Locked — create a new quotation to change it.";
  }
}

function QuotationRow({
  q, busy, onConvert, onDelete, onMarkSent, onEdit, onDuplicate, onBuildBudget,
}: {
  q: Quotation;
  busy: boolean;
  onConvert: () => void;
  onDelete: () => void;
  onMarkSent: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onBuildBudget: () => void;
}) {
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs font-semibold text-primary">{q.code}</span>
            <StatusBadge status={q.status} />
            {q.convertedInvoiceId && (
              <span className="text-[10px] text-muted-foreground">→ converted to invoice</span>
            )}
          </div>
          <p className="mt-1.5 text-sm font-semibold">{q.title || q.account?.name || "Untitled quotation"}</p>
          <p className="text-xs text-muted-foreground">
            {q.account?.name ?? "No client"} · {formatDate(q.createdAt)}
            {q.lines.length > 0 && ` · ${q.lines.length} line item${q.lines.length === 1 ? "" : "s"}`}
          </p>
        </div>
        <div className="text-right">
          <p className="text-lg font-bold tracking-tight">{formatNGN(q.total)}</p>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
        <Button size="sm" variant="outline" className="h-7 gap-1.5" onClick={() => openDocument("quotation", q.id)}>
          <ExternalLink className="h-3.5 w-3.5" /> Open
        </Button>
        {q.status === "DRAFT" ? (
          <Button size="sm" variant="outline" className="h-7 gap-1.5" disabled={busy} onClick={onEdit}>
            <Pencil className="h-3.5 w-3.5" /> Edit
          </Button>
        ) : (
          <span className="text-[11px] text-muted-foreground">
            {quotationLockedReason(q.status)}
          </span>
        )}
        {q.status === "DRAFT" && (
          <Button size="sm" variant="outline" className="h-7 gap-1.5" disabled={busy} onClick={onMarkSent}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />} Mark as sent
          </Button>
        )}
        {/* Available whatever the status: copying a sent or accepted quotation
            is the most useful case — it is the one already proven with a
            client. The copy is always a new DRAFT, so nothing is rewritten. */}
        <Button size="sm" variant="outline" className="h-7 gap-1.5" disabled={busy} onClick={onDuplicate}>
          <Copy className="h-3.5 w-3.5" /> Duplicate
        </Button>
        {/* Only useful before a cost sheet exists — the server refuses once
            the project already has lines rather than doubling the budget. */}
        <Button size="sm" variant="outline" className="h-7 gap-1.5" disabled={busy} onClick={onBuildBudget}>
          <Wallet className="h-3.5 w-3.5" /> Build budget
        </Button>
        {!q.convertedInvoiceId && (
          <Button size="sm" variant="outline" className="h-7 gap-1.5" disabled={busy} onClick={onConvert}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowRightLeft className="h-3.5 w-3.5" />} Convert to invoice
          </Button>
        )}
        {!q.convertedInvoiceId && (
          <Button size="sm" variant="outline" className="h-7 gap-1.5 text-destructive hover:text-destructive" disabled={busy} onClick={onDelete}>
            <Trash2 className="h-3.5 w-3.5" /> Delete
          </Button>
        )}
      </div>
    </Card>
  );
}

function InvoiceRow({
  inv, busy, onDelete, onRecordPayment, onMarkSent, onEdit, onDuplicate,
}: { inv: Invoice; busy: boolean; onDelete: () => void; onRecordPayment: () => void; onMarkSent: () => void; onEdit: () => void; onDuplicate: () => void }) {
  const collectable = collectableAmount(inv);
  const balance = Math.max(0, collectable - inv.amountPaid);
  const canRecordPayment = inv.status !== "PAID" && balance > MONEY_EPSILON;
  const canDelete = inv.amountPaid <= 0;
  // The same rule the server enforces, so the button is absent exactly when
  // the write would be refused rather than offering an action that fails.
  const canEdit = isInvoiceContentEditable(inv.status, inv.amountPaid);

  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs font-semibold text-primary">{inv.code ?? inv.id.slice(0, 8)}</span>
            <StatusBadge status={inv.status} />
          </div>
          <p className="mt-1.5 text-sm font-semibold">{inv.title || inv.account?.name || "Untitled invoice"}</p>
          <p className="text-xs text-muted-foreground">
            {/* The date on the document, not the day the row was made. Once
                an invoice can be dated by hand the two part company, and the
                list should agree with what the client is holding. */}
            {inv.account?.name ?? "No client"} · {formatDate(inv.issuedDate ?? inv.createdAt)}
            {inv.lines.length > 0 && ` · ${inv.lines.length} line item${inv.lines.length === 1 ? "" : "s"}`}
          </p>
        </div>
        <div className="text-right">
          <p className="text-lg font-bold tracking-tight">{formatNGN(inv.amount)}</p>
          {inv.amountPaid > 0 && (
            <p className="text-[10px] text-muted-foreground">{formatNGN(inv.amountPaid)} paid</p>
          )}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
        <Button size="sm" variant="outline" className="h-7 gap-1.5" onClick={() => openDocument("invoice", inv.id)}>
          <ExternalLink className="h-3.5 w-3.5" /> Open
        </Button>
        {/* The numbers with their formulas, no letterhead — a working copy
            he can change and have recalculate. Every invoice has one. */}
        <Button
          size="sm"
          variant="outline"
          className="h-7 gap-1.5"
          onClick={() => { window.location.href = `/api/doz/documents/invoices/export?id=${inv.id}`; }}
          title="Download as a spreadsheet with live formulas"
        >
          <SheetIcon className="h-3.5 w-3.5" /> Excel
        </Button>
        {canEdit && (
          <Button size="sm" variant="outline" className="h-7 gap-1.5" disabled={busy} onClick={onEdit}>
            <Pencil className="h-3.5 w-3.5" />
            {/* Past DRAFT this rewrites a document the client already holds,
                under the same number. Saying "Re-issue" rather than "Edit"
                is the difference between a correction he meant to make and
                one he did not realise he was making. */}
            {inv.status === "DRAFT" ? "Edit" : "Re-issue"}
          </Button>
        )}
        {inv.status === "DRAFT" && (
          <Button size="sm" variant="outline" className="h-7 gap-1.5" disabled={busy} onClick={onMarkSent}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />} Mark as sent
          </Button>
        )}
        {/* Any status: the invoice worth copying is usually one already sent. */}
        <Button size="sm" variant="outline" className="h-7 gap-1.5" disabled={busy} onClick={onDuplicate}>
          <Copy className="h-3.5 w-3.5" /> Duplicate
        </Button>
        {canRecordPayment && (
          <Button size="sm" variant="outline" className="h-7 gap-1.5" onClick={onRecordPayment}>
            <Banknote className="h-3.5 w-3.5" /> Record payment
          </Button>
        )}
        {canDelete && (
          <Button size="sm" variant="outline" className="h-7 gap-1.5 text-destructive hover:text-destructive" disabled={busy} onClick={onDelete}>
            <Trash2 className="h-3.5 w-3.5" /> Delete
          </Button>
        )}
      </div>
    </Card>
  );
}

function ReceiptRowCard({ r }: { r: ReceiptRow }) {
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs font-semibold text-primary">{r.code}</span>
            {r.method && <Badge variant="outline" className="text-[10px]">{r.method}</Badge>}
          </div>
          <p className="mt-1.5 text-sm font-semibold">{r.invoice?.account?.name ?? "—"}</p>
          <p className="text-xs text-muted-foreground">
            {r.invoice?.code ?? "—"} · {formatDate(r.receivedAt)}
          </p>
        </div>
        <div className="text-right">
          <p className="text-lg font-bold tracking-tight">{formatNGN(r.amount)}</p>
          <p className="text-[10px] text-muted-foreground">balance {formatNGN(r.balanceAfter)}</p>
        </div>
      </div>
      <div className="mt-3 flex justify-end border-t border-border pt-3">
        <Button size="sm" variant="outline" className="h-7 gap-1.5" onClick={() => openDocument("receipt", r.id)}>
          <ExternalLink className="h-3.5 w-3.5" /> Open
        </Button>
      </div>
    </Card>
  );
}

function RecordPaymentDialog({
  invoice, onOpenChange, onSaved,
}: { invoice: Invoice | null; onOpenChange: (open: boolean) => void; onSaved: () => void }) {
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("");
  const [reference, setReference] = useState("");
  const [receivedAt, setReceivedAt] = useState("");
  const [saving, setSaving] = useState(false);

  const open = invoice !== null;
  const balance = invoice ? Math.max(0, collectableAmount(invoice) - invoice.amountPaid) : 0;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!invoice || saving) return;
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0) {
      toast.error("Enter the amount received as a positive number");
      return;
    }
    setSaving(true);
    try {
      const r = await fetch("/api/doz/documents/receipts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          invoiceId: invoice.id,
          amount: amt,
          method: method.trim() || undefined,
          reference: reference.trim() || undefined,
          receivedAt: receivedAt || undefined,
        }),
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || `Failed (${r.status})`);
      toast.success(`Receipt ${j.receipt?.code ?? ""} recorded`.trim());
      setAmount("");
      setMethod("");
      setReference("");
      setReceivedAt("");
      onOpenChange(false);
      onSaved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't record payment", { duration: 8000 });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>Record payment</DialogTitle>
          <DialogDescription>
            {invoice ? `${invoice.code ?? "Invoice"} · balance ${formatNGN(balance)}` : ""}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="rp-amount">Amount received (NGN) *</Label>
            <Input id="rp-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required autoFocus />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="rp-method">Method</Label>
              <Input id="rp-method" value={method} onChange={(e) => setMethod(e.target.value)} placeholder="Bank transfer" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rp-ref">Reference</Label>
              <Input id="rp-ref" value={reference} onChange={(e) => setReference(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="rp-date">Received on</Label>
            <Input id="rp-date" type="date" value={receivedAt} onChange={(e) => setReceivedAt(e.target.value)} />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={saving} className="gap-1.5">
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Record payment
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
