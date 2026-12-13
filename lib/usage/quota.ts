import type mongoose from "mongoose";
import { UsageCounter } from "@/lib/db/models/usage-counter";
import { trusted } from "@/lib/db/trusted";

/** The UTC month a request counts against, "YYYY-MM". */
export function usagePeriod(date = new Date()): string {
  return date.toISOString().slice(0, 7);
}

const isDuplicateKey = (e: unknown) => (e as { code?: number })?.code === 11000;

/**
 * Atomically reserve `n` strings of `limit` for this month. Returns the period
 * reserved in (pass it to releaseStrings), or null when it would exceed the
 * limit — nothing is reserved then. The month's counter is created on first use,
 * seeded ONCE from `seed()` (the month's existing usage, so a rollout mid-month
 * keeps counting); concurrent first requests can't double-seed (unique index).
 *
 * The old check read the month's total, called the model, then logged usage, so
 * N parallel requests all passed against the same total.
 */
export async function reserveStrings(
  projectId: mongoose.Types.ObjectId,
  n: number,
  limit: number,
  seed: () => Promise<number>,
): Promise<string | null> {
  const period = usagePeriod();
  if (n <= 0) return period;
  if (!(await UsageCounter.exists({ projectId, period }))) {
    const used = await seed();
    try {
      await UsageCounter.updateOne({ projectId, period }, { $setOnInsert: { used } }, { upsert: true });
    } catch (error) {
      if (!isDuplicateKey(error)) throw error; // a concurrent first request created it
    }
  }
  const updated = await UsageCounter.findOneAndUpdate(
    { projectId, period, used: trusted({ $lte: limit - n }) },
    { $inc: { used: n } },
    { new: true },
  );
  return updated ? period : null;
}

/** Give back `n` reserved strings the model didn't return (never below zero). */
export async function releaseStrings(projectId: mongoose.Types.ObjectId, period: string, n: number): Promise<void> {
  if (n <= 0) return;
  await UsageCounter.updateOne({ projectId, period, used: trusted({ $gte: n }) }, { $inc: { used: -n } });
}
