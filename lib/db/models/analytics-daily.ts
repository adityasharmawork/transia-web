import mongoose, { Schema, Model } from "mongoose";

/** A name with its count (arrays, not Maps: page URLs contain dots). */
export interface ICount {
  key: string;
  count: number;
}

/**
 * One project's widget analytics for one CLOSED UTC day — written once by
 * lib/analytics/rollup.ts. Events are timestamped on insert, so a closed day
 * never changes; the dashboard reads these instead of every raw event.
 */
export interface IAnalyticsDaily {
  projectId: mongoose.Types.ObjectId;
  /** UTC day, "YYYY-MM-DD". */
  date: string;
  loads: number;
  switches: number;
  /** Switches per target locale. */
  locales: ICount[];
  /** Switches per page (top 1000 for the day). */
  pages: ICount[];
  /** Loads per country. */
  countries: ICount[];
}

const countSchema = new Schema<ICount>({ key: { type: String, required: true }, count: { type: Number, required: true } }, { _id: false });

const analyticsDailySchema = new Schema<IAnalyticsDaily>({
  projectId: { type: Schema.Types.ObjectId, ref: "Project", required: true },
  date: { type: String, required: true },
  loads: { type: Number, required: true, default: 0 },
  switches: { type: Number, required: true, default: 0 },
  locales: { type: [countSchema], default: [] },
  pages: { type: [countSchema], default: [] },
  countries: { type: [countSchema], default: [] },
});

analyticsDailySchema.index({ projectId: 1, date: 1 }, { unique: true });

export const AnalyticsDaily: Model<IAnalyticsDaily> =
  mongoose.models.AnalyticsDaily || mongoose.model<IAnalyticsDaily>("AnalyticsDaily", analyticsDailySchema);
