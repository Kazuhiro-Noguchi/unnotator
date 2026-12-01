import { describe, expect, it, vi } from "vitest";
import {
  createLogLevelStore,
  DEFAULT_LOG_LEVEL,
  isLogLevel,
  shouldLog,
} from "./log-level";

describe("ログレベル", () => {
  it("既定は info", () => {
    expect(DEFAULT_LOG_LEVEL).toBe("info");
    expect(createLogLevelStore({}).level()).toBe("info");
  });

  it("下限以上の行だけを出す（debug < info < warn < error）", () => {
    expect(shouldLog("info", "debug")).toBe(false);
    expect(shouldLog("info", "info")).toBe(true);
    expect(shouldLog("info", "warn")).toBe(true);
    expect(shouldLog("debug", "debug")).toBe(true);
    expect(shouldLog("error", "warn")).toBe(false);
    expect(shouldLog("error", "error")).toBe(true);
  });

  it("知らないレベルは info として扱う", () => {
    expect(shouldLog("info", "trace")).toBe(true);
    expect(shouldLog("warn", "trace")).toBe(false);
  });

  it("isLogLevel は 4 つだけを通す", () => {
    for (const ok of ["debug", "info", "warn", "error"])
      expect(isLogLevel(ok)).toBe(true);
    for (const ng of ["trace", "", 1, null, undefined])
      expect(isLogLevel(ng)).toBe(false);
  });

  it("変えると保存を呼ぶ。同じ値や、保存しない指定では呼ばない", () => {
    const save = vi.fn();
    const store = createLogLevelStore({ save });
    store.set("debug");
    expect(store.level()).toBe("debug");
    expect(save).toHaveBeenCalledWith("debug");
    store.set("debug");
    store.set("warn", false);
    expect(store.level()).toBe("warn");
    expect(save).toHaveBeenCalledTimes(1);
  });
});
