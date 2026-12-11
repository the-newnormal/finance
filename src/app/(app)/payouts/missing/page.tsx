import { ClaimsTable } from "@/components/claims-table";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { fetchAll, ROW_COLUMNS, withNames } from "@/lib/claims";
import { formatSGD } from "@/lib/money";
import { requireFinance } from "@/lib/session";
import { createClient } from "@/lib/supabase/server";
import { BackLink } from "@/components/layout";

export const metadata = { title: "Missing attachments" };

// Every claim with no file attached, for bookkeeping: imported claims (0005) and direct payments
// (0014), card or transfer, are the only claims that can be saved without one. Oldest first.
export default async function MissingAttachmentsPage() {
  await requireFinance();
  const supabase = await createClient();
  const claims = await fetchAll((from, to) =>
    supabase.from("claims").select(ROW_COLUMNS).eq("attachment_paths", "{}").order("created_at").order("id").range(from, to),
  ).then(withNames);
  const total = formatSGD(claims.reduce((s, c) => s + c.amount_cents, 0));

  return (
    <>
      <BackLink href="/payouts">Disbursements</BackLink>
      <PageHeader
        title="Missing attachments"
        description="Paid claims and direct payments that have no receipt or invoice yet. Open one and add its files: it leaves this list once it has one."
      />
      <Card>
        <CardHeader>
          <CardTitle>{claims.length} without files · {total}</CardTitle>
          <CardDescription>Imported claims and direct payments, by card or bank transfer.</CardDescription>
        </CardHeader>
        <CardContent>
          <ClaimsTable claims={claims} showClaimant empty="Every claim has its files. Nothing to chase." />
        </CardContent>
      </Card>
    </>
  );
}
