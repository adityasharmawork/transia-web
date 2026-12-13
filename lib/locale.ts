/**
 * BCP-47 locale tags, validated by the platform's own canonicaliser — the same
 * rule the CLI uses (transia-cli src/utils/locale.ts). Accepts script subtags
 * (zh-Hans), UN M.49 regions (es-419) and three-part tags (zh-Hant-TW), which
 * the old `^[a-z]{2}(-[A-Z]{2})?$` regex rejected (CLI audit C3-12).
 */
export function isValidLocale(tag: unknown): tag is string {
  if (typeof tag !== "string" || tag.length === 0 || tag.length > 35 || tag !== tag.trim()) return false;
  try {
    return Intl.getCanonicalLocales(tag).length === 1;
  } catch {
    return false;
  }
}

/** The canonical form of a valid tag (zh-hans → zh-Hans, EN → en). */
export function canonicalLocale(tag: string): string {
  return Intl.getCanonicalLocales(tag)[0];
}
