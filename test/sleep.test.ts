import { afterEach, describe, expect, it, vi } from "vitest";
import { sleep } from "../src/util/sleep.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("sleep", () => {
  it("rejects an already-aborted signal without waiting out the delay", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    controller.abort();
    await expect(sleep(5000, controller.signal)).rejects.toThrow("sleep_aborted");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects when the signal aborts during the wait and does not resolve later", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = sleep(5000, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow("sleep_aborted");
    await vi.advanceTimersByTimeAsync(5000);
    await expect(pending).rejects.toThrow("sleep_aborted");
  });

  it("resolves after the delay and ignores a later abort", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = sleep(25, controller.signal);
    await vi.advanceTimersByTimeAsync(25);
    await expect(pending).resolves.toBeUndefined();
    controller.abort();
    await expect(pending).resolves.toBeUndefined();
  });
});
