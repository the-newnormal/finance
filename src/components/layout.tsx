import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";

// The app's page layout, in one place, so every page spaces itself the same way:
// - a page is a PageHeader, then its sections in a Stack (24px apart);
// - a page with a side panel puts a Split under the header: the main column, then a 360px side
//   column (forms, summaries), each column itself a Stack;
// - nothing between sections uses margins: the Stack's gap is the only space between them.
// Inside a card, CardHeader/CardContent pad; content is a grid with gap-4 (forms) or gap-2 (lists).

/** Sections of a page (or a column), 24px apart. min-w-0 keeps wide tables inside their column. */
export function Stack({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("grid content-start gap-6 [&>*]:min-w-0", className)} {...props} />;
}

/** A main column and a 360px side column on wide screens; one column below that. */
export function Split({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("grid items-start gap-6 [&>*]:min-w-0 lg:grid-cols-[minmax(0,1fr)_360px]", className)} {...props} />;
}

/** Back to the page this one belongs to, above its PageHeader. */
export function BackLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-soft hover:text-ink">
      <ArrowLeft className="size-4" /> {children}
    </Link>
  );
}

/** The small uppercase label over a figure or a group (e.g. "Expected balance"). */
export function Eyebrow({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("text-xs uppercase tracking-wide text-ink-soft", className)} {...props} />;
}

/** A headline figure: an Eyebrow label, the amount, and an optional line under it. */
export function Figure({ label, value, sub, size = "lg", className, valueClassName }: {
  label: React.ReactNode;
  value: React.ReactNode;
  sub?: React.ReactNode;
  /** lg: a page's main figure; md: one of several in a row of tiles. */
  size?: "lg" | "md";
  className?: string;
  valueClassName?: string;
}) {
  return (
    <div className={className}>
      <Eyebrow>{label}</Eyebrow>
      <div className={cn("mt-1 font-serif font-semibold tabular-nums", size === "lg" ? "text-3xl" : "text-2xl", valueClassName)}>{value}</div>
      {sub && <div className="mt-0.5 text-xs text-ink-soft">{sub}</div>}
    </div>
  );
}

/** What a list or table shows when it has nothing in it. */
export function EmptyState({ children, className }: { children: React.ReactNode; className?: string }) {
  return <p className={cn("px-1 py-8 text-center text-sm text-ink-soft", className)}>{children}</p>;
}
