import mongoose, { Schema, Model } from "mongoose";

/**
 * Managed-translation strings used by a project in one UTC month — the counter
 * the monthly limit is enforced against ATOMICALLY (lib/usage/quota.ts).
 * UsageLog stays the per-request history.
 */
export interface IUsageCounter {
  projectId: mongoose.Types.ObjectId;
  /** UTC month, "YYYY-MM". */
  period: string;
  used: number;
}

const usageCounterSchema = new Schema<IUsageCounter>({
  projectId: { type: Schema.Types.ObjectId, ref: "Project", required: true },
  period: { type: String, required: true },
  used: { type: Number, required: true, default: 0 },
});

usageCounterSchema.index({ projectId: 1, period: 1 }, { unique: true });

export const UsageCounter: Model<IUsageCounter> =
  mongoose.models.UsageCounter || mongoose.model<IUsageCounter>("UsageCounter", usageCounterSchema);
