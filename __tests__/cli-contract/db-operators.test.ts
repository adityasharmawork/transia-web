/* eslint-disable @typescript-eslint/no-explicit-any -- seeded test documents */
// The app's REAL connection module (lib/db/mongoose.ts) against a real MongoDB.
// It sets mongoose's global sanitizeFilter, which turns a code-built { $gt: … }
// into a literal { $eq: { $gt: … } }: every such query threw CastError — CLI
// token checks, the managed translate path, cache lookups, widget analytics
// intake, discounts. Mocked-DB tests can't see that; these go through it.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { MongoMemoryServer } from "mongodb-memory-server";

vi.mock("@/lib/rate-limit", () => ({ translateLimiter: {}, checkRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/ai/key-pool", () => ({ hasKeys: (p: string) => p === "gemini", getAvailableKey: () => "k", markRateLimited: vi.fn() }));

let mongod: MongoMemoryServer;
let db: typeof import("@/lib/db");
let mongoose: typeof import("mongoose").default;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  db = await import("@/lib/db");
  mongoose = (await import("mongoose")).default;
  await db.connectDB();
}, 180_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

const TOKEN = "trn_cli_" + "a".repeat(32);
const KEY = "trn_live_" + "b".repeat(32);

async function seedAccount(tier = "pro") {
  await db.CliToken.deleteMany({});
  await db.Project.deleteMany({});
  const user = await db.User.create({ clerkId: `c_${Math.random()}`, email: `${Math.random()}@example.test`, name: "Test", tier } as any);
  await db.CliToken.create({ userId: user._id, tokenHash: db.hashToken(TOKEN), expiresAt: new Date(Date.now() + 3600_000), name: "t" } as any);
  const project = await db.Project.create({ userId: user._id, name: "web", apiKeyHash: db.hashApiKey(KEY), apiKeyPrefix: "trn_live_bbbb" } as any);
  return { user, project };
}

describe("code-built operator filters work under the global sanitizeFilter", () => {
  it("lib/cli-auth finds an unexpired CLI token ({ expiresAt: { $gt } })", async () => {
    const { user } = await seedAccount();
    const { requireCliUser, isAuthError } = await import("@/lib/cli-auth");
    const res = await requireCliUser(new Request("http://x", { headers: { Authorization: `Bearer ${TOKEN}` } }));
    expect(isAuthError(res)).toBe(false);
    expect(String((res as any)._id)).toBe(String(user._id));
  });

  it("managed /api/translate end to end: auth, quota, provider, cache ($in) — the second call is served from cache", async () => {
    await seedAccount("pro");
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ k1: "Hola" }) }] } }], usageMetadata: { totalTokenCount: 7 } })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { POST } = await import("@/app/api/translate/route");
    const call = () =>
      POST(
        new Request("http://x/api/translate", {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ apiKey: KEY, sourceLocale: "en", targetLocale: "es", strings: [{ key: "k1", original: "Hello" }] }),
        }),
      );
    const first = await call();
    expect(first.status).toBe(200);
    expect((await first.json()).translations).toEqual({ k1: "Hola" });
    await new Promise((r) => setTimeout(r, 50)); // cache insert is fire-and-forget
    const second = await call();
    expect((await second.json()).translations).toEqual({ k1: "Hola" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("the discount engine finds an active sale ($and / $or / $lte / $gte)", async () => {
    const { user } = await seedAccount();
    await db.SaleCampaign.create({ name: "Winter", percentOff: 20, active: true, allowedTiers: ["pro"], startsAt: new Date(Date.now() - 86400_000) } as any);
    const { resolveBestDiscount } = await import("@/lib/billing/discount-engine");
    const r = await resolveBestDiscount({ user, tier: "pro" } as any);
    expect(r.candidates.some((c) => c.source === "campaign")).toBe(true);
  });

  it("an attacker-shaped value is still neutralised (it never matches everything)", async () => {
    const res = await db.Project.findOne({ apiKeyHash: { $ne: null } as unknown as string }).catch(() => null);
    expect(res).toBeNull();
  });
});
