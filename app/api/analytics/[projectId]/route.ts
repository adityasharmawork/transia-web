import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { connectDB, Project } from "@/lib/db";
import { projectAnalytics } from "@/lib/analytics/rollup";

// 0 = lifetime (no date filter applied)
const TIER_RETENTION_DAYS: Record<string, number> = {
  free: 30,
  pro: 365,
  team: 0,
};

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ projectId: string }> }
) {
  let user: Awaited<ReturnType<typeof requireUser>>;
  try {
    user = await requireUser();
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    await connectDB();

    const { projectId } = await params;
    const project = await Project.findOne({
      _id: projectId,
      userId: user._id,
    });

    if (!project) {
      return NextResponse.json(
        { error: "Project not found" },
        { status: 404 }
      );
    }

    const retentionDays = TIER_RETENTION_DAYS[user.tier] ?? 7;

    if (project.analyticsEnabled === false) {
      return NextResponse.json({
        totalLoads: 0,
        totalSwitches: 0,
        switchRate: 0,
        topLanguage: null,
        languageDistribution: [],
        dailyTrend: [],
        topPages: [],
        countryBreakdown: [],
        retentionDays,
        analyticsEnabled: false,
      });
    }
    // Closed UTC days come from daily rollups (computed once, lazily); only
    // today is aggregated live — this used to run six aggregations over every
    // raw event on each dashboard load (lib/analytics/rollup.ts).
    const analytics = await projectAnalytics(project._id, retentionDays);
    return NextResponse.json({ ...analytics, retentionDays, analyticsEnabled: true });
  } catch (error) {
    // Not an auth problem: say so (it used to answer 401 for any failure).
    console.error("Analytics error:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json({ error: "Analytics are temporarily unavailable." }, { status: 500 });
  }
}
