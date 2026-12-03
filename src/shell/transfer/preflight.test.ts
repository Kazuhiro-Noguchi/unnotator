// 書き出し前の警告の計算の試験（T064。FR-035・FR-036・FR-037、US5 のシナリオ 1〜4）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TransferScope, TypeCount } from "./port";
import { computeWarnings, createPreflight } from "./preflight";

const all: TransferScope = { assets: "all", labelIds: null };
const done: TransferScope = { assets: "done", labelIds: null };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("computeWarnings（突き合わせ）", () => {
  const counts: TypeCount[] = [
    { type: "rect", count: 5 },
    { type: "polygon", count: 3 },
    { type: "ghost", count: 2 },
  ];

  it("宣言された種別に無いものを、種別ごとの件数で返す。順序は入力のまま", () => {
    expect(computeWarnings(counts, ["rect"])).toEqual([
      { type: "polygon", count: 3 },
      { type: "ghost", count: 2 },
    ]);
  });

  it("宣言を省略したら、すべての種別に対応とみなし、警告は無い（FR-037）", () => {
    expect(computeWarnings(counts, undefined)).toEqual([]);
  });

  it("宣言が空なら、すべてが対象外", () => {
    expect(computeWarnings(counts, [])).toHaveLength(3);
  });

  it("拡張機能が外れて「未対応」の種別も、件数に含まれる", () => {
    const warnings = computeWarnings([{ type: "orphan", count: 4 }], ["rect"]);
    expect(warnings).toEqual([{ type: "orphan", count: 4 }]);
  });

  it("件数が 0 または null の種別は出さない", () => {
    expect(
      computeWarnings(
        [
          { type: "a", count: 0 },
          { type: "b", count: null },
        ],
        ["rect"],
      ),
    ).toEqual([]);
  });
});

describe("createPreflight（デバウンスと状態）", () => {
  it("最初は idle。宣言を省略した形式は、数えずに ready（警告なし）", async () => {
    const typeCounts = vi.fn(async () => [{ type: "x", count: 1 }]);
    const p = createPreflight({ port: { typeCounts } });
    expect(p.state()).toEqual({ status: "idle" });
    p.update(all, undefined);
    await vi.advanceTimersByTimeAsync(500);
    expect(typeCounts).not.toHaveBeenCalled();
    expect(p.state()).toEqual({ status: "ready", warnings: [] });
  });

  it("更新から 200 ms たってから数える。数えている間は counting", async () => {
    const d = deferred<TypeCount[]>();
    const typeCounts = vi.fn(() => d.promise);
    const p = createPreflight({ port: { typeCounts } });
    p.update(all, ["rect"]);
    expect(p.state()).toEqual({ status: "counting" });
    await vi.advanceTimersByTimeAsync(199);
    expect(typeCounts).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(typeCounts).toHaveBeenCalledWith(all);
    expect(p.state()).toEqual({ status: "counting" });
    d.resolve([
      { type: "rect", count: 5 },
      { type: "polygon", count: 3 },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(p.state()).toEqual({
      status: "ready",
      warnings: [{ type: "polygon", count: 3 }],
    });
  });

  it("続けて更新すると、最後の 1 回だけ数える（デバウンス）", async () => {
    const typeCounts = vi.fn(async () => []);
    const p = createPreflight({ port: { typeCounts } });
    p.update(all, ["rect"]);
    await vi.advanceTimersByTimeAsync(150);
    p.update(done, ["rect"]);
    await vi.advanceTimersByTimeAsync(150);
    expect(typeCounts).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    expect(typeCounts).toHaveBeenCalledTimes(1);
    expect(typeCounts).toHaveBeenCalledWith(done);
  });

  it("古い応答は捨てる（新しい更新のあとに届いても、状態を上書きしない）", async () => {
    const first = deferred<TypeCount[]>();
    const second = deferred<TypeCount[]>();
    const typeCounts = vi
      .fn<(scope: TransferScope) => Promise<TypeCount[]>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const p = createPreflight({ port: { typeCounts } });
    p.update(all, ["rect"]);
    await vi.advanceTimersByTimeAsync(200);
    p.update(done, ["rect"]);
    await vi.advanceTimersByTimeAsync(200);
    second.resolve([{ type: "polygon", count: 1 }]);
    await vi.advanceTimersByTimeAsync(0);
    first.resolve([{ type: "polygon", count: 99 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(p.state()).toEqual({
      status: "ready",
      warnings: [{ type: "polygon", count: 1 }],
    });
  });

  it("数えるのに失敗したら error。次の更新で回復する", async () => {
    const typeCounts = vi
      .fn<(scope: TransferScope) => Promise<TypeCount[]>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce([]);
    const p = createPreflight({ port: { typeCounts } });
    p.update(all, ["rect"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(p.state().status).toBe("error");
    p.update(all, ["rect"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(p.state()).toEqual({ status: "ready", warnings: [] });
  });

  it("clear で idle に戻り、待っている数え直しも捨てる", async () => {
    const typeCounts = vi.fn(async () => []);
    const p = createPreflight({ port: { typeCounts } });
    p.update(all, ["rect"]);
    p.clear();
    await vi.advanceTimersByTimeAsync(500);
    expect(typeCounts).not.toHaveBeenCalled();
    expect(p.state()).toEqual({ status: "idle" });
  });

  it("状態が変わるたびに、購読者へ知らせる。解除すると知らせない", async () => {
    const p = createPreflight({ port: { typeCounts: async () => [] } });
    const listener = vi.fn();
    const off = p.subscribe(listener);
    p.update(all, ["rect"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(listener).toHaveBeenCalledTimes(2); // counting → ready
    off();
    p.update(all, ["rect"]);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("check は、待たずにその場で数える（実行前の確認用）。失敗は投げる", async () => {
    const typeCounts = vi
      .fn<(scope: TransferScope) => Promise<TypeCount[]>>()
      .mockResolvedValueOnce([{ type: "polygon", count: 2 }])
      .mockRejectedValueOnce(new Error("boom"));
    const p = createPreflight({ port: { typeCounts } });
    await expect(p.check(all, ["rect"])).resolves.toEqual([
      { type: "polygon", count: 2 },
    ]);
    await expect(p.check(all, ["rect"])).rejects.toThrow("boom");
    await expect(p.check(all, undefined)).resolves.toEqual([]);
    expect(typeCounts).toHaveBeenCalledTimes(2);
  });
});
