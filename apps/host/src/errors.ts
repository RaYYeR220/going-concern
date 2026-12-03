/**
 * Anything that goes to a public topic or API passes through here: no RPC
 * URLs (they can carry API keys), no query strings, no stack traces.
 */
export function publicError(e: unknown, max = 200): string {
  const err = e as { shortMessage?: unknown; message?: unknown; name?: unknown };
  const raw = typeof err?.shortMessage === "string" ? err.shortMessage : typeof err?.message === "string" ? err.message : String(e);
  return raw
    .split("\n")
    .filter((l) => !/^\s*(URL|Request body|Raw Call Arguments|Docs|Details|Version):/i.test(l))
    .join(" ")
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/\b0x[0-9a-fA-F]{64}\b/g, (m) => `${m.slice(0, 10)}…`)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}
