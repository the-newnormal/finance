import { beforeEach, describe, expect, it, vi } from "vitest";
import { emailClaimant as sendEmail, emailReviewers } from "@/lib/notify";
import { createClient } from "@/lib/supabase/server";
import { decideClaim, markPaid, setPaidByCard } from "./actions";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/session", () => ({ requireMember: vi.fn(async () => ({ id: "me" })) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/notify", () => ({ emailClaimant: vi.fn(), emailReviewers: vi.fn() }));
// after() schedules work for once the response is sent; here, run it straight away, and let a test
// wait for it with settled().
const scheduled = vi.hoisted(() => [] as unknown[]);
vi.mock("next/server", () => ({ after: (fn: () => unknown) => void scheduled.push(fn()) }));
const settled = () => Promise.all(scheduled.splice(0));

const ID = "40000000-0000-4000-8000-000000000001";
const ACCOUNT = "50000000-0000-4000-8000-000000000001";
const outcome = { claimant_id: "00000000-0000-4000-8000-000000000b01", claimant_name: "Vol One", amount_cents: 2500, budget_name: "Iftar" };
const rpc = vi.fn();
// The claim's kind, description and vendor, read to word the email.
const claimRow = vi.fn();
const readSignal = vi.fn();
const from = vi.fn(() => ({
  select: () => ({ eq: () => ({ abortSignal: (s: AbortSignal) => (readSignal(s), { maybeSingle: claimRow }) }) }),
}));
const invoice = { data: { kind: "invoice", description: "Venue rental", vendor_name: "The Hall Pte Ltd" }, error: null };
const sent = () => vi.mocked(sendEmail).mock.calls[0][1];

function returns(result: { data?: unknown; error?: unknown }) {
  rpc.mockReturnValue({ single: () => Promise.resolve({ data: null, error: null, ...result }) });
}

beforeEach(() => {
  rpc.mockReset();
  vi.mocked(sendEmail).mockReset();
  vi.mocked(emailReviewers).mockReset();
  claimRow.mockReset();
  readSignal.mockReset();
  claimRow.mockResolvedValue({ data: { kind: "reimbursement", description: "Taxi to the venue", vendor_name: null }, error: null });
  vi.mocked(createClient).mockResolvedValue({ rpc, from } as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("decideClaim", () => {
  it("passes the decision to the database", async () => {
    returns({ data: { ...outcome, status: "pending_finance" } });
    expect(await decideClaim(ID, true)).toEqual({ ok: true });
    expect(rpc).toHaveBeenCalledWith("decide_claim", { p_claim: ID, p_approve: true, p_reason: null });
  });

  it("tells Finance, not the claimant, when a review sends it on to Finance", async () => {
    returns({ data: { ...outcome, status: "pending_finance" } });
    await decideClaim(ID, true);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(emailReviewers).toHaveBeenCalledExactlyOnceWith(ID, "pending_finance", "me");
  });

  it("tells no reviewer once Finance has decided", async () => {
    returns({ data: { ...outcome, status: "approved" } });
    await decideClaim(ID, true);
    returns({ data: { ...outcome, status: "rejected" } });
    await decideClaim(ID, false, "Blurry receipt");
    expect(emailReviewers).not.toHaveBeenCalled();
  });

  it("emails the claimant on final approval", async () => {
    returns({ data: { ...outcome, status: "approved" } });
    await decideClaim(ID, true);
    expect(sendEmail).toHaveBeenCalledWith("00000000-0000-4000-8000-000000000b01", expect.objectContaining({ subject: "Your claim for $25.00 has been approved" }));
    expect(sent().details).toEqual([["For", "Taxi to the venue"], ["Amount", "$25.00"], ["Budget", "Iftar"]]);
  });

  it("tells the submitter of a vendor invoice that Finance pays the vendor", async () => {
    returns({ data: { ...outcome, status: "approved" } });
    claimRow.mockResolvedValue(invoice);
    await decideClaim(ID, true);
    expect(sent().subject).toBe("Your invoice for $25.00 has been approved");
    expect(sent().paragraphs.join(" ")).toContain("Finance has approved the invoice you submitted and will settle it with The Hall Pte Ltd directly");
    expect(sent().paragraphs.join(" ")).not.toContain("You'll be reimbursed");
    expect(sent().details).toContainEqual(["Vendor", "The Hall Pte Ltd"]);
  });

  it("skips the email, not the decision, if the claim can't be read to word it", async () => {
    returns({ data: { ...outcome, status: "approved" } });
    claimRow.mockResolvedValue({ data: null, error: { code: "XX000" } });
    expect(await decideClaim(ID, true)).toEqual({ ok: true });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("emails the reason on rejection", async () => {
    returns({ data: { ...outcome, status: "rejected" } });
    await decideClaim(ID, false, " Blurry receipt ");
    await settled();
    expect(sent()).toMatchObject({ subject: "Your claim for $25.00 needs attention", callout: { label: "Reason", text: "Blurry receipt" } });
  });

  it("still emails a rejection's reason if the claim can't be read to word it", async () => {
    returns({ data: { ...outcome, status: "rejected" } });
    claimRow.mockResolvedValue({ data: null, error: { code: "XX000" } });
    await decideClaim(ID, false, "Blurry receipt");
    await settled();
    expect(sent()).toMatchObject({ callout: { text: "Blurry receipt" }, details: [["Amount", "$25.00"], ["Budget", "Iftar"]] });
  });

  it("gives up on that read after 5 seconds, so the email still goes out", async () => {
    vi.useFakeTimers();
    // AbortSignal.timeout runs on a timer fake timers can't reach; this one aborts on setTimeout,
    // which they can.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const ac = new AbortController();
      setTimeout(() => ac.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
      return ac.signal;
    });
    // A read that only ends when its signal aborts it, reported as supabase-js does: an error with no code.
    claimRow.mockImplementation(() => new Promise((resolve) => {
      const signal = readSignal.mock.calls.at(-1)![0] as AbortSignal;
      signal.addEventListener("abort", () => resolve({ data: null, error: { code: "", message: `${signal.reason.name}: ${signal.reason.message}` } }));
    }));
    returns({ data: { ...outcome, status: "rejected" } });
    try {
      // The read now happens before the answer, so the reviewer waits for it, but at most 5 seconds.
      const decided = decideClaim(ID, false, "Blurry receipt");
      await vi.advanceTimersByTimeAsync(4_999);
      expect(sendEmail).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await decided).toEqual({ ok: true });
      await settled();
      expect(timeout).toHaveBeenCalledWith(5_000);
      expect(sent()).toMatchObject({ callout: { text: "Blurry receipt" }, details: [["Amount", "$25.00"], ["Budget", "Iftar"]] });
      expect(console.error).toHaveBeenCalledWith("notify claim read failed", { code: "fetch_failed" });
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it("calls a rejected invoice an invoice", async () => {
    returns({ data: { ...outcome, status: "rejected" } });
    claimRow.mockResolvedValue(invoice);
    await decideClaim(ID, false, "Wrong vendor");
    await settled();
    expect(sent()).toMatchObject({ subject: "Your invoice for $25.00 needs attention", heading: "Your invoice wasn't approved" });
  });

  it("shows the database's refusal", async () => {
    returns({ error: { code: "42501", message: "You can't decide this claim." } });
    expect(await decideClaim(ID, true)).toEqual({ ok: false, error: "You can't decide this claim." });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("hides unexpected errors", async () => {
    returns({ error: { code: "XX000", message: "internal" } });
    expect(await decideClaim(ID, true)).toEqual({ ok: false, error: "Something went wrong. Try again." });
  });

  it("refuses a reason over 500 characters (the database keeps 500)", async () => {
    expect(await decideClaim(ID, false, "x".repeat(501))).toEqual({ ok: false, error: "Keep the reason under 500 characters." });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("refuses a malformed id without calling the database", async () => {
    expect(await decideClaim("nope", true)).toEqual({ ok: false, error: "Claim not found." });
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe("markPaid", () => {
  it("records the payment and tells the claimant", async () => {
    returns({ data: { ...outcome, status: "paid" } });
    expect(await markPaid(ID, "TXN-1", ACCOUNT)).toEqual({ ok: true });
    expect(rpc).toHaveBeenCalledWith("mark_paid", { p_claim: ID, p_reference: "TXN-1", p_account: ACCOUNT, p_by_card: false });
    expect(sendEmail).toHaveBeenCalledWith("00000000-0000-4000-8000-000000000b01", expect.objectContaining({ subject: "You've been reimbursed $25.00" }));
  });

  it("tells the submitter of a vendor invoice that the vendor was paid", async () => {
    returns({ data: { ...outcome, status: "paid" } });
    claimRow.mockResolvedValue(invoice);
    await markPaid(ID, "TXN-1", ACCOUNT);
    expect(sent().subject).toBe("Your invoice for $25.00 has been settled");
    expect(sent().paragraphs.join(" ")).toContain("We've paid The Hall Pte Ltd $25.00, settling");
  });

  it("records a debit card payment and tells the claimant no money is coming to them", async () => {
    returns({ data: { ...outcome, status: "paid" } });
    await markPaid(ID, "CARD-1", ACCOUNT, true);
    expect(rpc).toHaveBeenCalledWith("mark_paid", { p_claim: ID, p_reference: "CARD-1", p_account: ACCOUNT, p_by_card: true });
    expect(sent().subject).toBe("Your claim for $25.00 has been paid by card");
    expect(sent().paragraphs.join(" ")).toContain("no reimbursement will be sent to you");
  });

  it("tells the submitter of a vendor invoice paid by card that the vendor was paid", async () => {
    returns({ data: { ...outcome, status: "paid" } });
    claimRow.mockResolvedValue(invoice);
    await markPaid(ID, "CARD-1", ACCOUNT, true);
    expect(sent().subject).toBe("Your invoice for $25.00 has been paid by card");
    expect(sent().paragraphs.join(" ")).toContain("We've paid The Hall Pte Ltd $25.00 with Normal's debit card");
  });

  it("needs the account it was paid from", async () => {
    expect(await markPaid(ID, "TXN-1", "")).toEqual({ ok: false, error: "Choose the account it was disbursed from." });
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe("setPaidByCard", () => {
  it("corrects a paid claim to paid by card, without emailing anyone", async () => {
    rpc.mockResolvedValue({ data: null, error: null });
    expect(await setPaidByCard(ID, true, "The statement shows the card")).toEqual({ ok: true });
    expect(rpc).toHaveBeenCalledWith("set_paid_by_card", { p_claim: ID, p_by_card: true, p_reason: "The statement shows the card" });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("shows the database's own refusal", async () => {
    rpc.mockResolvedValue({ data: null, error: { code: "P0001", message: "Nothing has changed." } });
    expect(await setPaidByCard(ID, false, "Undo")).toEqual({ ok: false, error: "Nothing has changed." });
  });

  it("refuses a reason over 300 characters without calling the database", async () => {
    expect(await setPaidByCard(ID, true, "x".repeat(301))).toEqual({ ok: false, error: "Keep the reason under 300 characters." });
    expect(rpc).not.toHaveBeenCalled();
  });
});
