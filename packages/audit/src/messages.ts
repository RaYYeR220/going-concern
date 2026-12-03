import type { BookEntry } from "@going-concern/core";

export type TopicMessage =
  | ({ t: "entry" } & BookEntry)
  | { t: "decision"; v: 1; agent: string; kind: string; at: string; [k: string]: unknown }
  | { t: string; [k: string]: unknown };

export function decodeMessage(raw: string): TopicMessage | null {
  try {
    const m = JSON.parse(raw) as TopicMessage;
    return typeof m === "object" && m && typeof m.t === "string" ? m : null;
  } catch {
    return null;
  }
}

