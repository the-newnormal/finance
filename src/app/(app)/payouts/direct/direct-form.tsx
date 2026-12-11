"use client";

import { Paperclip, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Field, Input, Select, Textarea } from "@/components/ui/input";
import { ACCEPT_ATTR, ACCEPTED, uploadable } from "@/lib/receipt-upload";
import { createClient } from "@/lib/supabase/client";
import { recordDirectPayment } from "./actions";

type Option = { id: string; name: string };

/** Finance records a bill it has already paid. Receipts are optional: they can be attached later. */
export function DirectForm({ uid, today, budgets, provisions, categories, accounts }: {
  uid: string;
  today: string;
  budgets: Option[];
  provisions: { budget_id: string; category_id: string }[];
  categories: Option[];
  accounts: { id: string; label: string }[];
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // One id per payment, so a retried submit can't record it twice (record_direct_payment).
  const [submissionId] = useState(() => crypto.randomUUID());
  const [budget, setBudget] = useState("");
  const [category, setCategory] = useState("");
  const [byCard, setByCard] = useState(true);
  const [account, setAccount] = useState(accounts.length === 1 ? accounts[0].id : "");
  const [files, setFiles] = useState<File[]>([]);
  // While chosen files are being converted (HEIC to JPEG), the picker and Record payment wait, so a
  // second pick can't overrun the 5-file limit and the payment can't be saved without them.
  const [attaching, setAttaching] = useState(false);

  const provided = new Set(provisions.filter((p) => p.budget_id === budget).map((p) => p.category_id));
  const budgetCategories = categories.filter((c) => provided.has(c.id));

  async function addFiles(list: FileList | null) {
    setError(null);
    const chosen = Array.from(list ?? []);
    if (!chosen.length || attaching || pending) return;
    if (files.length + chosen.length > 5) return setError("Attach at most 5 files.");
    setAttaching(true);
    try {
      const ready: File[] = [];
      for (const f of chosen) {
        // HEIC photos become JPEGs first (src/lib/receipt-upload.ts).
        let file: File;
        try { file = await uploadable(f); }
        catch { return setError(`${f.name} couldn't be converted to a JPEG. Attach a screenshot of it instead.`); }
        if (!ACCEPTED.includes(file.type) || file.size > 10 * 1024 * 1024) {
          return setError(`${f.name} isn't a JPEG, PNG, GIF, WebP, HEIC or PDF under 10 MB.`);
        }
        ready.push(file);
      }
      // Checked again against the files as they are now (the picker is disabled meanwhile, so this
      // is a backstop).
      setFiles((current) => (current.length + ready.length > 5 ? current : [...current, ...ready]));
    } finally {
      setAttaching(false);
    }
  }

  // Uploads the files to Finance's own folder, then records the payment with them.
  async function upload(): Promise<string[] | null> {
    if (!files.length) return [];
    const storage = createClient().storage.from("receipts");
    // A new folder each attempt, so a retry never picks up a file from an earlier one.
    const folder = `${uid}/${crypto.randomUUID()}`;
    const paths: string[] = [];
    for (const [i, f] of files.entries()) {
      const safe = f.name.replace(/[^\w.-]+/g, "_").replace(/\.{2,}/g, ".").slice(-80);
      const path = `${folder}/${i + 1}-${safe}`; // a prefix, which the claim page hides
      const { error } = await storage.upload(path, f, { contentType: f.type, upsert: false });
      if (error) return null;
      paths.push(path);
    }
    return paths;
  }

  return (
    <Card>
      <CardContent className="pt-6">
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            start(async () => {
              setError(null);
              const paths = await upload().catch(() => null);
              if (!paths) return setError("A file couldn't be uploaded. Check your connection and try again.");
              const res = await recordDirectPayment({
                budget, category, byCard, account, paths, submissionId,
                vendor: String(form.get("vendor") ?? ""),
                description: String(form.get("description") ?? ""),
                amount: String(form.get("amount") ?? ""),
                paidOn: String(form.get("paidOn") ?? ""),
                reference: String(form.get("reference") ?? ""),
              });
              if (!res.ok) return setError(res.error);
              router.push(`/claims/${res.id}`);
            });
          }}
        >
          {error && <Alert className="sm:col-span-2">{error}</Alert>}
          <Field label="Budget">
            <Select value={budget} onChange={(e) => { setBudget(e.target.value); setCategory(""); }} required>
              <option value="" disabled>Choose a budget…</option>
              {budgets.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </Select>
          </Field>
          <Field label="Category">
            <Select value={category} onChange={(e) => setCategory(e.target.value)} required disabled={!budget}>
              <option value="" disabled>{budget ? "Choose a category…" : "Choose a budget first"}</option>
              {budgetCategories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
          </Field>
          <Field label="Paid to" hint="The shop, service or vendor, e.g. Canva.">
            <Input name="vendor" maxLength={120} required />
          </Field>
          <Field label="Amount (SGD)">
            <Input name="amount" inputMode="decimal" placeholder="0.00" required />
          </Field>
          <Field label="What it was for" className="sm:col-span-2">
            <Textarea name="description" maxLength={500} minLength={3} required placeholder="e.g. Canva Pro subscription, December 2026" />
          </Field>
          <Field label="Paid by">
            <Select value={byCard ? "card" : "transfer"} onChange={(e) => setByCard(e.target.value === "card")}>
              <option value="card">Normal&apos;s debit card</option>
              <option value="transfer">Bank transfer</option>
            </Select>
          </Field>
          <Field label="Date paid">
            <Input name="paidOn" type="date" max={today} defaultValue={today} required />
          </Field>
          <Field label={byCard ? "Card's bank account" : "Paid from"} hint="Its expected balance on the Bank page goes down by this amount.">
            <Select value={account} onChange={(e) => setAccount(e.target.value)} required>
              <option value="" disabled>Choose an account…</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
            </Select>
          </Field>
          <Field label="Bank transaction reference" hint="As it appears on the bank statement.">
            <Input name="reference" minLength={3} maxLength={100} required />
          </Field>
          {!accounts.length && <Alert tone="info" className="sm:col-span-2">Add the bank accounts on the Bank page first.</Alert>}

          <div className="grid gap-2 sm:col-span-2">
            <span className="text-sm font-medium text-ink">Receipts or invoices (optional)</span>
            {files.map((f, i) => (
              <div key={`${f.name}-${i}`} className="flex items-center justify-between gap-2 rounded-xl border border-line px-3 py-2 text-sm">
                <span className="truncate">{f.name}</span>
                <button type="button" aria-label={`Remove ${f.name}`} disabled={pending || attaching} className="text-ink-soft hover:text-ink disabled:opacity-50"
                  onClick={() => setFiles((current) => current.filter((_, n) => n !== i))}>
                  <X className="size-4" />
                </button>
              </div>
            ))}
            {files.length < 5 && (
              <label aria-disabled={attaching || pending} className="flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-ink/25 bg-canvas/60 px-4 py-4 text-sm hover:bg-canvas aria-disabled:pointer-events-none aria-disabled:opacity-50">
                <Paperclip className="size-4 text-brand-deep" />
                <span className="font-medium">{attaching ? "Preparing files…" : "Add receipts"}</span>
                <input type="file" multiple accept={ACCEPT_ATTR} className="sr-only" disabled={attaching || pending}
                  onChange={(e) => { void addFiles(e.target.files); e.target.value = ""; }} />
              </label>
            )}
            <span className="text-xs text-ink-soft">No receipt yet? Save it without one: it will be listed under Missing attachments until you add it.</span>
          </div>

          <div className="sm:col-span-2">
            <Button type="submit" disabled={pending || attaching || !accounts.length}>
              {pending ? "Saving…" : attaching ? "Preparing files…" : "Record payment"}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
