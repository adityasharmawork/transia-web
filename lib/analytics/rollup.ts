import type mongoose from "mongoose";
import type { PipelineStage } from "mongoose";
import { AnalyticsEvent } from "@/lib/db/models/analytics-event";
import { AnalyticsDaily, type IAnalyticsDaily, type ICount } from "@/lib/db/models/analytics-daily";
import { trusted } from "@/lib/db/trusted";

const DAY_MS = 24 * 60 * 60 * 1000;
// Page URLs come from the public widget (anyone with the public key can post
// distinct ones): only each day's top pages are kept, INSIDE the pipeline, and
// missing days are rolled up a week at a time — a $facet result is one ≤16 MB
// document (security review).
const MAX_PAGES_PER_DAY = 200;
// Locales come from the widget too (any BCP-47 tag up to 35 chars validates):
// capped the same way. Countries come from the platform's geo header.
const MAX_LOCALES_PER_DAY = 100;
const MAX_COUNTRIES_PER_DAY = 300;
const ROLLUP_CHUNK_DAYS = 7;
// A day is "closed" (rolled up for good) only this long after it ends: an event
// stamped 23:59:59.9 may still be committing (review).
const CLOSE_GRACE_MS = 5 * 60 * 1000;
// Top-N per dimension fetched from the merged rollups before adding the live
// days (a margin, so the live counts can't miss an item just below the cut).
const MERGE_TOP = 100;

/** UTC "YYYY-MM-DD". */
export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);
const dayStart = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

type DayCounts = Omit<IAnalyticsDaily, "projectId">;

/** Per-day top-N inside the pipeline (bounded memory; MongoDB 5.2+). */
const topN = (n: number) => ({ $topN: { n, sortBy: { n: -1, "_id.key": 1 }, output: { key: "$_id.key", n: "$n" } } });

/**
 * Per-UTC-day counts from the raw events in [from, to) — one aggregation with a
 * facet per dimension (instead of six full scans per dashboard load).
 */
async function aggregateDays(projectId: mongoose.Types.ObjectId, from: Date, to: Date): Promise<Map<string, DayCounts>> {
  const day = { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "UTC" } };
  const [facets] = await AnalyticsEvent.aggregate([
    { $match: { projectId, createdAt: { $gte: from, $lt: to } } },
    {
      $facet: {
        totals: [{ $group: { _id: { day, type: "$eventType" }, n: { $sum: 1 } } }],
        locales: [
          { $match: { eventType: "widget.language_selected" } },
          { $group: { _id: { day, key: "$locale" }, n: { $sum: 1 } } },
          { $group: { _id: "$_id.day", top: topN(MAX_LOCALES_PER_DAY) } },
        ],
        pages: [
          { $match: { eventType: "widget.language_selected" } },
          { $group: { _id: { day, key: "$pageUrl" }, n: { $sum: 1 } } },
          { $group: { _id: "$_id.day", top: topN(MAX_PAGES_PER_DAY) } },
        ],
        countries: [
          { $match: { eventType: "widget.loaded", country: { $ne: "" } } },
          { $group: { _id: { day, key: "$country" }, n: { $sum: 1 } } },
          { $group: { _id: "$_id.day", top: topN(MAX_COUNTRIES_PER_DAY) } },
        ],
      },
    },
  ]).option({ allowDiskUse: true });
  const out = new Map<string, DayCounts>();
  const get = (d: string) => {
    if (!out.has(d)) out.set(d, { date: d, loads: 0, switches: 0, locales: [], pages: [], countries: [] });
    return out.get(d)!;
  };
  for (const t of facets?.totals ?? []) {
    const c = get(t._id.day);
    if (t._id.type === "widget.loaded") c.loads += t.n;
    else if (t._id.type === "widget.language_selected") c.switches += t.n;
  }
  for (const dim of ["locales", "pages", "countries"] as const) {
    for (const r of facets?.[dim] ?? []) {
      for (const t of r.top ?? []) get(r._id)[dim].push({ key: t.key ?? "", count: t.n });
    }
  }
  return out;
}

/**
 * Make sure every CLOSED day in [fromDay, todayExclusive) has its rollup —
 * computing all missing days with one aggregation. Idempotent and safe under
 * concurrent reads: rows are inserted with $setOnInsert on the unique
 * (projectId, date) key, so a day is never counted twice; empty days are stored
 * too, so they're never recomputed.
 */
async function ensureRollups(projectId: mongoose.Types.ObjectId, fromDay: string, todayExclusive: string): Promise<void> {
  if (fromDay >= todayExclusive) return;
  const wanted: string[] = [];
  for (let t = dayStart(fromDay).getTime(); t < dayStart(todayExclusive).getTime(); t += DAY_MS) wanted.push(utcDay(new Date(t)));
  const have = new Set(
    (await AnalyticsDaily.find({ projectId, date: trusted({ $gte: fromDay, $lt: todayExclusive }) }, { date: 1 }).lean()).map((d) => d.date),
  );
  const missing = wanted.filter((d) => !have.has(d));
  for (let i = 0; i < missing.length; i += ROLLUP_CHUNK_DAYS) {
    await rollupChunk(projectId, missing.slice(i, i + ROLLUP_CHUNK_DAYS));
  }
}

/** Roll up one chunk of missing days (≤ ROLLUP_CHUNK_DAYS) with one aggregation. */
async function rollupChunk(projectId: mongoose.Types.ObjectId, missing: string[]): Promise<void> {
  const counts = await aggregateDays(projectId, dayStart(missing[0]), new Date(dayStart(missing[missing.length - 1]).getTime() + DAY_MS));
  await AnalyticsDaily.bulkWrite(
    missing.map((date) => {
      const c = counts.get(date) ?? { date, loads: 0, switches: 0, locales: [], pages: [], countries: [] };
      return {
        updateOne: {
          filter: { projectId, date },
          update: { $setOnInsert: { projectId, ...c } },
          upsert: true,
        },
      };
    }),
    { ordered: false },
  ).catch((error: unknown) => {
    // A concurrent reader inserted the same day first — same immutable counts.
    if ((error as { code?: number })?.code !== 11000 && !/E11000/.test(String(error))) throw error;
  });
}

const sumInto = (acc: Map<string, number>, list: ICount[]) => {
  for (const { key, count } of list) acc.set(key, (acc.get(key) ?? 0) + count);
};
const top = (acc: Map<string, number>, n: number) =>
  [...acc].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, n);

export interface ProjectAnalytics {
  totalLoads: number;
  totalSwitches: number;
  switchRate: number;
  topLanguage: string | null;
  languageDistribution: Array<{ locale: string; count: number }>;
  dailyTrend: Array<{ date: string; count: number }>;
  topPages: Array<{ page: string; count: number }>;
  countryBreakdown: Array<{ country: string; count: number }>;
}

/**
 * The dashboard's numbers for the last `retentionDays` days (0 = lifetime) — the
 * window is exactly that many UTC days, today included. Closed days are merged
 * INSIDE MongoDB from their rollups (top-N per dimension, so a long window never
 * ships every stored page to the app); the still-open day(s) — today, and
 * yesterday during the first minutes after midnight — are aggregated live. The
 * trend shows at most the last 30 days.
 */
export async function projectAnalytics(
  projectId: mongoose.Types.ObjectId,
  retentionDays: number,
  now = new Date(),
): Promise<ProjectAnalytics> {
  const today = utcDay(now);
  const openFrom = utcDay(new Date(now.getTime() - CLOSE_GRACE_MS)); // first day not yet closed
  let fromDay: string;
  if (retentionDays > 0) {
    fromDay = utcDay(new Date(dayStart(today).getTime() - (retentionDays - 1) * DAY_MS));
  } else {
    const first = await AnalyticsEvent.findOne({ projectId }, { createdAt: 1 }).sort({ createdAt: 1 }).lean();
    fromDay = first ? utcDay(first.createdAt) : today;
  }
  const trendFrom = utcDay(new Date(dayStart(today).getTime() - (Math.min(30, retentionDays || 30) - 1) * DAY_MS));

  await ensureRollups(projectId, fromDay, openFrom);

  const unwindTop = (field: "locales" | "pages" | "countries"): PipelineStage.FacetPipelineStage[] => [
    { $unwind: "$" + field },
    { $group: { _id: "$" + field + ".key", count: { $sum: "$" + field + ".count" } } },
    { $sort: { count: -1, _id: 1 } },
    { $limit: MERGE_TOP },
  ];
  const [merged] = await AnalyticsDaily.aggregate([
    { $match: { projectId, date: { $gte: fromDay, $lt: openFrom } } },
    {
      $facet: {
        totals: [{ $group: { _id: null, loads: { $sum: "$loads" }, switches: { $sum: "$switches" } } }],
        locales: unwindTop("locales"),
        pages: unwindTop("pages"),
        countries: unwindTop("countries"),
        trend: [{ $match: { date: { $gte: trendFrom }, switches: { $gt: 0 } } }, { $project: { _id: 0, date: 1, switches: 1 } }],
      },
    },
  ]).option({ allowDiskUse: true });

  const liveFrom = openFrom < fromDay ? fromDay : openFrom;
  const live = [...(await aggregateDays(projectId, dayStart(liveFrom), new Date(now.getTime() + 1))).values()].filter(
    (d) => d.date >= fromDay,
  );

  const locales = new Map<string, number>();
  const pages = new Map<string, number>();
  const countries = new Map<string, number>();
  const fromRows = (rows: Array<{ _id: string; count: number }> | undefined) =>
    (rows ?? []).map((r) => ({ key: r._id ?? "", count: r.count }));
  sumInto(locales, fromRows(merged?.locales));
  sumInto(pages, fromRows(merged?.pages));
  sumInto(countries, fromRows(merged?.countries));
  let totalLoads: number = merged?.totals?.[0]?.loads ?? 0;
  let totalSwitches: number = merged?.totals?.[0]?.switches ?? 0;
  const trend = new Map<string, number>(
    (merged?.trend ?? []).map((t: { date: string; switches: number }) => [t.date, t.switches] as [string, number]),
  );
  for (const d of live) {
    totalLoads += d.loads;
    totalSwitches += d.switches;
    sumInto(locales, d.locales);
    sumInto(pages, d.pages);
    sumInto(countries, d.countries);
    if (d.date >= trendFrom && d.switches > 0) trend.set(d.date, (trend.get(d.date) ?? 0) + d.switches);
  }
  const languageDistribution = top(locales, 20).map(([locale, count]) => ({ locale, count }));
  return {
    totalLoads,
    totalSwitches,
    switchRate: totalLoads > 0 ? Math.round((totalSwitches / totalLoads) * 100) : 0,
    topLanguage: languageDistribution[0]?.locale ?? null,
    languageDistribution,
    dailyTrend: [...trend].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, count]) => ({ date, count })),
    topPages: top(pages, 10).map(([page, count]) => ({ page, count })),
    countryBreakdown: top(countries, 20).map(([country, count]) => ({ country, count })),
  };
}
