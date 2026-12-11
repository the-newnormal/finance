import { PageHeader } from "@/components/page-header";
import { requireFinance } from "@/lib/session";
import { ImportForm } from "./import-form";
import { BackLink } from "@/components/layout";

export const metadata = { title: "Import past claims" };

export default async function ImportPage() {
  await requireFinance();
  return (
    <>
      <BackLink href="/payouts">Disbursements</BackLink>
      <PageHeader
        title="Import past claims"
        description="Bring in claims reimbursed before this app. Each row becomes a reimbursed claim for its member, counts against its budget's guideline, and comes off the bank account it was disbursed from."
      />
      <ImportForm />
    </>
  );
}
