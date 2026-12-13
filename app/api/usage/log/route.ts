import { NextResponse } from "next/server";
import { connectDB, CliToken, hashToken, Project, UsageLog, hashApiKey } from "@/lib/db";
import { usageLogLimiter, checkRateLimit } from "@/lib/rate-limit";
import { trusted } from "@/lib/db";

export async function POST(req: Request) {
  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer trn_cli_")) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const token = authHeader.slice(7);

  await connectDB();

  const tokenDoc = await CliToken.findOne({
    tokenHash: hashToken(token),
    expiresAt: trusted({ $gt: new Date() }),
  });
  if (!tokenDoc) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Rate limit by authenticated user
  const rateLimited = await checkRateLimit(usageLogLimiter, tokenDoc.userId.toString());
  if (rateLimited) return rateLimited;

  const body = await req.json();
  const { projectApiKey, stringsTranslated, tokensUsed, provider, locale } =
    body;

  // SECURITY: usage counts feed the monthly quota sum; negatives would let a
  // client drive the quota below zero and translate without limit.
  const safeStrings = Number.isInteger(stringsTranslated) && stringsTranslated >= 0 ? stringsTranslated : 0;
  const safeTokens = Number.isInteger(tokensUsed) && tokensUsed >= 0 ? tokensUsed : 0;

  // Find the project by API key — verify the authenticated user owns it
  let projectId = null;
  if (projectApiKey) {
    const project = await Project.findOne({
      apiKeyHash: hashApiKey(projectApiKey),
      userId: tokenDoc.userId,
    });
    if (project) {
      projectId = project._id;
    }
  }

  if (projectId) {
    await UsageLog.create({
      projectId,
      stringsTranslated: safeStrings,
      tokensUsed: safeTokens,
      provider: provider || "unknown",
      locale: locale || "unknown",
    });
  }

  return NextResponse.json({ success: true });
}
