// The managed monthly limit under concurrency, against a REAL MongoDB
// (mongodb-memory-server): the old check read the month's total, called the
// model, then logged usage — N parallel requests all passed against the same
// total. Strings are now reserved atomically up front and the unreturned ones
// refunded.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { reserveStrings, releaseStrings, usagePeriod } from "@/lib/usage/quota";
import { UsageCounter } from "@/lib/db/models/usage-counter";

let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  mongoose.set("sanitizeFilter", true); // as lib/db/mongoose.ts does in the app
  await mongoose.connect(mongod.getUri());
  await UsageCounter.syncIndexes();
}, 180_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await UsageCounter.deleteMany({});
});

const P = () => new mongoose.Types.ObjectId();

describe("atomic monthly quota (real MongoDB)", () => {
  it("parallel requests can't overshoot the limit", async () => {
    const project = P();
    const seed = async () => 95; // this month's usage before the counter existed
    const results = await Promise.all(Array.from({ length: 8 }, () => reserveStrings(project, 3, 100, seed)));
    expect(results.filter(Boolean)).toHaveLength(1); // 95 + 3 = 98 ≤ 100; a second would be 101
    const doc = await UsageCounter.findOne({ projectId: project, period: usagePeriod() }).lean();
    expect(doc?.used).toBe(98);
  });

  it("concurrent first requests apply the month's existing usage (seed) once", async () => {
    const project = P();
    const seed = async () => 10;
    await Promise.all(Array.from({ length: 5 }, () => reserveStrings(project, 1, 1000, seed)));
    const doc = await UsageCounter.findOne({ projectId: project, period: usagePeriod() }).lean();
    expect(doc?.used).toBe(15);
  });

  it("strings the model didn't return are refunded, to the month they were reserved in", async () => {
    const project = P();
    const period = await reserveStrings(project, 10, 100, async () => 0);
    expect(period).toBe(usagePeriod());
    await releaseStrings(project, period!, 4);
    expect((await UsageCounter.findOne({ projectId: project, period }).lean())?.used).toBe(6);
  });

  it("a request bigger than what's left is refused and reserves nothing", async () => {
    const project = P();
    expect(await reserveStrings(project, 50, 40, async () => 0)).toBeNull();
    const doc = await UsageCounter.findOne({ projectId: project, period: usagePeriod() }).lean();
    expect(doc?.used ?? 0).toBe(0);
  });
});
