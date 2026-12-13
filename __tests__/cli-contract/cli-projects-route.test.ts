/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles for mongoose models */
// /api/cli/projects: the locales the CLI accepts, and a duplicate name that the
// CLI can recognise without matching message text.
import { describe, it, expect, vi, beforeEach } from "vitest";
import mongoose from "mongoose";

const USER = { _id: new mongoose.Types.ObjectId(), tier: "pro" };
const state = vi.hoisted(() => ({ fail: null as Error | null }));
vi.mock("@upstash/ratelimit", () => ({ Ratelimit: class { static slidingWindow() { return {}; } } }));
vi.mock("@upstash/redis", () => ({ Redis: class {} }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/cli-auth", () => ({ requireCliUser: vi.fn(async () => USER), isAuthError: () => false }));
vi.mock("@/lib/db", () => ({
  trusted: <T,>(o: T) => o,
  connectDB: vi.fn(async () => {}),
  generateApiKey: () => ({ fullKey: "trn_live_x", hash: "h", prefix: "trn_live_x" }),
  Project: {
    countDocuments: vi.fn(async () => 0),
    create: vi.fn(async (doc: any) => {
      if (state.fail) throw state.fail;
      return { _id: new mongoose.Types.ObjectId(), publicKey: "trn_pub_x", ...doc };
    }),
  },
}));
import { POST } from "@/app/api/cli/projects/route";

const req = (body: Record<string, unknown>) =>
  new Request("http://localhost/api/cli/projects", {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: "Bearer trn_cli_x" },
    body: JSON.stringify({ name: "web", sourceLocale: "en", targetLocales: ["es"], outputFormat: "next-intl", ...body }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  state.fail = null;
});

describe("/api/cli/projects", () => {
  it("accepts zh-Hans / es-419 / pt-BR, canonicalized", async () => {
    const res = await POST(req({ targetLocales: ["zh-hans", "es-419", "pt-BR"] }));
    expect(res.status).toBe(201);
    expect((await res.json()).project.targetLocales).toEqual(["zh-Hans", "es-419", "pt-BR"]);
  });
  it("rejects garbage", async () => {
    expect((await POST(req({ targetLocales: ["not a locale"] }))).status).toBe(400);
  });
  it("a duplicate name is 409 with code project_name_taken", async () => {
    state.fail = new Error("E11000 duplicate key error collection: projects");
    const res = await POST(req({}));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("project_name_taken");
  });
});
