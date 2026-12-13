// The dashboard route: an analytics failure is a server error, not "Unauthorized".
import { describe, it, expect, vi } from "vitest";
import mongoose from "mongoose";

const PID = new mongoose.Types.ObjectId();
vi.mock("@/lib/auth", () => ({ requireUser: vi.fn(async () => ({ _id: new mongoose.Types.ObjectId(), tier: "pro" })) }));
vi.mock("@/lib/db", () => ({
  trusted: <T,>(o: T) => o,
  connectDB: vi.fn(async () => {}),
  Project: { findOne: vi.fn(async () => ({ _id: PID, analyticsEnabled: true })) },
}));
vi.mock("@/lib/analytics/rollup", () => ({ projectAnalytics: vi.fn(async () => { throw new Error("aggregation failed"); }) }));
import { GET } from "@/app/api/analytics/[projectId]/route";

describe("GET /api/analytics/[projectId]", () => {
  it("returns 500 (not 401) when analytics can't be computed", async () => {
    const res = await GET(new Request("http://x"), { params: Promise.resolve({ projectId: String(PID) }) });
    expect(res.status).toBe(500);
  });
  it("still 401 when the user isn't signed in", async () => {
    const auth = await import("@/lib/auth");
    vi.mocked(auth.requireUser).mockRejectedValueOnce(new Error("Unauthorized"));
    const res = await GET(new Request("http://x"), { params: Promise.resolve({ projectId: String(PID) }) });
    expect(res.status).toBe(401);
  });
});
