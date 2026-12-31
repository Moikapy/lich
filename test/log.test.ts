/**
 * Logger level gate. Debug and info must stay off stderr when the configured
 * level is higher, and a message with no data must not print a second argument.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse_agent_config } from "../src/agent/config.js";
import { log, logger, set_log_level } from "../src/util/log.js";

const providers = [{ kind: "openai_compat" as const, name: "main", model: "mock-model" }];

afterEach(() => {
  set_log_level("info");
  vi.restoreAllMocks();
});

describe("log level", () => {
  it("prints at the current level and omits a data argument when none was passed", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    set_log_level("warn");
    logger.debug("debug-secret", { token: "hidden" });
    logger.info("info-secret");
    expect(spy).not.toHaveBeenCalled();
    logger.warn("warn-line");
    logger.error("error-line", { code: 7 });
    expect(spy.mock.calls).toEqual([
      ["[lich:warn] warn-line"],
      ["[lich:error] error-line", { code: 7 }],
    ]);
    set_log_level("debug");
    log("debug", "visible");
    expect(spy.mock.calls[2]).toEqual(["[lich:debug] visible"]);
  });

  it("follows log_level from parse_agent_config", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    parse_agent_config({ providers, log_level: "error" });
    logger.warn("warn-secret");
    logger.info("info-secret");
    expect(spy).not.toHaveBeenCalled();
    logger.error("error-line");
    expect(spy.mock.calls).toEqual([["[lich:error] error-line"]]);
  });
});
