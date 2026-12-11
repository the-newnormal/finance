import { ArrowLeft, Check, FileText } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { StatusBadge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TBody, TD, TH, THead } from "@/components/ui/table";
import QRCode from "qrcode";
import type { ClaimItem } from "@/lib/claim-items";
import { hiddenBudgetName } from "@/lib/claims";
import { decryptPayout, type PayoutDetails } from "@/lib/crypto";
import { formatDate, formatSGD } from "@/lib/money";
import { buildPayNowPayload } from "@/lib/paynow";
import { receiptCheckEnabled, StoredFindings } from "@/lib/receipt-check";
import { rejectionReason } from "@/lib/receipt-fixes";
import { requireMember } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { CLAIM_COLUMNS, isFinance, PAYOUT_LABEL, type Claim, type ClaimEvent, type Member, type ReceiptCheck } from "@/lib/types";
import { AttachFiles, MarkPaidForm, PaidByCorrection, ReviewActions } from "./claim-actions";
import { ReceiptCheckPanel } from "./receipt-check-panel";

export const metadata = { title: "Claim" };

// The AI receipt check (a server action on this page) can take most of a minute: 60 s is allowed on
// every Vercel plan, and the check itself gives up after 55 s (src/lib/receipt-check.ts).
export const maxDuration = 60;

const EVENT_LABEL: Record<Exclude<ClaimEvent["action"], "paid">, string> = {
  submitted: "Submitted",
  reviewed: "Approved by reviewer",
  approved: "Approved by Finance",
  rejected: "Rejected",
  edited: "Disbursement corrected by Finance",
};
// 'paid' (the database's word) reads as the glossary's: a claimant is reimbursed, an invoice settled,
// or the card paid it (0014). Each payment is labelled by how it was recorded then (its note starts
// "Debit card · "): a later correction to or from card is its own 'edited' entry. A direct payment
// is recorded by Finance, not submitted.
function eventLabel(e: Pick<ClaimEvent, "action" | "note">, c: Pick<Claim, "kind" | "direct">) {
  if (e.action === "paid") return e.note?.startsWith("Debit card · ") ? "Paid by card" : c.kind === "invoice" ? "Settled" : "Reimbursed";
  if (e.action === "submitted" && c.direct) return "Recorded by Finance";
  return EVENT_LABEL[e.action];
}

export default async function ClaimPage({ params, searchParams }: PageProps<"/claims/[id]">) {
  const [{ id }, { submitted, unsaved }] = await Promise.all([params, searchParams]);
  const me = await requireMember();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) notFound(); // a mistyped link
  const supabase = await createClient();

  // RLS: only the claimant and people with purview over its division get a row.
  const { data: claim, error } = await supabase.from("claims").select(CLAIM_COLUMNS).eq("id", id).maybeSingle<Claim>();
  if (error) throw new Error(`claim read failed: ${error.code}`); // an outage, not a missing claim
  if (!claim) notFound();

  const [budget, category, events, files] = await Promise.all([
    supabase.from("budgets").select("name").eq("id", claim.budget_id).maybeSingle(),
    supabase.from("categories").select("name").eq("id", claim.category_id).maybeSingle(),
    supabase.from("claim_events").select("id, action, actor_name, note, at").eq("claim_id", claim.id).order("at").order("id"),
    // Signed as the viewer, so storage RLS decides; links last ten minutes.
    // Imported claims and direct payments may have no files yet.
    claim.attachment_paths.length
      ? supabase.storage.from("receipts").createSignedUrls(claim.attachment_paths, 600)
      : { data: [] as { path: string | null; signedUrl: string }[], error: null },
  ]);
  for (const r of [budget, category, events, files]) if (r.error) throw new Error(`claim page read failed`);
  const ref = `NN-${claim.id.slice(0, 8).toUpperCase()}`;
  // The divisions this viewer leads (RLS: their own rows only).
  const { data: myDivisions, error: divisionsError } = await supabase.from("division_leads").select("division_id").eq("member_id", me.id);
  if (divisionsError) throw new Error(`divisions read failed: ${divisionsError.code}`);
  const may = permissions(me, claim, (myDivisions ?? []).map((d) => d.division_id as string));
  const payout = may.seePayout ? await payoutPanel(supabase, claim, ref) : null;
  // This viewer's own AI receipt check (RLS: each reviewer reads only theirs). If it can't be read,
  // the panel is left out; if what was saved isn't a check's shape, it is checked afresh.
  const aiEnabled = receiptCheckEnabled();
  let check: ReceiptCheck | null = null;
  let checkReadable = may.seeCheck;
  if (may.seeCheck) {
    const { data, error: checkError } = await supabase.from("receipt_checks")
      .select("verdict, summary, findings, files_checked, model, checked_at")
      .eq("claim_id", claim.id).eq("checked_by", me.id).maybeSingle<ReceiptCheck>();
    if (checkError) console.error("receipt check read failed", { code: checkError.code });
    checkReadable = !checkError;
    const findings = data && StoredFindings.safeParse(data.findings);
    if (findings && !findings.success) console.error("receipt check findings malformed");
    check = data && findings?.success ? { ...data, findings: findings.data } : null;
  }
  // Only a claim whose claimant was told about the check is checked (ai_check_notice, 0008).
  let told = false;
  if (aiEnabled && may.runCheck) {
    const { data, error: noticeError } = await supabase.from("claims").select("ai_check_notice").eq("id", claim.id).maybeSingle();
    if (noticeError) console.error("receipt check notice read failed", { code: noticeError.code });
    told = data?.ai_check_notice === true;
  }
  const canRunCheck = may.runCheck && aiEnabled && told;
  // Finance only (RLS on bank_balances); everyone else gets none.
  const { data: accounts, error: accountsError } = may.markPaid
    ? await supabase.from("bank_balances").select("account_id, name, last4, balance_cents").eq("active", true).order("name")
    : { data: [], error: null };
  if (accountsError) throw new Error(`bank accounts read failed: ${accountsError.code}`);
  const shortfall = may.seePayout ? await fundingShortfall(supabase, claim) : null;
  const items = await claimItems(supabase, claim.id);

  return (
    <>
      <Link href={claim.claimant_id === me.id ? "/claims" : "/review"} className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-soft hover:text-ink">
        <ArrowLeft className="size-4" /> Back
      </Link>
      {submitted && <Alert tone="success" className="mb-6">Thanks! Your claim has been submitted. We&apos;ll email you when it&apos;s approved.</Alert>}
      {unsaved && <Alert className="mb-6">Your payout details couldn&apos;t be remembered for next time. You&apos;ll need to enter them again on your next claim.</Alert>}

      {shortfall && (
        <Alert className="mb-6">
          {shortfall.reserve ? "The reserve" : "This claim's budget"} is {formatSGD(shortfall.cents)} short
          {claim.status === "approved" ? " now that this claim is approved" : " of this claim's amount"}.
          {" "}This doesn&apos;t stop it, but check before disbursing.
          {!shortfall.reserve && <> <Link href={`/budgets/${claim.budget_id}`} className="font-medium underline underline-offset-4">Take a loan from the reserve</Link> on the budget&apos;s page.</>}
        </Alert>
      )}

      <div className="grid gap-6 [&>*]:min-w-0 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="grid content-start gap-6">
          <Card>
            <CardHeader className="gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <StatusBadge status={claim.status} kind={claim.kind} byCard={claim.paid_by_card} />
                <span className="text-xs text-ink-soft">{ref}</span>
                {claim.imported && <span className="rounded-full bg-ink/5 px-2 py-0.5 text-[11px] text-ink-soft">Imported</span>}
              </div>
              <div className="flex flex-wrap items-end justify-between gap-2">
                <CardTitle className="text-3xl">{formatSGD(claim.amount_cents)}</CardTitle>
                <span className="text-sm text-ink-soft">{claim.direct ? "Direct payment" : claim.kind === "invoice" ? "Vendor invoice" : "Reimbursement"}</span>
              </div>
            </CardHeader>
            <CardContent>
              <dl className="grid gap-x-6 gap-y-4 text-sm sm:grid-cols-2">
                <Item label="Budget">{budget.data?.name ?? hiddenBudgetName(claim.division_id)}</Item>
                <Item label="Category">{category.data?.name ?? "—"}</Item>
                <Item label={claim.direct ? "Recorded by" : "Submitted by"}>{claim.claimant_name}</Item>
                <Item label={claim.direct ? "Recorded" : "Submitted"}>{formatDate(claim.created_at)}</Item>
                {claim.direct ? (
                  <>
                    <Item label="Paid to">{claim.vendor_name}</Item>
                    {/* Its 'paid' event, which a Bank correction of the date moves too (0014). */}
                    <Item label="Date paid">{formatDate(((events.data ?? []) as ClaimEvent[]).findLast((e) => e.action === "paid")?.at)}</Item>
                  </>
                ) : claim.kind === "invoice" ? (
                  <>
                    <Item label="Vendor">{claim.vendor_name}</Item>
                    <Item label="Due">{claim.due_date ? formatDate(claim.due_date) : "—"}</Item>
                  </>
                ) : (
                  <Item label="Date of purchase">{claim.expense_date ? formatDate(claim.expense_date) : "—"}</Item>
                )}
                {claim.direct ? (
                  <Item label="Paid by">{claim.paid_by_card ? "Normal's debit card" : "Bank transfer by Finance"}</Item>
                ) : claim.paid_by_card ? (
                  // The card paid the shop or vendor: no money went to the payout details given.
                  <Item label="Paid by">Normal&apos;s debit card</Item>
                ) : (
                  <Item label="Pay to">{claim.payout_type ? `${PAYOUT_LABEL[claim.payout_type]} · ${claim.payout_masked}` : (claim.kind === "invoice" ? "Settled before this app" : "Reimbursed before this app")}</Item>
                )}
                <Item label="Description" className="sm:col-span-2"><p className="whitespace-pre-wrap">{claim.description}</p></Item>
                {claim.rejection_reason && <Item label="Reason for rejection" className="sm:col-span-2">{claim.rejection_reason}</Item>}
              </dl>
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle>{claim.kind === "invoice" ? "Invoice" : "Receipts"}</CardTitle></CardHeader>
            <CardContent className="grid gap-3 sm:grid-cols-2">
              {!claim.attachment_paths.length && <p className="text-sm text-ink-soft sm:col-span-2">No files yet.</p>}
              {(files.data ?? []).map((f) => {
                // Uploads are named <hex or digits>-<file>: show just the file.
                const name = (f.path ?? "").split("/").pop()?.replace(/^[0-9a-f]+-/i, "") ?? "file";
                return f.signedUrl ? (
                  <a key={f.path} href={f.signedUrl} target="_blank" rel="noreferrer" className="flex items-center gap-3 rounded-xl border border-line p-3 text-sm hover:bg-canvas">
                    <span className="grid size-10 place-items-center rounded-lg bg-canvas"><FileText className="size-5 text-ink-soft" /></span>
                    <span className="truncate">{name}</span>
                  </a>
                ) : (
                  <div key={f.path} className="rounded-xl border border-line p-3 text-sm text-ink-soft">{name} (unavailable)</div>
                );
              })}
              {may.attach && <AttachFiles claimId={claim.id} uid={me.id} room={5 - claim.attachment_paths.length} />}
            </CardContent>
          </Card>

          {items.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>What was bought</CardTitle>
                <CardDescription>Read from the receipts by AI as they were attached. Amounts are as printed, before any tax or service charge: check them against the receipts.</CardDescription>
              </CardHeader>
              <CardContent>
                <Table>
                  <THead><tr><TH>Item</TH><TH>Category</TH><TH className="text-right">Amount</TH></tr></THead>
                  <TBody>
                    {items.map((i, n) => (
                      <tr key={n}>
                        <TD>{i.description}</TD>
                        <TD className="text-ink-soft">{i.category ?? "—"}</TD>
                        <TD className="text-right tabular-nums">{i.amount_cents === null ? "—" : formatSGD(i.amount_cents)}</TD>
                      </tr>
                    ))}
                  </TBody>
                </Table>
              </CardContent>
            </Card>
          )}
        </div>

        <div className="grid content-start gap-6">
          {may.decide && (
            <Card>
              <CardHeader><CardTitle>{claim.status === "pending_finance" ? "Finance approval" : "Your review"}</CardTitle></CardHeader>
              <CardContent>
                <ReviewActions claimId={claim.id} canApprove canReject
                  approveLabel={claim.status === "pending_finance" ? (claim.kind === "invoice" ? "Approve for settlement" : "Approve for reimbursement") : "Approve"}
                  suggestedReason={check && rejectionReason(check)} />
              </CardContent>
            </Card>
          )}

          {checkReadable && (check || canRunCheck) && (
            <ReceiptCheckPanel claimId={claim.id} check={check} canRun={canRunCheck} autoRun={canRunCheck && !check} />
          )}

          {payout && (
            <Card>
              <CardHeader><CardTitle>{claim.kind === "invoice" ? "Settle invoice" : "Reimburse"}</CardTitle></CardHeader>
              <CardContent className="grid gap-4 text-sm">
                {"error" in payout ? (
                  <Alert>{payout.error}</Alert>
                ) : (
                  <>
                    {payout.qr && (
                      <div className="grid justify-items-center gap-2 rounded-xl bg-white p-4">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={payout.qr} alt="PayNow QR code" className="size-56" />
                        <p className="text-center text-xs text-ink-soft">Scan with your bank app. Amount and reference are pre-filled.</p>
                      </div>
                    )}
                    <dl className="grid gap-2">
                      <Item label="Method">{PAYOUT_LABEL[payout.details.type]}{payout.details.type === "bank" && " (manual transfer)"}</Item>
                      <Item label="Name">{payout.details.name}</Item>
                      {payout.details.proxy && <Item label={payout.details.type === "paynow_uen" ? "UEN" : "Mobile"}><span className="font-mono">{payout.details.proxy}</span></Item>}
                      {payout.details.type === "bank" && (
                        <>
                          <Item label="Bank">{payout.details.bankName}</Item>
                          <Item label="Account"><span className="font-mono">{payout.details.accountNumber}</span></Item>
                        </>
                      )}
                      <Item label="Reference"><span className="font-mono">{ref}</span></Item>
                    </dl>
                  </>
                )}
                {/* Only once Finance can see where the money goes. */}
                {may.markPaid && !("error" in payout) && (
                  <MarkPaidForm
                    claimId={claim.id}
                    accounts={(accounts ?? []).map((a) => ({
                      id: a.account_id as string,
                      label: `${a.name} (•••• ${a.last4}) · ${formatSGD(Number(a.balance_cents))} expected`,
                    }))}
                  />
                )}
              </CardContent>
            </Card>
          )}

          {may.correctPaidBy && (
            <Card>
              <CardHeader>
                <CardTitle>How it was paid</CardTitle>
                <CardDescription>{claim.paid_by_card ? "Paid with Normal's debit card." : "Paid by transfer."} Correct it if the bank statement says otherwise.</CardDescription>
              </CardHeader>
              <CardContent className="grid">
                <PaidByCorrection claimId={claim.id} byCard={claim.paid_by_card} />
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader><CardTitle>History</CardTitle></CardHeader>
            <CardContent>
              <ol className="grid gap-3 text-sm">
                {((events.data ?? []) as ClaimEvent[]).map((e) => (
                  <li key={e.id} className="flex gap-3">
                    <span className={`mt-0.5 grid size-5 shrink-0 place-items-center rounded-full ${e.action === "rejected" ? "bg-orange/50" : "bg-teal"}`}>
                      <Check className="size-3" />
                    </span>
                    <div>
                      <div className="font-medium">{eventLabel(e, claim)}</div>
                      <div className="text-xs text-ink-soft">{e.actor_name} · {formatDate(e.at)}</div>
                      {e.note && <div className="mt-1 rounded-lg bg-canvas px-2.5 py-1.5 text-xs">{e.note}</div>}
                    </div>
                  </li>
                ))}
              </ol>
            </CardContent>
          </Card>
        </div>
      </div>
    </>
  );
}

// What the claim bought (0012), with each item's category by name; none if it lists none. Advice for
// whoever reads the claim, so if it can't be read the page goes on without it.
async function claimItems(supabase: Awaited<ReturnType<typeof createClient>>, claimId: string) {
  const { data, error } = await supabase.from("claims").select("items").eq("id", claimId).maybeSingle();
  if (error) console.error("claim items read failed", { code: error.code });
  const items: ClaimItem[] = Array.isArray(data?.items) ? data.items : [];
  const ids = [...new Set(items.map((i) => i.category_id).filter((c): c is string => !!c))];
  const { data: categories } = ids.length ? await supabase.from("categories").select("id, name").in("id", ids) : { data: [] };
  const name = new Map((categories ?? []).map((c) => [c.id as string, c.name as string]));
  return items.map((i) => ({ ...i, category: (i.category_id && name.get(i.category_id)) || null }));
}

function Item({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={className}>
      <dt className="text-xs uppercase tracking-wide text-ink-soft">{label}</dt>
      <dd className="mt-0.5">{children}</dd>
    </div>
  );
}

// What to offer this viewer. Display only: decide_claim, mark_paid and claim_payout_enc check again.
// Nobody reviews their own claim; only Finance finalises (its own included).
function permissions(me: Member, c: Claim, ledDivisions: string[]) {
  const own = c.claimant_id === me.id;
  const reviews =
    c.status === "pending_review" && !own &&
    (isFinance(me) || (me.role === "lead" && c.division_id !== null && ledDivisions.includes(c.division_id)));
  const finalises = c.status === "pending_finance" && isFinance(me);
  return {
    decide: reviews || finalises,
    seePayout: isFinance(me) && (c.status === "pending_finance" || c.status === "approved"),
    markPaid: isFinance(me) && c.status === "approved",
    // Paid by card or by transfer, corrected afterwards (set_paid_by_card checks again).
    correctPaidBy: isFinance(me) && c.status === "paid",
    // Claims allowed to start without files (0005, 0014) get them later.
    attach: isFinance(me) && (c.imported || c.direct) && c.attachment_paths.length < 5,
    // The AI receipt check: whoever can decide the claim now runs one, and each reviewer sees only
    // their own. record_receipt_check checks again.
    seeCheck: isFinance(me) || me.role === "lead",
    runCheck: reviews || finalises,
  };
}

// Finance's view of where the money goes: decrypted here, with the claimant's id as AAD, and a
// PayNow QR once the claim is approved.
async function payoutPanel(
  supabase: Awaited<ReturnType<typeof createClient>>,
  claim: Claim,
  ref: string,
): Promise<{ details: PayoutDetails; qr: string | null } | { error: string }> {
  const { data, error } = await supabase
    .rpc("claim_payout_enc", { p_claim: claim.id })
    .maybeSingle<{ claimant_id: string; payout_enc: string }>();
  if (error || !data) return { error: "Payout details aren't available." };
  let details: PayoutDetails;
  try {
    details = decryptPayout(data.payout_enc, data.claimant_id);
  } catch {
    console.error("payout decrypt failed", { code: "decrypt" });
    return { error: "These payout details can't be read (wrong key, or they were altered). Ask the claimant to resubmit." };
  }
  let qr: string | null = null;
  if (claim.status === "approved" && details.type !== "bank" && details.proxy) {
    qr = await QRCode.toDataURL(
      buildPayNowPayload({
        proxyType: details.type === "paynow_mobile" ? "mobile" : "uen",
        proxy: details.proxy,
        amountCents: claim.amount_cents,
        payeeName: details.name,
        reference: ref,
      }),
      { margin: 1, width: 320, color: { dark: "#34363e", light: "#ffffff" } },
    );
  }
  return { details, qr };
}

// Warn-only (0010): Finance sees when a claim awaiting final approval or disbursement is more than its
// budget has available. An approved claim is already counted in available, so then it's short only
// if available is below zero. Nothing is blocked; if the balance can't be read, nothing is shown.
async function fundingShortfall(
  supabase: Awaited<ReturnType<typeof createClient>>,
  claim: Claim,
): Promise<{ cents: number; reserve: boolean } | null> {
  const { data, error } = await supabase.from("budget_totals").select("available_cents, is_reserve")
    .eq("budget_id", claim.budget_id).maybeSingle<{ available_cents: number; is_reserve: boolean }>();
  if (error || !data) {
    if (error) console.error("budget balance read failed", { code: error.code });
    return null;
  }
  const available = Number(data.available_cents);
  const cents = claim.status === "approved" ? -available : Number(claim.amount_cents) - available;
  return cents > 0 ? { cents, reserve: data.is_reserve } : null;
}
