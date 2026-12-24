/**
 * JSON helpers shared by transcripts and provider parsing. A cycle or a
 * bigint must not throw (that would drop the rest of a session file), and a
 * truncated error must not keep the tail.
 */
import { describe, expect, it } from "vitest";
import { safe_json_parse, safe_stringify, truncate_text } from "../src/util/json.js";

describe("safe_json_parse", () => {
  it("returns undefined for empty and broken text and keeps falsy JSON values", () => {
    expect(safe_json_parse("")).toBeUndefined();
    expect(safe_json_parse("{")).toBeUndefined();
    expect(safe_json_parse("null")).toBeNull();
    expect(safe_json_parse("0")).toBe(0);
    expect(safe_json_parse("false")).toBe(false);
    expect(safe_json_parse("\"\"")).toBe("");
  });
});

describe("safe_stringify", () => {
  it("does not throw when JSON.stringify cannot, and stays a single line", () => {
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(safe_stringify(cycle)).toBe("[object Object]");
    expect(safe_stringify({ meta: { cycle } })).toBe("[object Object]");
    expect(safe_stringify({ n: 1n })).toBe("[object Object]");
    expect(safe_stringify(1n)).toBe("1");
    expect(safe_stringify(undefined)).toBe("undefined");
    expect(safe_stringify(null)).toBe("null");
    for (const line of [safe_stringify(cycle), safe_stringify({ n: 1n })]) {
      expect(line.includes("\n")).toBe(false);
    }
  });
});

describe("truncate_text", () => {
  it("keeps an exact fit and counts characters past the cut", () => {
    expect(truncate_text("abcd", 4)).toBe("abcd");
    expect(truncate_text("abcde", 4)).toBe("abcd\n[... truncated, 1 chars omitted ...]");
    expect(truncate_text("", 0)).toBe("");
    expect(truncate_text("ab", 0)).toBe("\n[... truncated, 2 chars omitted ...]");
  });
});
