// @vitest-environment happy-dom
// 拡張機能の一覧・ジョブの性能の測定（011 T083。SC-007・SC-009）。Node（happy-dom）で測れるものだけ。
// 実機（WebView）でしか測れないものは、`specs/011-extension-ui/perf.md` の「実機で測るもの」に残す。
// 結果を記録するには `node scripts/measure-extension-ui.mjs`（`PERF_OUT` に Markdown を書く）。
import { writeFileSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createJobStore, PROGRESS_MS } from "../panel/jobs";
import {
  fakeEntries,
  formatStats,
  measureList,
  STALL_LIMIT_MS,
  summarize,
} from "./perf";
import { createFakePort } from "./port";
import { toRow } from "./store";

describe("純粋な部分", () => {
  it("summarize: 件数・中央値・最大", () => {
    expect(summarize([])).toEqual({ count: 0, median: 0, max: 0 });
    expect(summarize([3, 1, 2])).toEqual({ count: 3, median: 2, max: 3 });
    expect(summarize([4, 1, 2, 3])).toEqual({ count: 4, median: 2.5, max: 4 });
  });

  it("fakeEntries: 件数ぶんの、ID が重ならない行になる", () => {
    const entries = fakeEntries(100);
    expect(entries).toHaveLength(100);
    expect(new Set(entries.map((e) => e.id)).size).toBe(100);
    expect(entries.some((e) => e.status === "disabled")).toBe(true);
    expect(entries.every((e) => toRow(e).name !== "")).toBe(true);
  });

  it("formatStats: 中央値と最大を文にする", () => {
    expect(formatStats({ count: 2, median: 1, max: 2.5 })).toBe(
      "中央値 1.0ms 最大 2.5ms",
    );
  });
});

const rows: { name: string; value: string; limit: string; ok: boolean }[] = [];
function record(name: string, ms: number, limitMs: number, unit = "ms") {
  rows.push({
    name,
    value: `${ms.toFixed(2)} ${unit}`,
    limit: `< ${limitMs} ${unit}`,
    ok: ms < limitMs,
  });
}

// 時間（ms）の厳密な判定は、計測用のスクリプト（`node scripts/measure-extension-ui.mjs`。`PERF_STRICT=1`）だけで行う。
// 通常のテストは、共有の CI ランナーで並列に走り、時間が大きく揺れるので、上限の 5 倍を超える大きな退行だけを検出する。
const STRICT = process.env.PERF_STRICT === "1";

describe("SC-009: 一覧の描画 + 絞り込み", () => {
  for (const count of [100, 1000]) {
    // SC-009 の対象は 100 件。1000 件は参考（happy-dom の DOM は実機より遅いので、判定は実機で行う）
    const target = count <= 100;
    it(`${count} 件の最大の停止${target ? "が 50 ms 未満" : "（参考。実機で判定）"}`, async () => {
      const result = await measureList(count);
      expect(result.visibleAfterFilter).toBeLessThan(count);
      record(`SC-009 ${count} 件 描画`, result.render, STALL_LIMIT_MS);
      record(
        `SC-009 ${count} 件 絞り込み（最大）`,
        result.filter.max,
        STALL_LIMIT_MS,
      );
      record(
        `SC-009 ${count} 件 絞り込み（中央値）`,
        result.filter.median,
        STALL_LIMIT_MS,
      );
      const limit = target ? STALL_LIMIT_MS : STALL_LIMIT_MS * 10;
      expect(result.maxStall).toBeLessThan(STRICT ? limit : limit * 5);
    });
  }
});

describe("SC-007: ジョブ", () => {
  it("進捗 1000 件/秒でも、反映は 100 ms ごとに間引かれ、届いてから 1 秒以内に出る", () => {
    vi.useFakeTimers();
    try {
      const fake = createFakePort();
      const store = createJobStore({ port: fake.port });
      let emits = 0;
      store.subscribe(() => {
        emits += 1;
      });
      fake.emit("pythonJob", {
        ext_id: "a.b",
        request_key: "1",
        method: "m",
        phase: "Started",
      });
      emits = 0;
      for (let i = 0; i < 1000; i += 1) {
        fake.emit("pythonProgress", {
          ext_id: "a.b",
          request_key: "1",
          fraction: i / 1000,
          message: `step ${i}`,
        });
        vi.advanceTimersByTime(1);
      }
      vi.advanceTimersByTime(PROGRESS_MS);
      // 1 秒の間に、反映は 10〜11 回（100 ms ごと）。1000 回ではない
      expect(emits).toBeGreaterThanOrEqual(9);
      expect(emits).toBeLessThanOrEqual(11);
      expect(store.jobs()[0]?.fraction).toBeCloseTo(0.999, 3);
      record("SC-007 進捗 1000 件/秒 の 1 秒間の UI 更新回数", emits, 12, "回");

      // 届いてから反映まで（最悪 PROGRESS_MS）
      fake.emit("pythonProgress", {
        ext_id: "a.b",
        request_key: "1",
        fraction: 1,
        message: null,
      });
      vi.advanceTimersByTime(PROGRESS_MS);
      expect(store.jobs()[0]?.fraction).toBe(1);
      record(
        "SC-007 進捗が届いてから「ジョブ」に出るまで（上限）",
        PROGRESS_MS,
        1000,
      );

      // キャンセルの反映（イベントが届いたとき、同期で反映される）
      fake.emit("pythonJob", {
        ext_id: "a.b",
        request_key: "1",
        method: "m",
        phase: "Cancelled",
      });
      expect(store.jobs()[0]?.phase).toBe("Cancelled");
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("JobStore の処理時間: 進捗 1 万件・ジョブ 200 件の追加が 50 ms 未満", () => {
    const fake = createFakePort();
    const store = createJobStore({ port: fake.port });
    for (let i = 0; i < 20; i += 1) {
      fake.emit("pythonJob", {
        ext_id: "a.b",
        request_key: `${i}`,
        method: "m",
        phase: "Started",
      });
    }
    const t0 = performance.now();
    for (let i = 0; i < 10_000; i += 1) {
      fake.emit("pythonProgress", {
        ext_id: "a.b",
        request_key: `${i % 20}`,
        fraction: (i % 1000) / 1000,
        message: "x",
      });
    }
    const progress = performance.now() - t0;
    record("JobStore 進捗 1 万件の受け付け", progress, 50);
    expect(progress).toBeLessThan(50);

    const t1 = performance.now();
    for (let i = 0; i < 200; i += 1) {
      fake.emit("pythonJob", {
        ext_id: "c.d",
        request_key: `j${i}`,
        method: "m",
        phase: "Started",
      });
      fake.emit("pythonJob", {
        ext_id: "c.d",
        request_key: `j${i}`,
        method: "m",
        phase: "Finished",
      });
    }
    const jobs = performance.now() - t1;
    record("JobStore ジョブ 200 件の開始と完了", jobs, 50);
    expect(jobs).toBeLessThan(50);
    store.dispose();
  });
});

afterAll(() => {
  const out = process.env.PERF_OUT;
  if (!out) return;
  const lines = [
    "| 項目 | 値 | 基準 | 結果 |",
    "| --- | --- | --- | --- |",
    ...rows.map(
      (r) => `| ${r.name} | ${r.value} | ${r.limit} | ${r.ok ? "OK" : "NG"} |`,
    ),
  ];
  writeFileSync(out, `${lines.join("\n")}\n`);
});
