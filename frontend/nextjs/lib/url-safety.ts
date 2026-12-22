/**
 * Safe URL and redirect helpers for the Clucky customer app.
 */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Accepts only absolute http: or https: URLs. Returns the trimmed URL or null.
 */
export function isSafeHttpUrl(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * Allows only relative same-origin paths starting with a single "/".
 * Rejects protocol-relative URLs, backslashes, control characters, and absolute URLs.
 */
export function sanitizeRedirect(
  value: string | null | undefined,
  fallback = "/account",
): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (
    !trimmed ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    CONTROL_CHARS.test(trimmed)
  ) {
    return fallback;
  }
  try {
    const parsed = new URL(trimmed, "http://clucky.local");
    if (parsed.origin !== "http://clucky.local") return fallback;
  } catch {
    return fallback;
  }
  return trimmed;
}

/**
 * Appends a sanitized redirect query parameter to an auth route path.
 */
export function withRedirect(
  path: string,
  rawRedirect: string | null | undefined,
): string {
  const safe = sanitizeRedirect(rawRedirect, "");
  if (!safe) return path;
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}redirect=${encodeURIComponent(safe)}`;
}
