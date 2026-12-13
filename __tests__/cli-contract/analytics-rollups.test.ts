// Dashboard analytics from daily rollups (real MongoDB via mongodb-memory-server):
// the endpoint ran six aggregations over EVERY raw event on each load. Closed UTC
// days are now rolled up once (lazily, idempotently) and only today is live.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { AnalyticsEvent } from "@/lib/db/models/analytics-event";
import { AnalyticsDaily } from "@/lib/db/models/analytics-daily";
import { projectAnalytics } from "@/lib/analytics/rollup";

let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  mongoose.set("sanitizeFilter", true); // as lib/db/mongoose.ts does in the app
  await mongoose.connect(mongod.getUri());
  await AnalyticsDaily.syncIndexes();
}, 180_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await AnalyticsEvent.deleteMany({});
  await AnalyticsDaily.deleteMany({});
});

const NOW = new Date("2026-12-13T15:00:00Z");
const daysAgo = (n: number, hour = 10) => new Date(Date.UTC(2026, 11, 13 - n, hour));
const P = new mongoose.Types.ObjectId();
const ev = (eventType: "widget.loaded" | "widget.language_selected", createdAt: Date, extra: Record<string, string> = {}) => ({
  projectId: P,
  eventType,
  createdAt,
  locale: "",
  pageUrl: "",
  country: "",
  ...extra,
});

async function seed() {
  await AnalyticsEvent.insertMany([
    ev("widget.loaded", daysAgo(0), { country: "ES" }),
    ev("widget.loaded", daysAgo(0), { country: "DE" }),
    ev("widget.language_selected", daysAgo(0), { locale: "es", pageUrl: "https://shop.example/pricing" }),
    ev("widget.loaded", daysAgo(1), { country: "ES" }),
    ev("widget.language_selected", daysAgo(1), { locale: "es", pageUrl: "https://shop.example/" }),
    ev("widget.language_selected", daysAgo(1), { locale: "de", pageUrl: "https://shop.example/" }),
    ev("widget.loaded", daysAgo(5), { country: "FR" }),
    ev("widget.language_selected", daysAgo(5), { locale: "fr", pageUrl: "https://shop.example/pricing" }),
    ev("widget.language_selected", daysAgo(40), { locale: "ja", pageUrl: "https://shop.example/" }), // outside 30d
  ]);
}

describe("analytics from daily rollups", () => {
  it("returns the same numbers as the raw aggregation (30-day window)", async () => {
    await seed();
    const r = await projectAnalytics(P, 30, NOW);
    expect(r.totalLoads).toBe(4);
    expect(r.totalSwitches).toBe(4);
    expect(r.switchRate).toBe(100);
    expect(r.topLanguage).toBe("es");
    expect(r.languageDistribution).toEqual([
      { locale: "es", count: 2 },
      { locale: "de", count: 1 },
      { locale: "fr", count: 1 },
    ]);
    expect(r.dailyTrend).toEqual([
      { date: "2026-12-08", count: 1 },
      { date: "2026-12-12", count: 2 },
      { date: "2026-12-13", count: 1 },
    ]);
    expect(r.topPages).toEqual([
      { page: "https://shop.example/", count: 2 },
      { page: "https://shop.example/pricing", count: 2 },
    ]);
    expect(r.countryBreakdown).toEqual([
      { country: "ES", count: 2 },
      { country: "DE", count: 1 },
      { country: "FR", count: 1 },
    ]);
  });

  it("rolls closed days up once (never today), and later reads use the rollup", async () => {
    await seed();
    await projectAnalytics(P, 30, NOW);
    const days = (await AnalyticsDaily.find({ projectId: P }).lean()).map((d) => d.date).sort();
    expect(days).toContain("2026-12-12");
    expect(days).not.toContain("2026-12-13");
    // A closed day's raw events are immutable; prove the rollup is what's read.
    await AnalyticsEvent.deleteMany({ createdAt: mongoose.trusted({ $lt: new Date("2026-12-13T00:00:00Z") }) });
    const again = await projectAnalytics(P, 30, NOW);
    expect(again.totalSwitches).toBe(4);
  });

  it("concurrent first reads don't fail or double-count", async () => {
    await seed();
    const results = await Promise.all(Array.from({ length: 5 }, () => projectAnalytics(P, 30, NOW)));
    for (const r of results) expect(r.totalSwitches).toBe(4);
    const rows = await AnalyticsDaily.countDocuments({ projectId: P, date: "2026-12-12" });
    expect(rows).toBe(1);
  });

  it("lifetime retention (0) includes old days", async () => {
    await seed();
    const r = await projectAnalytics(P, 0, NOW);
    expect(r.totalSwitches).toBe(5);
    expect(r.languageDistribution.map((l) => l.locale)).toContain("ja");
  });
});

describe("security: page cardinality is bounded inside the pipeline", () => {
  it("thousands of distinct page URLs in a day keep only that day's top pages", async () => {
    const many = Array.from({ length: 1500 }, (_, i) =>
      ev("widget.language_selected", daysAgo(2), { locale: "es", pageUrl: `https://shop.example/p/${i}` }),
    );
    many.push(...Array.from({ length: 5 }, () => ev("widget.language_selected", daysAgo(2), { locale: "es", pageUrl: "https://shop.example/hot" })));
    await AnalyticsEvent.insertMany(many);
    const r = await projectAnalytics(P, 30, NOW);
    expect(r.topPages[0]).toEqual({ page: "https://shop.example/hot", count: 5 });
    expect(r.topPages).toHaveLength(10);
    const day = await AnalyticsDaily.findOne({ projectId: P, date: "2026-12-11" }).lean();
    expect(day!.pages.length).toBeLessThanOrEqual(200);
    expect(day!.switches).toBe(1505);
  });
});

describe("rollup review follow-ups", () => {
  it("thousands of distinct locales in a day are capped inside the pipeline too", async () => {
    const many = Array.from({ length: 3000 }, (_, i) => ev("widget.language_selected", daysAgo(3), { locale: `en-x-l${i}` }));
    many.push(...Array.from({ length: 4 }, () => ev("widget.language_selected", daysAgo(3), { locale: "es" })));
    await AnalyticsEvent.insertMany(many);
    const r = await projectAnalytics(P, 30, NOW);
    expect(r.topLanguage).toBe("es");
    const day = await AnalyticsDaily.findOne({ projectId: P, date: "2026-12-10" }).lean();
    expect(day!.locales.length).toBeLessThanOrEqual(100);
  });

  it("the window is exactly the plan's days (today + the 29 before it for 30)", async () => {
    await AnalyticsEvent.insertMany([
      ev("widget.language_selected", daysAgo(29), { locale: "es" }),
      ev("widget.language_selected", daysAgo(30), { locale: "de" }),
    ]);
    const r = await projectAnalytics(P, 30, NOW);
    expect(r.totalSwitches).toBe(1);
  });

  it("just after midnight, yesterday isn't closed yet (late events aren't lost)", async () => {
    const justAfter = new Date("2026-12-13T00:02:00Z");
    await AnalyticsEvent.insertMany([ev("widget.language_selected", new Date("2026-12-12T23:59:30Z"), { locale: "es" })]);
    const r = await projectAnalytics(P, 30, justAfter);
    expect(r.totalSwitches).toBe(1);
    expect(await AnalyticsDaily.countDocuments({ projectId: P, date: "2026-12-12" })).toBe(0);
  });
});
