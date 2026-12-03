// 実行（`TransferRunner`）の試験: 進捗のまとめ・キャンセル・打ち切り（T054。FR-023・FR-024、data-model.md の状態遷移）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeTransferPort } from "./port-fake";
import {
  createTransferRunner,
  type ExportRunRequest,
  type ImportRunRequest,
  type TransferRunHost,
  type TransferRunPhase,
} from "./runner";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const EXT = "com.example.a";

const exportRequest = (): ExportRunRequest => ({
  porter: { key: `${EXT}/csv`, extId: EXT, title: "CSV", output: "file" },
  scope: { assets: "all", labelIds: null },
  location: "/out/result.csv",
  options: {},
  overwriteConfirmed: false,
});

const importRequest = (): ImportRunRequest => ({
  porter: { key: `${EXT}/csv`, extId: EXT, title: "CSV", input: "file" },
  location: "/in/data.csv",
  options: {},
});

const changeSet = {
  seq: 1,
  origin: "apply" as const,
  changes: [],
  asset_ids: [],
};

type Progress = (fraction: number | null, message: string | undefined) => void;

function setup(host: Partial<TransferRunHost> = {}) {
  const fake = createFakeTransferPort({
    resolveScope: async () => ({ asset_ids: ["a1"], truncated: false }),
    exportOpen: async () => ({ session: "exp-1" }),
    importStageBegin: async () => ({ stage: "stage-1" }),
    importOpen: async () => ({ session: "imp-1", entries: [] }),
    importStageCommit: async () => changeSet,
  });
  const fullHost: TransferRunHost = {
    runExport: vi.fn(async () => ({ written: 1, skipped: [] })),
    runImport: vi.fn(async () => ({ created: 1, skipped: [] })),
    terminate: vi.fn(async () => {}),
    ...host,
  };
  const runner = createTransferRunner({ port: fake.port, host: fullHost });
  const phases: TransferRunPhase[] = [];
  runner.subscribe(() => {
    const phase = runner.current()?.phase;
    if (phase !== undefined && phases.at(-1) !== phase) phases.push(phase);
  });
  const names = () => fake.calls.map((c) => c.name);
  return { ...fake, host: fullHost, runner, phases, names };
}

/** signal に応じて AbortError で止まる実装。 */
const obeying =
  (onStart?: (progress: Progress) => void) =>
  (request: { signal: AbortSignal; onProgress: Progress }): Promise<never> =>
    new Promise((_, reject) => {
      onStart?.(request.onProgress);
      request.signal.addEventListener("abort", () =>
        reject(new DOMException("aborted", "AbortError")),
      );
    });

/** signal に応じない実装（終わらない）。 */
const ignoring = (onStart?: (progress: Progress) => void) => {
  return (request: { onProgress: Progress }): Promise<never> => {
    onStart?.(request.onProgress);
    return new Promise(() => {});
  };
};

describe("進捗を 100 ms にまとめる", () => {
  it("最初の報告はすぐ反映し、続く報告は 100 ms ごとに最新の値だけを反映する", async () => {
    let progress: Progress = () => {};
    let release: () => void = () => {};
    const t = setup({
      runExport: async (request) => {
        progress = request.onProgress;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { written: 1, skipped: [] };
      },
    });
    const done = t.runner.startExport(exportRequest());
    await vi.advanceTimersByTimeAsync(0);
    let notified = 0;
    t.runner.subscribe(() => {
      notified += 1;
    });

    progress(0.1, "one");
    expect(t.runner.current()?.fraction).toBe(0.1);
    const afterFirst = notified;

    progress(0.2, "two");
    progress(0.3, "three");
    progress(0.4, "four");
    // まだ反映しない
    expect(t.runner.current()?.fraction).toBe(0.1);
    expect(notified).toBe(afterFirst);

    await vi.advanceTimersByTimeAsync(100);
    expect(t.runner.current()?.fraction).toBe(0.4);
    expect(t.runner.current()?.message).toBe("four");
    expect(notified).toBe(afterFirst + 1);

    release();
    await done;
  });

  it("終わったあとに、遅れて反映されることはない", async () => {
    let progress: Progress = () => {};
    const t = setup({
      runExport: async (request) => {
        progress = request.onProgress;
        request.onProgress(0.1, "a");
        request.onProgress(0.9, "b");
        return { written: 1, skipped: [] };
      },
    });
    await t.runner.startExport(exportRequest());
    expect(t.runner.current()?.phase).toBe("done");
    const before = t.runner.current();
    progress(0.5, "late");
    await vi.advanceTimersByTimeAsync(500);
    expect(t.runner.current()).toEqual(before);
  });
});

describe("TransferRun.fraction の範囲", () => {
  it("0〜1 に丸める。数でないもの・NaN は null（不定）", async () => {
    let progress: Progress = () => {};
    let release: () => void = () => {};
    const t = setup({
      runExport: async (request) => {
        progress = request.onProgress;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { written: 0, skipped: [] };
      },
    });
    const done = t.runner.startExport(exportRequest());
    await vi.advanceTimersByTimeAsync(0);
    const seen: (number | null | undefined)[] = [];
    for (const value of [-3, 7, Number.NaN, 0.25, Number.POSITIVE_INFINITY]) {
      await vi.advanceTimersByTimeAsync(100);
      progress(value, undefined);
      seen.push(t.runner.current()?.fraction);
    }
    expect(seen).toEqual([0, 1, null, 0.25, null]);
    release();
    await done;
  });
});

describe("キャンセル", () => {
  it("書き出し: Cancelling → Cancelled。signal が abort し、export_abort で後始末する", async () => {
    const t = setup({ runExport: obeying() });
    const running = t.runner.startExport(exportRequest());
    await vi.advanceTimersByTimeAsync(0);
    expect(t.runner.current()?.phase).toBe("running");

    const cancelling = t.runner.cancel();
    expect(t.runner.current()?.phase).toBe("cancelling");
    expect(t.runner.isActive()).toBe(true);
    await cancelling;
    const report = await running;

    expect(report.outcome).toBe("cancelled");
    expect(t.runner.current()?.phase).toBe("cancelled");
    expect(t.phases).toEqual([
      "preparing",
      "running",
      "cancelling",
      "cancelled",
    ]);
    expect(t.names()).toContain("exportAbort");
    expect(t.names()).not.toContain("exportFinish");
    expect(t.host.terminate).not.toHaveBeenCalled();
    expect(t.runner.isActive()).toBe(false);
  });

  it("取り込み: Cancelled。import_stage_abort で作業場を捨て、確定しない", async () => {
    const t = setup({ runImport: obeying() });
    const running = t.runner.startImport(importRequest());
    await vi.advanceTimersByTimeAsync(0);
    await t.runner.cancel();
    const report = await running;
    expect(report.outcome).toBe("cancelled");
    expect(t.phases).toEqual([
      "preparing",
      "running",
      "cancelling",
      "cancelled",
    ]);
    expect(t.names()).toContain("importStageAbort");
    expect(t.names()).not.toContain("importStageCommit");
    expect(t.host.terminate).not.toHaveBeenCalled();
  });

  it("実行中でなければ何もしない", async () => {
    const t = setup();
    await t.runner.cancel();
    expect(t.runner.current()).toBeNull();
    await t.runner.startExport(exportRequest());
    await t.runner.cancel();
    expect(t.runner.current()?.phase).toBe("done");
  });

  it("キャンセル中に何度押しても、一度きり", async () => {
    const t = setup({ runExport: obeying() });
    const running = t.runner.startExport(exportRequest());
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([t.runner.cancel(), t.runner.cancel()]);
    await running;
    expect(t.names().filter((n) => n === "exportAbort")).toHaveLength(1);
  });
});

describe("応じない実装は 10 秒で打ち切る（Aborted）", () => {
  it("書き出し: 9.9 秒では待ち、10 秒で裏の枠を作り直して Aborted。export_abort を呼ぶ", async () => {
    const t = setup({ runExport: ignoring() });
    const running = t.runner.startExport(exportRequest());
    await vi.advanceTimersByTimeAsync(0);
    void t.runner.cancel();
    await vi.advanceTimersByTimeAsync(9_900);
    expect(t.runner.current()?.phase).toBe("cancelling");
    expect(t.host.terminate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    const report = await running;
    expect(report.outcome).toBe("aborted");
    expect(t.runner.current()?.phase).toBe("aborted");
    expect(t.host.terminate).toHaveBeenCalledWith(EXT);
    expect(t.names()).toContain("exportAbort");
    expect(t.runner.isActive()).toBe(false);
  });

  it("取り込み: Aborted。作業場を捨て、確定しない。アプリ（次の実行）は続けられる", async () => {
    const t = setup({ runImport: ignoring() });
    const running = t.runner.startImport(importRequest());
    await vi.advanceTimersByTimeAsync(0);
    const cancelled = t.runner.cancel();
    await vi.advanceTimersByTimeAsync(10_000);
    await cancelled;
    const report = await running;
    expect(report.outcome).toBe("aborted");
    expect(t.names()).toContain("importStageAbort");
    expect(t.names()).not.toContain("importStageCommit");
    expect(t.host.terminate).toHaveBeenCalledWith(EXT);

    // 次の実行を始められる
    t.host.runExport = vi.fn(async () => ({ written: 1, skipped: [] }));
    await expect(t.runner.startExport(exportRequest())).resolves.toMatchObject({
      outcome: "done",
    });
  });

  it("打ち切りの前に止まれば、打ち切らない（タイマーは残らない）", async () => {
    const t = setup({ runExport: obeying() });
    const running = t.runner.startExport(exportRequest());
    await vi.advanceTimersByTimeAsync(0);
    await t.runner.cancel();
    await running;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.host.terminate).not.toHaveBeenCalled();
    expect(t.runner.current()?.phase).toBe("cancelled");
  });

  it("枠の作り直しに失敗しても、Aborted にして終える", async () => {
    const t = setup({
      runExport: ignoring(),
      terminate: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    const running = t.runner.startExport(exportRequest());
    await vi.advanceTimersByTimeAsync(0);
    void t.runner.cancel();
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await running).outcome).toBe("aborted");
  });
});

describe("実行中の新しい実行は拒否する（理由つき）", () => {
  it("実行中・キャンセル中は busy。理由の文を持つ。終われば始められる", async () => {
    const t = setup({ runExport: obeying() });
    const first = t.runner.startExport(exportRequest());
    await vi.advanceTimersByTimeAsync(0);

    const attempt = (start: () => Promise<unknown>) =>
      start().then(
        () => null,
        (error: unknown) => error as { code: string; message: string },
      );
    const whileRunning = await attempt(() =>
      t.runner.startImport(importRequest()),
    );
    expect(whileRunning).toMatchObject({ code: "busy" });
    expect(whileRunning?.message.length).toBeGreaterThan(0);

    void t.runner.cancel();
    expect(
      await attempt(() => t.runner.startExport(exportRequest())),
    ).toMatchObject({ code: "busy" });

    await first;
    t.host.runExport = vi.fn(async () => ({ written: 1, skipped: [] }));
    await expect(t.runner.startExport(exportRequest())).resolves.toMatchObject({
      outcome: "done",
    });
  });
});
