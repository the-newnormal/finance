"use client";

import { useRouter } from "next/navigation";
import { Paperclip } from "lucide-react";
import { useState, useTransition } from "react";
import { ACCEPT_ATTR, ACCEPTED, uploadable } from "@/lib/receipt-upload";
import { createClient } from "@/lib/supabase/client";
import { attachClaimFiles, decideClaim, markPaid, setPaidByCard } from "./actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, Input, Select, Textarea } from "@/components/ui/input";

// `suggestedReason`: what the reviewer's own AI receipt check found for the claimant to fix, offered
// to fill the reason with. They read and edit it before rejecting.
export function ReviewActions({ claimId, canApprove, canReject, approveLabel, suggestedReason }: {
  claimId: string; canApprove: boolean; canReject: boolean; approveLabel: string; suggestedReason?: string | null;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  // The findings the reason was filled with, while it is still exactly them. When a re-check brings
  // new findings (or none), an untouched copy follows them; anything the reviewer wrote stays.
  const [filled, setFilled] = useState<string | null>(null);
  const [lastSuggested, setLastSuggested] = useState(suggestedReason);
  if (lastSuggested !== suggestedReason) {
    setLastSuggested(suggestedReason);
    if (filled !== null && reason === filled) {
      setReason(suggestedReason ?? "");
      setFilled(suggestedReason ?? null);
    }
  }
  const fill = (text: string) => { setReason(text); setFilled(text); };

  const run = (fn: () => Promise<{ ok: boolean; error?: string }>) =>
    start(async () => {
      setError(null);
      const res = await fn();
      if (!res.ok) setError(res.error ?? "Something went wrong");
      else router.refresh();
    });

  return (
    <div className="grid gap-3">
      {error && <Alert>{error}</Alert>}
      {rejecting ? (
        <>
          <Field label="Reason (sent to the claimant)"
            hint={suggestedReason ? "If you use the AI check's findings, read them first: the AI can be wrong." : undefined}>
            <Textarea maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Receipt is unreadable; please re-upload." />
          </Field>
          {suggestedReason && reason !== suggestedReason && (
            <Button size="sm" variant="outline" className="justify-self-start" onClick={() => fill(suggestedReason)}>
              Use the AI check&apos;s findings
            </Button>
          )}
          <div className="flex gap-2">
            <Button variant="destructive" disabled={pending} onClick={() => run(() => decideClaim(claimId, false, reason))}>Reject claim</Button>
            <Button variant="ghost" onClick={() => setRejecting(false)}>Cancel</Button>
          </div>
        </>
      ) : (
        <div className="flex flex-wrap gap-2">
          {canApprove && <Button disabled={pending} onClick={() => run(() => decideClaim(claimId, true))}>{pending ? "Saving…" : approveLabel}</Button>}
          {canReject && <Button variant="outline" disabled={pending} onClick={() => setRejecting(true)}>Reject…</Button>}
        </div>
      )}
    </div>
  );
}

export function MarkPaidForm({ claimId, accounts }: {
  claimId: string;
  accounts: { id: string; label: string }[];
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [ref, setRef] = useState("");
  const [account, setAccount] = useState(accounts.length === 1 ? accounts[0].id : "");
  const [byCard, setByCard] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="grid gap-3 border-t border-line pt-4"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          const res = await markPaid(claimId, ref, account, byCard);
          if (!res.ok) setError(res.error);
          else router.refresh();
        });
      }}
    >
      {error && <Alert>{error}</Alert>}
      <Field label="Paid by" hint={byCard ? "Finance paid the shop or vendor with Normal's debit card, so nothing is sent to the claimant." : undefined}>
        <Select value={byCard ? "card" : "transfer"} onChange={(e) => setByCard(e.target.value === "card")}>
          <option value="transfer">Transfer (PayNow or bank)</option>
          <option value="card">Normal&apos;s debit card</option>
        </Select>
      </Field>
      <Field label={byCard ? "Card's bank account" : "Disbursed from"} hint="Its expected balance on the Bank page goes down by this amount.">
        <Select value={account} onChange={(e) => setAccount(e.target.value)} required>
          <option value="" disabled>Choose an account…</option>
          {accounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
        </Select>
      </Field>
      {!accounts.length && <Alert tone="info">Add the bank accounts on the Bank page first.</Alert>}
      <Field label="Bank transaction reference"
        hint={byCard ? "The card transaction's reference on the bank statement. The claimant gets an e-mail." : "Once you've made the transfer, record it here. The claimant gets an e-mail."}>
        <Input value={ref} onChange={(e) => setRef(e.target.value)} required />
      </Field>
      <Button type="submit" disabled={pending || !accounts.length}>{pending ? "Saving…" : "Record disbursement"}</Button>
    </form>
  );
}

/** Finance corrects how a paid claim was paid: by Normal's debit card, or by transfer. */
export function PaidByCorrection({ claimId, byCard }: { claimId: string; byCard: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const to = byCard ? "a transfer" : "Normal's debit card";
  if (!open) {
    return (
      <Button size="sm" variant="outline" className="justify-self-start" onClick={() => setOpen(true)}>
        {byCard ? "Change to paid by transfer…" : "Change to paid by debit card…"}
      </Button>
    );
  }
  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          setError(null);
          const res = await setPaidByCard(claimId, !byCard, reason);
          if (!res.ok) return setError(res.error);
          setOpen(false);
          setReason("");
          router.refresh();
        });
      }}
    >
      {error && <Alert>{error}</Alert>}
      <Field label="Reason" hint={`Records that ${to} paid it. The claim's history keeps the reason; the claimant isn't emailed.`}>
        <Input value={reason} onChange={(e) => setReason(e.target.value)} minLength={3} maxLength={300} required
          placeholder="e.g. The bank statement shows the card paid it" />
      </Field>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={pending}>{pending ? "Saving…" : "Save correction"}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </form>
  );
}

/** Finance adds receipts to an imported claim or a direct payment: uploaded to their own folder, then attached. */
export function AttachFiles({ claimId, uid, room }: { claimId: string; uid: string; room: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add(list: FileList | null) {
    const chosen = Array.from(list ?? []);
    if (!chosen.length) return;
    setError(null);
    if (chosen.length > room) return setError(`You can add ${room} more file${room === 1 ? "" : "s"}.`);
    setBusy(true);
    // HEIC photos become JPEGs first (src/lib/receipt-upload.ts).
    const files: File[] = [];
    for (const f of chosen) {
      try { files.push(await uploadable(f)); }
      catch { setBusy(false); return setError(`${f.name} couldn't be converted to a JPEG. Attach a screenshot of it instead.`); }
    }
    const bad = files.find((f) => !ACCEPTED.includes(f.type) || f.size > 10 * 1024 * 1024);
    if (bad) { setBusy(false); return setError(`${bad.name} isn't a JPEG, PNG, GIF, WebP, HEIC or PDF under 10 MB.`); }
    try {
      const storage = createClient().storage.from("receipts");
      const folder = `${uid}/${crypto.randomUUID()}`;
      const paths: string[] = [];
      for (const [i, f] of files.entries()) {
        const safe = f.name.replace(/[^\w.-]+/g, "_").replace(/\.{2,}/g, ".").slice(-80);
        const path = `${folder}/${i + 1}-${safe}`; // a prefix, which the claim page hides
        const { error } = await storage.upload(path, f, { contentType: f.type, upsert: false });
        if (error) throw error;
        paths.push(path);
      }
      const res = await attachClaimFiles(claimId, paths);
      if (!res.ok) setError(res.error);
      else router.refresh();
    } catch {
      setError("A file couldn't be uploaded. Check your connection and try again.");
    }
    setBusy(false);
  }

  return (
    <div className="grid gap-2 sm:col-span-2">
      {error && <Alert>{error}</Alert>}
      <label aria-disabled={busy} className="flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-ink/25 bg-canvas/60 px-4 py-4 text-sm hover:bg-canvas aria-disabled:pointer-events-none aria-disabled:opacity-50">
        <Paperclip className="size-4 text-brand-deep" />
        <span className="font-medium">{busy ? "Uploading…" : "Add receipts"}</span>
        <input type="file" multiple accept={ACCEPT_ATTR} className="sr-only" disabled={busy}
          onChange={(e) => { void add(e.target.files); e.target.value = ""; }} />
      </label>
    </div>
  );
}
