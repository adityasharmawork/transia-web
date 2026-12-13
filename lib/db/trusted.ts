import mongoose from "mongoose";

/**
 * A query-operator object built by OUR code (never request data): exempt from
 * the global sanitizeFilter (lib/db/mongoose.ts), which otherwise turns
 * { $gt: now } into a literal { $eq: { $gt: now } } match that throws CastError.
 * Side-effect free, so it can be imported anywhere.
 */
export function trusted<T extends object>(operators: T): T {
  return mongoose.trusted(operators) as T;
}
