import { beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/supabase/server";
import { recordDirectPayment } from "./actions";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/session", () => ({ requireFinance: vi.fn(async () => ({ id: "me", role: "finance" })) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));

const rpc = vi.fn();
const ok = {
  budget: "0e400000-0000-4000-8000-000000000001",
  category: "0e300000-0000-4000-8000-000000000001",
  vendor: " Canva ",
  description: "Canva Pro, December",
  amount: "$1,234.50",
  paidOn: "2026-12-01",
  byCard: true,
  account: "0e500000-0000-4000-8000-000000000001",
  reference: "CARD-0001",
  paths: [],
  submissionId: "0e600000-0000-4000-8000-000000000001",
};

beforeEach(() => {
  rpc.mockReset();
  vi.mocked(createClient).mockResolvedValue({ rpc } as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("recordDirectPayment", () => {
  it("records it in one database call, in cents", async () => {
    rpc.mockResolvedValue({ data: "new-claim", error: null });
    expect(await recordDirectPayment(ok)).toEqual({ ok: true, id: "new-claim" });
    expect(rpc).toHaveBeenCalledWith("record_direct_payment", expect.objectContaining({
      p_vendor: "Canva", p_amount_cents: 123450, p_paid_on: "2026-12-01", p_by_card: true, p_paths: [],
      p_submission_id: ok.submissionId,
    }));
  });

  it("refuses a bad amount without calling the database", async () => {
    expect(await recordDirectPayment({ ...ok, amount: "1,2" })).toEqual({ ok: false, error: "Enter a valid amount, like 12.30." });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("refuses more than 5 files", async () => {
    expect(await recordDirectPayment({ ...ok, paths: ["a", "b", "c", "d", "e", "f"] })).toEqual({ ok: false, error: "Attach at most 5 files." });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("shows the database's own refusal", async () => {
    rpc.mockResolvedValue({ data: null, error: { code: "P0001", message: "That bank account is closed." } });
    expect(await recordDirectPayment(ok)).toEqual({ ok: false, error: "That bank account is closed." });
  });

  it("hides unexpected errors and logs only the code", async () => {
    rpc.mockResolvedValue({ data: null, error: { code: "XX000", message: "secret detail" } });
    expect(await recordDirectPayment(ok)).toEqual({ ok: false, error: "The payment couldn't be saved. Try again." });
    expect(console.error).toHaveBeenCalledWith("direct payment failed", { code: "XX000" });
  });
});
