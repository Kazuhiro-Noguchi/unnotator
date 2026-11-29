import { describe, expect, it } from "vitest";
import {
  evaluate,
  parseResult,
  renderMarkdown,
} from "./measure-python-worker.mjs";

const result = {
  os: "macos",
  arch: "aarch64",
  firstRequestMs: 145.15,
  roundTripMs: { median: 0.05, p95: 0.06, max: 0.09 },
  blob10MbMs: 14.94,
  cooperativeCancelMs: 1.1,
  statusUnderLoadMs: { p99: 0.0, max: 0.01 },
  uvEnv: { ok: true, firstOutputMs: 364.9, totalMs: 481.42 },
};

describe("parseResult", () => {
  it("標準出力の最後の JSON の行を読む", () => {
    const stdout = `warning: x\n{"a":0}\n${JSON.stringify(result)}\n`;
    expect(parseResult(stdout)).toEqual(result);
  });

  it("JSON の行が無ければ null", () => {
    expect(parseResult("nothing\n")).toBeNull();
    expect(parseResult("")).toBeNull();
  });
});

describe("evaluate", () => {
  it("目標どおりなら、すべて通る", () => {
    const rows = evaluate(result);
    expect(rows.every((r) => r.pass)).toBe(true);
    expect(rows.map((r) => r.id)).toEqual(
      expect.arrayContaining([
        "SC-001",
        "SC-002",
        "SC-003",
        "SC-007",
        "SC-009",
        "往復",
      ]),
    );
  });

  it("目標を超えた項目だけが落ちる", () => {
    const slow = { ...result, firstRequestMs: 2500, blob10MbMs: 1500 };
    const failed = evaluate(slow)
      .filter((r) => !r.pass)
      .map((r) => r.id);
    expect(failed.sort()).toEqual(["SC-001", "SC-007"]);
  });

  it("uv が無い環境では、SC-002 は『未計測』（落とさない）", () => {
    const rows = evaluate({ ...result, uvEnv: null });
    const sc2 = rows.find((r) => r.id === "SC-002");
    expect(sc2?.pass).toBe(true);
    expect(sc2?.value).toBe("未計測（uv なし）");
  });

  it("環境の構築が失敗していたら、SC-002 は落ちる", () => {
    const rows = evaluate({
      ...result,
      uvEnv: { ok: false, firstOutputMs: null, totalMs: 10 },
    });
    expect(rows.find((r) => r.id === "SC-002")?.pass).toBe(false);
  });
});

describe("renderMarkdown", () => {
  it("OS・目標・結果・判定の表にする", () => {
    const md = renderMarkdown(result, "2026-11-29");
    expect(md).toContain("# 計測: Python ワーカー管理");
    expect(md).toContain("macos");
    expect(md).toContain("2026-11-29");
    expect(md).toContain("| SC-001 |");
    expect(md).toContain("通る");
    expect(renderMarkdown({ ...result, firstRequestMs: 9999 }, "d")).toContain(
      "超えた",
    );
  });
});
