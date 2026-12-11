"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { parseAmountToCents } from "@/lib/money";
import { requireFinance } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";

export type DirectResult = { ok: true; id: string } | { ok: false; error: string };

const input = z.object({
  budget: z.uuid("Choose a budget."),
  category: z.uuid("Choose a category."),
  vendor: z.string().trim().min(1, "Enter who was paid.").max(120, "Keep who was paid under 120 characters."),
  description: z.string().trim().min(3, "Add a description (at least 3 characters).").max(500, "Keep the description under 500 characters."),
  amount: z.string(),
  paidOn: z.iso.date("Enter the date it was paid."),
  byCard: z.boolean(),
  account: z.uuid("Choose the bank account it was paid from."),
  reference: z.string().trim().min(3, "Enter the bank transaction reference.").max(100, "Keep the reference under 100 characters."),
  paths: z.array(z.string().max(300)).max(5, "Attach at most 5 files."),
  submissionId: z.uuid(),
});

// Records a bill Finance has already paid (record_direct_payment, 0014): a paid claim against the
// budget and category, and its payout off the account, in one database transaction. The database
// checks who may, the budget, category, account, date and files, and says why not.
export async function recordDirectPayment(raw: z.input<typeof input>): Promise<DirectResult> {
  await requireFinance();
  const parsed = input.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };
  const v = parsed.data;
  const cents = parseAmountToCents(v.amount);
  if (cents === null) return { ok: false, error: "Enter a valid amount, like 12.30." };

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("record_direct_payment", {
    p_budget: v.budget, p_category: v.category, p_vendor: v.vendor, p_description: v.description,
    p_amount_cents: cents, p_paid_on: v.paidOn, p_by_card: v.byCard, p_account: v.account,
    p_reference: v.reference, p_paths: v.paths, p_submission_id: v.submissionId,
  });
  if (error) {
    if (["P0001", "P0002", "42501"].includes(error.code ?? "")) return { ok: false, error: error.message };
    console.error("direct payment failed", { code: error.code });
    return { ok: false, error: "The payment couldn't be saved. Try again." };
  }

  revalidatePath("/payouts");
  revalidatePath("/payouts/missing");
  revalidatePath("/budgets");
  revalidatePath("/bank");
  return { ok: true, id: data as string };
}
