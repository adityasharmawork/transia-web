import { NextResponse } from "next/server";
import { connectDB, Project, User, UsageLog, CliToken, hashToken, TranslationCache, cacheHash, hashApiKey } from "@/lib/db";
import { translateLimiter, checkRateLimit } from "@/lib/rate-limit";
import { getAvailableKey, markRateLimited, hasKeys } from "@/lib/ai/key-pool";
import { buildTranslationPrompt, type PromptContext } from "@/lib/ai/prompt";
import { isValidLocale } from "@/lib/locale";

const TIER_LIMITS: Record<string, number> = {
  free: 0,
  pro: 10000,
  team: 50000,
};

const MAX_STRINGS = 100;
const MAX_KEY_LENGTH = 500;
const MAX_ORIGINAL_LENGTH = 5000;
const MAX_CONTEXT_LENGTH = 1000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_GLOSSARY_ENTRIES = 500;
const MAX_DNT_ENTRIES = 500;
const MAX_TERM_LENGTH = 200;

/**
 * An error the CLI can act on without matching message text: `code` says WHICH
 * credential failed — a bad project API key must not log the user out of the
 * CLI the way an expired session does (CLI audit C3-7).
 */
function fail(status: number, code: string, error: string, headers?: Record<string, string>) {
  return NextResponse.json({ error, code }, { status, headers });
}

interface TranslationString {
  key: string;
  original: string;
  context?: string;
}

interface TranslateRequestBody {
  apiKey: string;
  strings: TranslationString[];
  sourceLocale: string;
  targetLocale: string;
  /** Translation controls the CLI forwards from transia.config.json (optional). */
  glossary?: Record<string, string>;
  doNotTranslate?: string[];
  formality?: "formal" | "informal" | "neutral";
  format?: "next-intl" | "i18next";
}

type Controls = Pick<PromptContext, "glossary" | "doNotTranslate" | "formality" | "format">;

// Strip control characters to mitigate prompt injection
function sanitizeText(text: string): string {
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
}

/**
 * Validate that AI-returned translations are flat strings (not objects/arrays)
 * and do not contain XSS payloads.
 */
function validateAIResponse(translations: Record<string, unknown>): Record<string, string> {
  const validated: Record<string, string> = {};
  for (const [key, value] of Object.entries(translations)) {
    if (typeof value !== "string") continue; // skip non-string values
    if (/<script[\s>]/i.test(value)) continue; // skip XSS: script tags
    if (/\bon\w+\s*=/i.test(value)) continue; // skip XSS: event handlers
    validated[key] = value;
  }
  return validated;
}

/**
 * A stable fingerprint of the controls that change a translation; "" when none
 * apply (next-intl is the historical default, so it adds nothing).
 */
function controlsFingerprint(c: Controls): string {
  const parts: Record<string, unknown> = {};
  const g = Object.entries(c.glossary ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (g.length > 0) parts.g = g;
  const d = [...(c.doNotTranslate ?? [])].sort();
  if (d.length > 0) parts.d = d;
  if (c.formality) parts.f = c.formality;
  if (c.format === "i18next") parts.m = "i18next";
  return Object.keys(parts).length > 0 ? JSON.stringify(parts) : "";
}

function validateBody(
  body: TranslateRequestBody
): string | null {
  if (!body.apiKey || typeof body.apiKey !== "string") {
    return "Missing or invalid apiKey";
  }
  if (!isValidLocale(body.sourceLocale)) {
    return "Invalid sourceLocale: must be a BCP-47 tag (e.g. en, pt-BR, zh-Hans)";
  }
  if (!isValidLocale(body.targetLocale)) {
    return "Invalid targetLocale: must be a BCP-47 tag (e.g. es, es-419, zh-Hant-TW)";
  }
  if (body.glossary !== undefined && body.glossary !== null) {
    const g = body.glossary as unknown;
    if (typeof g !== "object" || Array.isArray(g)) return "glossary must be an object of term → translation";
    const entries = Object.entries(g as Record<string, unknown>);
    if (entries.length > MAX_GLOSSARY_ENTRIES) return `glossary exceeds ${MAX_GLOSSARY_ENTRIES} entries`;
    for (const [from, to] of entries) {
      if (typeof to !== "string" || from.length > MAX_TERM_LENGTH || to.length > MAX_TERM_LENGTH) {
        return `glossary entries must be strings of at most ${MAX_TERM_LENGTH} chars`;
      }
    }
  }
  if (body.doNotTranslate !== undefined && body.doNotTranslate !== null) {
    const d = body.doNotTranslate as unknown;
    if (!Array.isArray(d) || d.length > MAX_DNT_ENTRIES) return `doNotTranslate must be an array of at most ${MAX_DNT_ENTRIES} terms`;
    if (d.some((t) => typeof t !== "string" || t.length > MAX_TERM_LENGTH)) {
      return `doNotTranslate terms must be strings of at most ${MAX_TERM_LENGTH} chars`;
    }
  }
  if (body.formality !== undefined && body.formality !== null && !["formal", "informal", "neutral"].includes(body.formality)) {
    return "formality must be one of: formal, informal, neutral";
  }
  if (body.format !== undefined && body.format !== null && !["next-intl", "i18next"].includes(body.format)) {
    return "format must be one of: next-intl, i18next";
  }
  if (!Array.isArray(body.strings) || body.strings.length === 0) {
    return "strings must be a non-empty array";
  }
  if (body.strings.length > MAX_STRINGS) {
    return `strings array exceeds maximum of ${MAX_STRINGS} items`;
  }
  for (let i = 0; i < body.strings.length; i++) {
    const s = body.strings[i];
    if (typeof s.key !== "string" || s.key.length === 0 || s.key.length > MAX_KEY_LENGTH) {
      return `strings[${i}].key must be a non-empty string (max ${MAX_KEY_LENGTH} chars)`;
    }
    if (typeof s.original !== "string" || s.original.length === 0 || s.original.length > MAX_ORIGINAL_LENGTH) {
      return `strings[${i}].original must be a non-empty string (max ${MAX_ORIGINAL_LENGTH} chars)`;
    }
    if (s.context !== undefined && s.context !== null) {
      if (typeof s.context !== "string" || s.context.length > MAX_CONTEXT_LENGTH) {
        return `strings[${i}].context must be a string (max ${MAX_CONTEXT_LENGTH} chars)`;
      }
    }
  }
  return null;
}

export async function POST(req: Request) {
  try {
    // C3: Verify Bearer token authentication
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer trn_cli_")) {
      return fail(401, "auth_header_missing", "Missing or invalid Authorization header. Use Bearer trn_cli_* token.");
    }
    const bearerToken = authHeader.slice(7); // Remove "Bearer "

    const body = (await req.json()) as TranslateRequestBody;

    // C2: Input validation
    const validationError = validateBody(body);
    if (validationError) {
      return fail(400, "invalid_request", validationError);
    }

    const { apiKey, strings, sourceLocale, targetLocale } = body;
    const controls: Controls = {
      glossary: body.glossary ? Object.fromEntries(Object.entries(body.glossary).map(([k, v]) => [sanitizeText(k), sanitizeText(v)])) : undefined,
      doNotTranslate: body.doNotTranslate?.map(sanitizeText),
      formality: body.formality ?? undefined,
      format: body.format ?? undefined,
    };

    // Reject public keys — only private keys (trn_live_*) are valid for translation
    if (apiKey.startsWith("trn_pub_")) {
      return fail(403, "public_key", "Public keys (trn_pub_*) cannot be used for translations. Use your private API key (trn_live_*).");
    }

    // Sanitize all user-supplied text fields to mitigate prompt injection
    for (const s of strings) {
      s.original = sanitizeText(s.original);
      if (s.context) {
        s.context = sanitizeText(s.context);
      }
    }

    await connectDB();

    // Verify Bearer token (must exist and not be expired)
    const tokenDoc = await CliToken.findOne({
      tokenHash: hashToken(bearerToken),
      expiresAt: { $gt: new Date() },
    });
    if (!tokenDoc) {
      return fail(401, "session_invalid", "Invalid or expired authentication token. Run 'transia login' to re-authenticate.");
    }

    // Rate limit by authenticated user
    const rateLimited = await checkRateLimit(translateLimiter, tokenDoc.userId.toString());
    if (rateLimited) return rateLimited;

    // Find project by API key hash
    const project = await Project.findOne({ apiKeyHash: hashApiKey(apiKey) });
    if (!project) {
      return fail(401, "project_key_invalid", "Invalid project API key (TRANSIA_PROJECT_API_KEY).");
    }

    // Verify the Bearer token owner matches the project owner
    if (tokenDoc.userId.toString() !== project.userId.toString()) {
      return fail(403, "project_forbidden", "Token does not have access to this project");
    }

    // Find user and check tier
    const user = await User.findById(project.userId);
    if (!user) {
      return fail(404, "user_missing", "User not found");
    }

    const monthlyLimit = TIER_LIMITS[user.tier] ?? 0;
    if (monthlyLimit === 0) {
      return fail(403, "plan_required", "Managed translations are not available on the free tier. Upgrade to Pro at https://transia.dev/pricing");
    }

    // Check monthly usage
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);

    const monthlyUsage = await UsageLog.aggregate([
      {
        $match: {
          projectId: project._id,
          createdAt: { $gte: monthStart },
        },
      },
      { $group: { _id: null, total: { $sum: "$stringsTranslated" } } },
    ]);

    // Check translation cache for each string
    const translations: Record<string, string> = {};
    const uncachedStrings: TranslationString[] = [];

    const projectIdStr = project._id.toString();
    const variant = controlsFingerprint(controls);
    const cacheHashes = strings.map((s) => cacheHash(s.original, sourceLocale, targetLocale, projectIdStr, variant));
    const cachedDocs = await TranslationCache.find({ hash: { $in: cacheHashes } }).lean();
    const cacheMap = new Map(cachedDocs.map((doc) => [doc.hash, doc.translated]));

    for (let i = 0; i < strings.length; i++) {
      const cached = cacheMap.get(cacheHashes[i]);
      if (cached) {
        translations[strings[i].key] = cached;
      } else {
        uncachedStrings.push(strings[i]);
      }
    }

    // Only strings that need the model count against the plan: cache hits are
    // free, and usage is logged for strings actually returned.
    const currentUsage = monthlyUsage[0]?.total ?? 0;
    if (uncachedStrings.length > 0 && currentUsage + uncachedStrings.length > monthlyLimit) {
      return fail(429, "monthly_limit", `Monthly limit reached (${currentUsage}/${monthlyLimit} strings). Upgrade your plan for more.`);
    }

    // Increment hit count for cached entries (best-effort, non-blocking)
    if (cachedDocs.length > 0) {
      const hitHashes = cachedDocs.map((d) => d.hash);
      TranslationCache.updateMany(
        { hash: { $in: hitHashes } },
        { $inc: { hitCount: 1 } },
      ).catch(() => {});
    }

    // Translate uncached strings via AI provider (with key pool + fallback chain)
    if (uncachedStrings.length > 0) {
      const providerChain: Array<{
        name: "gemini" | "grok";
        translate: (key: string, strs: TranslationString[], src: string, tgt: string, controls: Controls) => Promise<Record<string, unknown>>;
      }> = [
        { name: "gemini", translate: translateWithGemini },
        { name: "grok", translate: translateWithGrok },
      ];

      let aiTranslations: Record<string, string> | null = null;
      let rawAIResponse: Record<string, unknown> | null = null;
      let providerName = "";

      for (const provider of providerChain) {
        if (!hasKeys(provider.name)) continue;

        const key = getAvailableKey(provider.name);
        if (!key) continue; // all keys for this provider are rate-limited

        try {
          rawAIResponse = await provider.translate(key, uncachedStrings, sourceLocale, targetLocale, controls);
          providerName = provider.name;
          break; // success — stop trying
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          if (message.includes("429") || message.includes("rate")) {
            // Parse Retry-After if available, default to 60s
            markRateLimited(provider.name, key, 60_000);
            continue; // try next provider
          }
          throw error; // non-rate-limit error — bubble up
        }
      }

      // Validate AI response: ensure all values are safe flat strings
      if (rawAIResponse) {
        aiTranslations = validateAIResponse(rawAIResponse);
      }

      if (!aiTranslations || Object.keys(aiTranslations).length === 0) {
        return fail(503, "providers_busy", "All translation providers are currently rate-limited. Please try again shortly.", {
          "Retry-After": "60",
        });
      }

      // Merge AI translations into result and store in cache
      const cacheEntries = [];

      for (const s of uncachedStrings) {
        const translated = aiTranslations[s.key];
        if (translated) {
          translations[s.key] = translated;
          cacheEntries.push({
            hash: cacheHash(s.original, sourceLocale, targetLocale, projectIdStr, variant),
            original: s.original,
            sourceLocale,
            targetLocale,
            translated,
            provider: providerName,
          });
        }
      }

      // Store in cache (best-effort, non-blocking, ignore duplicates)
      if (cacheEntries.length > 0) {
        TranslationCache.insertMany(cacheEntries, { ordered: false }).catch(() => {});
      }

      // Log usage for the strings the model actually RETURNED (validated) — a
      // string it dropped or that failed validation isn't billed.
      await UsageLog.create({
        projectId: project._id,
        stringsTranslated: cacheEntries.length,
        tokensUsed: 0,
        provider: providerName,
        locale: targetLocale,
      });
    }

    return NextResponse.json({ translations });
  } catch (error) {
    console.error("Translation proxy error:", error instanceof Error ? error.message : "Unknown error");
    return NextResponse.json(
      { error: "Translation failed" },
      { status: 500 }
    );
  }
}

async function translateWithGemini(
  apiKey: string,
  strings: TranslationString[],
  sourceLocale: string,
  targetLocale: string,
  controls: Controls = {},
): Promise<Record<string, unknown>> {
  const { system, user: prompt } = buildTranslationPrompt({ sourceLocale, targetLocale, strings, ...controls });

  // H3: Timeout for AI provider calls
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          system_instruction: {
            parts: [{ text: system }],
          },
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            temperature: 0.3,
          },
        }),
        signal: controller.signal,
      }
    );

    if (!res.ok) {
      throw new Error(`Gemini API error: ${res.status}`);
    }

    const data = await res.json();
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text;

    // H2: Safe JSON parsing
    if (!text) {
      throw new Error("Gemini returned empty response");
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("Gemini returned invalid JSON");
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function translateWithGrok(
  apiKey: string,
  strings: TranslationString[],
  sourceLocale: string,
  targetLocale: string,
  controls: Controls = {},
): Promise<Record<string, unknown>> {
  const { system, user: prompt } = buildTranslationPrompt({ sourceLocale, targetLocale, strings, ...controls });

  // H3: Timeout for AI provider calls
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const res = await fetch("https://api.x.ai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "grok-2-latest",
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt },
        ],
        response_format: { type: "json_object" },
        temperature: 0.3,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`Grok API error: ${res.status}`);
    }

    const data = await res.json();
    const text = data.choices?.[0]?.message?.content;

    // H2: Safe JSON parsing
    if (!text) {
      throw new Error("Grok returned empty response");
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("Grok returned invalid JSON");
    }
  } finally {
    clearTimeout(timeout);
  }
}
