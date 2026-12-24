/** Gateway reply formatting: per-platform shaping. */
import type { Usage } from "../providers/types.js";

const USAGE_FOOTER_PREFIX = "\n\n_tokens: ";

export function format_agent_reply(text: string, usage: Usage | undefined, platform: string): string {
  if (platform === "webhook") {
    return JSON.stringify({ reply: text, usage: usage ?? null });
  }
  const total_tokens = usage?.total_tokens ?? 0;
  if (total_tokens > 0) {
    return `${text}${USAGE_FOOTER_PREFIX}${total_tokens}_`;
  }
  return text;
}
