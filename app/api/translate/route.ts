import { NextResponse } from "next/server";
import { connectDB, Project, User, UsageLog, CliToken, hashToken, TranslationCache, cacheHash, hashApiKey, trusted } from "@/lib/db";
import { translateLimiter, checkRateLimit } from "@/lib/rate-limit";
import { getAvailableKey, markRateLimited, hasKeys } from "@/lib/ai/key-pool";
import { buildTranslationPrompt, type PromptContext } from "@/lib/ai/prompt";
import { reserveStrings, releaseStrings, usagePeriod } from "@/lib/usage/quota";
import { isValidLocale, canonicalLocale } from "@/lib/locale";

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
// The platform kills the function at maxDuration, and then no `finally` runs:
// the strings reserved for the request would stay reserved until the month
// resets. So the whole provider chain gets a budget counted from the start of
// the request (a slow cold start shrinks it), leaving time for the usage log,
// the refund and the response.
export const maxDuration = 60;
const AI_DEADLINE_MS = 45_000;
const MIN_ATTEMPT_MS = 5_000;
// Providers retire pinned model IDs (gemini-2.0-flash and grok-2-latest no
// longer answer). Gemini uses the floating Flash alias (what the CLI's own-key
// mode uses); Grok uses grok-4.3 (founder decision 2026-12-13). GEMINI_MODEL /
// GROK_MODEL pin another one without a code change.
const DEFAULT_GEMINI_MODEL = "gemini-flash-latest";
const DEFAULT_GROK_MODEL = "grok-4.3";
function modelFromEnv(variable: string, fallback: string): string {
  const raw = process.env[variable]?.trim().replace(/^models\//, "");
  if (!raw) return fallback;
  if (/^[a-z0-9][a-z0-9.-]*$/i.test(raw)) return raw;
  console.error(`${variable} "${raw.slice(0, 60)}" isn't a model ID — using ${fallback}.`);
  return fallback;
}
function geminiModel(): string {
  return modelFromEnv("GEMINI_MODEL", DEFAULT_GEMINI_MODEL);
}
function grokModel(): string {
  return modelFromEnv("GROK_MODEL", DEFAULT_GROK_MODEL);
}

/** A provider's non-2xx answer, classified by status (never by message text). */
class ProviderHttpError extends Error {
  constructor(provider: string, readonly status: number) {
    super(`${provider} API error: ${status}`);
  }
}
// What a project may configure (validated) — only the terms that occur in a
// batch are sent to the model, within MAX_CONTROL_CHARS.
const MAX_GLOSSARY_ENTRIES = 1000;
const MAX_DNT_ENTRIES = 1000;
const MAX_TERM_LENGTH = 500;
// Total raw size of glossary + doNotTranslate, checked (O(n)) before auth.
const MAX_CONTROLS_TOTAL_CHARS = 50_000;
// The glossary/do-not-translate text a single request may put in the system
// prompt (our key, our bill: a 1-string request could carry 300K chars).
const MAX_CONTROL_CHARS = 16_000;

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

/** A provider's parsed JSON reply and the tokens it reported. */
interface ProviderReply {
  data: Record<string, unknown>;
  tokens: number;
}

// Strip control characters to mitigate prompt injection
function sanitizeText(text: string): string {
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
}

/** Text that goes INTO the system prompt: one line, so it can't start new "rules". */
function sanitizeInline(text: string): string {
  return sanitizeText(text.replace(/[\r\n\t]+/g, " ")).trim();
}

/**
 * A matcher for "does this term occur in `texts`" (case-insensitive). Words of a
 * space-delimited script are checked against a word set first, so the substring
 * scan runs only for terms whose words all occur (or for unspaced scripts like
 * CJK, where there are no word boundaries to use).
 */
function termMatcher(texts: string[]): (term: string) => boolean {
  const hay = texts.join("\n").toLowerCase();
  const words = new Set(hay.split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  const spaced = /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}\s'’.-]+$/u;
  return (term: string) => {
    const t = term.toLowerCase();
    if (spaced.test(t)) {
      const parts = t.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
      if (parts.length > 0 && !parts.every((w) => words.has(w))) return false;
    }
    return hay.includes(t);
  };
}

/** The glossary / do-not-translate entries that occur in `texts` (case-insensitive). */
function relevantControls(c: Controls, texts: string[]): Controls {
  const occurs = termMatcher(texts);
  const glossary = Object.fromEntries(Object.entries(c.glossary ?? {}).filter(([from]) => occurs(from)));
  const doNotTranslate = (c.doNotTranslate ?? []).filter((t) => occurs(t));
  return {
    ...c,
    glossary: Object.keys(glossary).length > 0 ? glossary : undefined,
    doNotTranslate: doNotTranslate.length > 0 ? doNotTranslate : undefined,
  };
}

/**
 * Validate that AI-returned translations are flat strings (not objects/arrays)
 * and do not contain XSS payloads.
 */
function validateAIResponse(translations: Record<string, unknown>, originals: Map<string, string>): Record<string, string> {
  const validated: Record<string, string> = {};
  for (const [key, value] of Object.entries(translations)) {
    const original = originals.get(key);
    if (original === undefined) continue; // only keys we asked for
    if (typeof value !== "string" || value.trim() === "") continue; // skip non-string / empty values
    if (/<script[\s>]/i.test(value)) continue; // skip XSS: script tags
    if (/\bon\w+\s*=/i.test(value)) continue; // skip XSS: event handlers
    // Not a translation: far longer than its original (never billed or cached).
    if (value.length > original.length * 20 + 200) continue;
    validated[key] = value;
  }
  return validated;
}

/**
 * A stable fingerprint of what changes ONE string's translation — the controls
 * that apply to it and its context; "" when none (next-intl is the historical
 * default), so cache entries made without them still hit.
 */
function controlsFingerprint(c: Controls, context?: string): string {
  const parts: Record<string, unknown> = {};
  if (context) parts.c = context;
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
  const controlsTotal =
    Object.entries(body.glossary ?? {}).reduce((n, [k, v]) => n + k.length + String(v).length, 0) +
    (body.doNotTranslate ?? []).reduce((n, t) => n + String(t).length, 0);
  if (controlsTotal > MAX_CONTROLS_TOTAL_CHARS) {
    return `glossary + doNotTranslate exceed ${MAX_CONTROLS_TOTAL_CHARS} characters in total`;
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
  const keys = new Set<string>();
  for (let i = 0; i < body.strings.length; i++) {
    const s = body.strings[i];
    if (typeof s.key !== "string" || s.key.length === 0 || s.key.length > MAX_KEY_LENGTH) {
      return `strings[${i}].key must be a non-empty string (max ${MAX_KEY_LENGTH} chars)`;
    }
    if (/[\x00-\x1F\x7F]/.test(s.key)) return `strings[${i}].key must not contain control characters`;
    // Two originals under one key: the model sees one, the cache would store the
    // other's translation under it.
    if (keys.has(s.key)) return `strings[${i}].key "${s.key}" is duplicated`;
    keys.add(s.key);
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
  const startedAt = Date.now();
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

    const { apiKey, strings } = body;
    // Canonical tags: es-mx and es-MX share the cache (and the prompt says es-MX).
    const sourceLocale = canonicalLocale(body.sourceLocale);
    const targetLocale = canonicalLocale(body.targetLocale);
    // Reject public keys — only private keys (trn_live_*) are valid for translation
    if (apiKey.startsWith("trn_pub_")) {
      return fail(403, "public_key", "Public keys (trn_pub_*) cannot be used for translations. Use your private API key (trn_live_*).");
    }

    // Sanitize all user-supplied text fields to mitigate prompt injection. The
    // context goes into the SYSTEM prompt, so it is also kept to one line.
    for (const s of strings) {
      s.original = sanitizeText(s.original);
      if (s.context) {
        s.context = sanitizeInline(s.context);
      }
    }

    await connectDB();

    // Verify Bearer token (must exist and not be expired)
    const tokenDoc = await CliToken.findOne({
      tokenHash: hashToken(bearerToken),
      expiresAt: trusted({ $gt: new Date() }),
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
      // Same situation as an orphaned token elsewhere (lib/cli-auth): re-login.
      return fail(401, "session_invalid", "User not found. Run 'transia login' to re-authenticate.");
    }

    const monthlyLimit = TIER_LIMITS[user.tier] ?? 0;
    if (monthlyLimit === 0) {
      return fail(403, "plan_required", "Managed translations are not available on the free tier. Upgrade to Pro at https://transia.dev/pricing");
    }

    // Translation controls are processed only now — for an authenticated,
    // rate-limited, paying request (term matching is the costly part).
    const controls: Controls = {
      glossary: body.glossary
        ? Object.fromEntries(Object.entries(body.glossary).map(([k, v]) => [sanitizeInline(k), sanitizeInline(v)]).filter(([k]) => k !== ""))
        : undefined,
      doNotTranslate: body.doNotTranslate?.map(sanitizeInline).filter((t) => t !== ""),
      formality: body.formality ?? undefined,
      format: body.format ?? undefined,
    };
    // Only terms that occur in this batch are sent; even so, cap what one
    // request may put in the system prompt.
    const batchControls = relevantControls(controls, strings.map((s) => s.original));
    const controlChars = JSON.stringify([batchControls.glossary ?? {}, batchControls.doNotTranslate ?? []]).length;
    if (controlChars > MAX_CONTROL_CHARS) {
      return fail(
        400,
        "controls_too_large",
        `The glossary / doNotTranslate terms used by this batch exceed ${MAX_CONTROL_CHARS} characters — shorten them or send fewer strings per request.`,
      );
    }
    // An older CLI doesn't send `format`: use the project's own.
    if (!controls.format && (project.outputFormat === "i18next" || project.outputFormat === "next-intl")) {
      controls.format = project.outputFormat;
      batchControls.format = project.outputFormat;
    }


    // This month's MANAGED usage from the log — only to seed the month's counter
    // the first time (lib/usage/quota.ts); the limit itself is enforced atomically.
    // Only managed rows of this period count: BYOK usage the CLI logs isn't plan
    // usage, and a request reserved on the 31st that logs on the 1st belongs to
    // the 31st's month (review).
    const seedUsage = async (): Promise<number> => {
      const monthlyUsage = await UsageLog.aggregate([
        { $match: { projectId: project._id, managed: true, period: usagePeriod() } },
        { $group: { _id: null, total: { $sum: "$stringsTranslated" } } },
      ]);
      return monthlyUsage[0]?.total ?? 0;
    };

    // Check translation cache for each string
    const translations: Record<string, string> = {};
    const uncachedStrings: TranslationString[] = [];

    const projectIdStr = project._id.toString();
    // Per string: only the controls that apply to IT, plus its context.
    // (Matched against the batch's terms — already filtered and size-capped.)
    const variantOf = (s: TranslationString) => controlsFingerprint(relevantControls(batchControls, [s.original]), s.context || undefined);
    const cacheHashes = strings.map((s) => cacheHash(s.original, sourceLocale, targetLocale, projectIdStr, variantOf(s)));
    const cachedDocs = await TranslationCache.find({ hash: trusted({ $in: cacheHashes }) }).lean();
    const cacheMap = new Map(cachedDocs.map((doc) => [doc.hash, doc.translated]));

    for (let i = 0; i < strings.length; i++) {
      const cached = cacheMap.get(cacheHashes[i]);
      if (cached) {
        translations[strings[i].key] = cached;
      } else {
        uncachedStrings.push(strings[i]);
      }
    }

    // Only strings that need the model count against the plan (cache hits are
    // free). They are RESERVED atomically before the model is called — parallel
    // requests used to all pass against the same total — and whatever the model
    // doesn't return is refunded below, on every exit path.
    let reservedPeriod: string | null = null;
    if (uncachedStrings.length > 0) {
      reservedPeriod = await reserveStrings(project._id, uncachedStrings.length, monthlyLimit, seedUsage);
      if (!reservedPeriod) {
        return fail(429, "monthly_limit", `Monthly limit reached (${monthlyLimit} strings this month). Upgrade your plan for more.`);
      }
    }
    let billed = 0;

    // Increment hit count for cached entries (best-effort, non-blocking)
    if (cachedDocs.length > 0) {
      const hitHashes = cachedDocs.map((d) => d.hash);
      TranslationCache.updateMany(
        { hash: trusted({ $in: hitHashes }) },
        { $inc: { hitCount: 1 } },
      ).catch(() => {});
    }

    // Translate uncached strings via AI provider (with key pool + fallback chain)
    try {
      if (uncachedStrings.length > 0) {
        const providerChain: Array<{
          name: "gemini" | "grok";
          translate: (key: string, strs: TranslationString[], src: string, tgt: string, controls: Controls, timeoutMs: number) => Promise<ProviderReply>;
        }> = [
          { name: "gemini", translate: translateWithGemini },
          { name: "grok", translate: translateWithGrok },
        ];

        let aiTranslations: Record<string, string> | null = null;
        let rawAIResponse: Record<string, unknown> | null = null;
        let providerName = "";
        let tokensUsed = 0;
        const promptControls = relevantControls(batchControls, uncachedStrings.map((s) => s.original));

        // A provider that gives no reply (a retired model's 404, a 5xx, a timeout,
        // a body that isn't the JSON asked for) hands over to the next one while
        // the time budget lasts; a 429 also parks the key. A reply that parses
        // but holds nothing usable is answered 502 below, without a retry.
        const deadline = startedAt + AI_DEADLINE_MS;
        let providerFailed = false;
        for (const provider of providerChain) {
          if (!hasKeys(provider.name)) continue;
          const remaining = deadline - Date.now();
          if (remaining < MIN_ATTEMPT_MS) {
            providerFailed = true; // out of time, not rate-limited
            break;
          }

          const key = getAvailableKey(provider.name);
          if (!key) continue; // all keys for this provider are rate-limited

          try {
            const reply = await provider.translate(
              key, uncachedStrings, sourceLocale, targetLocale, promptControls,
              Math.min(FETCH_TIMEOUT_MS, remaining),
            );
            rawAIResponse = reply.data;
            tokensUsed = reply.tokens;
            providerName = provider.name;
            break; // success — stop trying
          } catch (error) {
            const message = error instanceof Error ? error.message : "";
            if (error instanceof ProviderHttpError && error.status === 429) {
              // Parse Retry-After if available, default to 60s
              markRateLimited(provider.name, key, 60_000);
            } else {
              providerFailed = true;
              console.error(`Translation provider ${provider.name} failed:`, message || "Unknown error");
            }
          }
        }

        // Validate AI response: ensure all values are safe flat strings
        if (rawAIResponse) {
          aiTranslations = validateAIResponse(rawAIResponse, new Map(uncachedStrings.map((s) => [s.key, s.original])));
        }

        if (!rawAIResponse && providerFailed) {
          return fail(502, "provider_error", "The translation provider failed or timed out. Please retry.");
        }
        if (!rawAIResponse) {
          return fail(503, "providers_busy", "All translation providers are currently rate-limited. Please try again shortly.", {
            "Retry-After": "60",
          });
        }
        // The model answered but nothing was usable: an error, not "200, nothing".
        if (!aiTranslations || Object.keys(aiTranslations).length === 0) {
          return fail(502, "no_usable_translations", "The translation provider returned no usable translations. Please retry.");
        }

        // Merge AI translations into result and store in cache
        const cacheEntries = [];

        for (const s of uncachedStrings) {
          const translated = aiTranslations[s.key];
          if (translated) {
            translations[s.key] = translated;
            cacheEntries.push({
              hash: cacheHash(s.original, sourceLocale, targetLocale, projectIdStr, variantOf(s)),
              original: s.original,
              sourceLocale,
              targetLocale,
              translated,
              provider: providerName,
            });
          }
        }

        // Log usage for the strings the model actually RETURNED (validated) — a
        // string it dropped or that failed validation isn't billed. Logged BEFORE
        // caching: if logging fails, a retry must not be served free from cache.
        await UsageLog.create({
          projectId: project._id,
          stringsTranslated: cacheEntries.length,
          tokensUsed,
          provider: providerName,
          locale: targetLocale,
          managed: true,
          period: reservedPeriod ?? undefined,
        });
        // Only now is it billed: if the log write throws, nothing is delivered
        // and the reservation is refunded below.
        billed = cacheEntries.length;

        // Store in cache (best-effort, non-blocking, ignore duplicates)
        if (cacheEntries.length > 0) {
          TranslationCache.insertMany(cacheEntries, { ordered: false }).catch(() => {});
        }
      }
    } finally {
      // Refund what was reserved but not returned (dropped strings, 502/503, errors).
      if (reservedPeriod && uncachedStrings.length > billed) {
        await releaseStrings(project._id, reservedPeriod, uncachedStrings.length - billed).catch(() => {});
      }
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
  timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<ProviderReply> {
  const { system, user: prompt } = buildTranslationPrompt({ sourceLocale, targetLocale, strings, ...controls });

  // H3: Timeout for AI provider calls
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel())}:generateContent`,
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
      throw new ProviderHttpError("Gemini", res.status);
    }

    const data = await res.json();
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
    const tokens = Number(data.usageMetadata?.totalTokenCount) || 0;

    // H2: Safe JSON parsing
    if (!text) {
      throw new Error("Gemini returned empty response");
    }
    try {
      return { data: JSON.parse(text), tokens };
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
  timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<ProviderReply> {
  const { system, user: prompt } = buildTranslationPrompt({ sourceLocale, targetLocale, strings, ...controls });

  // H3: Timeout for AI provider calls
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch("https://api.x.ai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: grokModel(),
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
      throw new ProviderHttpError("Grok", res.status);
    }

    const data = await res.json();
    const text = data.choices?.[0]?.message?.content;
    const tokens = Number(data.usage?.total_tokens) || 0;

    // H2: Safe JSON parsing
    if (!text) {
      throw new Error("Grok returned empty response");
    }
    try {
      return { data: JSON.parse(text), tokens };
    } catch {
      throw new Error("Grok returned invalid JSON");
    }
  } finally {
    clearTimeout(timeout);
  }
}
