import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { singaporeToday } from "@/lib/dates";
import { fetchAll } from "@/lib/fetch-all";
import { formatSGD } from "@/lib/money";
import { requireFinance } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import type { Budget, Category } from "@/lib/types";
import { DirectForm } from "./direct-form";

export const metadata = { title: "Record a direct payment" };

export default async function DirectPaymentPage() {
  const me = await requireFinance();
  const supabase = await createClient();
  // Finance reads every budget (the reserve included), what each provisions, and the bank accounts.
  const [openBudgets, allProvisions, categoryRows, accounts] = await Promise.all([
    fetchAll<Pick<Budget, "id" | "name" | "is_reserve">>((from, to) =>
      supabase.from("budgets").select("id, name, is_reserve").eq("active", true).order("id").range(from, to)),
    fetchAll<{ budget_id: string; category_id: string }>((from, to) =>
      supabase.from("budget_categories").select("budget_id, category_id").order("budget_id").order("category_id").range(from, to)),
    fetchAll<Pick<Category, "id" | "name">>((from, to) =>
      supabase.from("categories").select("id, name").eq("active", true).order("id").range(from, to)),
    fetchAll<{ account_id: string; name: string; last4: string; balance_cents: number }>((from, to) =>
      supabase.from("bank_balances").select("account_id, name, last4, balance_cents").eq("active", true).order("account_id").range(from, to)),
  ]);
  openBudgets.sort((a, b) => Number(a.is_reserve) - Number(b.is_reserve) || a.name.localeCompare(b.name));
  categoryRows.sort((a, b) => a.name.localeCompare(b.name));
  accounts.sort((a, b) => a.name.localeCompare(b.name));
  const open = new Set(openBudgets.map((b) => b.id));

  return (
    <>
      <Link href="/payouts" className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-soft hover:text-ink"><ArrowLeft className="size-4" /> Disbursements</Link>
      <PageHeader
        title="Record a direct payment"
        description="A bill Finance has already paid with Normal's debit card or by bank transfer, such as a subscription. It counts against the budget's category straight away and comes off the bank account it was paid from."
      />
      <DirectForm
        uid={me.id}
        today={singaporeToday()}
        budgets={openBudgets.map((b) => ({ id: b.id, name: b.is_reserve ? "Reserve" : b.name }))}
        provisions={allProvisions.filter((p) => open.has(p.budget_id))}
        categories={categoryRows}
        accounts={accounts.map((a) => ({ id: a.account_id, label: `${a.name} (•••• ${a.last4}) · ${formatSGD(Number(a.balance_cents))} expected` }))}
      />
    </>
  );
}
