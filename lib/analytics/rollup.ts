import type mongoose from "mongoose";
import { AnalyticsEvent } from "@/lib/db/models/analytics-event";
import { AnalyticsDaily, type IAnalyticsDaily, type ICount } from "@/lib/db/models/analytics-daily";

const DAY_MS = 24 * 60 * 60 * 1000;
// Page URLs come from the public widget (anyone with the public key can post
// distinct ones): only each day's top pages are kept, INSIDE the pipeline, and
// missing days are rolled up a week at a time — a $facet result is one ≤16 MB
// document (security review).
const MAX_PAGES_PER_DAY = 200;
const ROLLUP_CHUNK_DAYS = 7;

/** UTC "YYYY-MM-DD". */
export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);
const dayStart = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

type DayCounts = Omit<IAnalyticsDaily, "projectId">;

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
        ],
        pages: [
          { $match: { eventType: "widget.language_selected" } },
          { $group: { _id: { day, key: "$pageUrl" }, n: { $sum: 1 } } },
          {
            $group: {
              _id: "$_id.day",
              top: { $topN: { n: MAX_PAGES_PER_DAY, sortBy: { n: -1, "_id.key": 1 }, output: { key: "$_id.key", n: "$n" } } },
            },
          },
        ],
        countries: [
          { $match: { eventType: "widget.loaded", country: { $ne: "" } } },
          { $group: { _id: { day, key: "$country" }, n: { $sum: 1 } } },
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
  for (const dim of ["locales", "countries"] as const) {
    for (const r of facets?.[dim] ?? []) get(r._id.day)[dim].push({ key: r._id.key ?? "", count: r.n });
  }
  for (const r of facets?.pages ?? []) {
    for (const t of r.top ?? []) get(r._id).pages.push({ key: t.key ?? "", count: t.n });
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
    (await AnalyticsDaily.find({ projectId, date: { $gte: fromDay, $lt: todayExclusive } }, { date: 1 }).lean()).map((d) => d.date),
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
 * The dashboard's numbers for the last `retentionDays` days (0 = lifetime),
 * aligned to UTC days: closed days from their rollups, today live from raw
 * events. The trend shows at most the last 30 days.
 */
export async function projectAnalytics(
  projectId: mongoose.Types.ObjectId,
  retentionDays: number,
  now = new Date(),
): Promise<ProjectAnalytics> {
  const today = utcDay(now);
  let fromDay: string;
  if (retentionDays > 0) {
    fromDay = utcDay(new Date(dayStart(today).getTime() - retentionDays * DAY_MS));
  } else {
    const first = await AnalyticsEvent.findOne({ projectId }, { createdAt: 1 }).sort({ createdAt: 1 }).lean();
    fromDay = first ? utcDay(first.createdAt) : today;
  }

  await ensureRollups(projectId, fromDay, today);
  const closed = await AnalyticsDaily.find({ projectId, date: { $gte: fromDay, $lt: today } }).lean();
  const live = (await aggregateDays(projectId, dayStart(today), new Date(now.getTime() + 1))).get(today);
  const days: DayCounts[] = [...closed, ...(live ? [live] : [])];

  const locales = new Map<string, number>();
  const pages = new Map<string, number>();
  const countries = new Map<string, number>();
  let totalLoads = 0;
  let totalSwitches = 0;
  for (const d of days) {
    totalLoads += d.loads;
    totalSwitches += d.switches;
    sumInto(locales, d.locales);
    sumInto(pages, d.pages);
    sumInto(countries, d.countries);
  }
  const trendFrom = utcDay(new Date(dayStart(today).getTime() - (Math.min(30, retentionDays || 30) - 1) * DAY_MS));
  const languageDistribution = top(locales, 20).map(([locale, count]) => ({ locale, count }));
  return {
    totalLoads,
    totalSwitches,
    switchRate: totalLoads > 0 ? Math.round((totalSwitches / totalLoads) * 100) : 0,
    topLanguage: languageDistribution[0]?.locale ?? null,
    languageDistribution,
    dailyTrend: days
      .filter((d) => d.date >= trendFrom && d.switches > 0)
      .map((d) => ({ date: d.date, count: d.switches }))
      .sort((a, b) => (a.date < b.date ? -1 : 1)),
    topPages: top(pages, 10).map(([page, count]) => ({ page, count })),
    countryBreakdown: top(countries, 20).map(([country, count]) => ({ country, count })),
  };
}
