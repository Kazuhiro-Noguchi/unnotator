import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerStateDto, WorkerStatusDto } from "../../ipc/bindings";
import { createFakePort } from "../extensions/port";
import { createStatusStore } from "../status/store";
import type { TransferRun } from "../transfer/runner";
import {
  bindJobStatus,
  createJobStore,
  PROGRESS_MS,
  workerDisplay,
} from "./jobs";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function status(
  extId: string,
  state: WorkerStateDto,
  over: Partial<WorkerStatusDto> = {},
): WorkerStatusDto {
  return {
    ext_id: extId,
    state,
    since_ms: null,
    reason: null,
    in_flight: 0,
    restarts_in_window: 0,
    ...over,
  } as WorkerStatusDto;
}

function setup(overrides = {}) {
  const fake = createFakePort(overrides);
  const store = createJobStore({ port: fake.port, now: () => 1000 });
  return { fake, store };
}

const started = (key: string, method = "m") =>
  ({
    ext_id: "acme.tool",
    request_key: key,
    method,
    phase: "Started",
  }) as const;

describe("JobStore: ジョブの行", () => {
  it("Started で行ができ、Finished・Failed・Cancelled で完了になる", () => {
    const { fake, store } = setup();
    fake.emit("pythonJob", started("1", "tool.run"));
    fake.emit("pythonJob", started("2"));
    fake.emit("pythonJob", started("3"));
    expect(store.jobs().map((j) => [j.requestKey, j.phase])).toEqual([
      ["1", "Started"],
      ["2", "Started"],
      ["3", "Started"],
    ]);
    expect(store.jobs()[0]).toMatchObject({
      extId: "acme.tool",
      method: "tool.run",
      fraction: null,
      message: null,
      startedAt: 1000,
    });
    expect(store.activeCount()).toBe(3);
    fake.emit("pythonJob", { ...started("1"), phase: "Finished" });
    fake.emit("pythonJob", { ...started("2"), phase: "Failed" });
    fake.emit("pythonJob", { ...started("3"), phase: "Cancelled" });
    expect(store.jobs().map((j) => j.phase)).toEqual([
      "Finished",
      "Failed",
      "Cancelled",
    ]);
    expect(store.activeCount()).toBe(0);
  });

  it("Started を見ていない要求の進捗・完了は、行を作らない", () => {
    const { fake, store } = setup();
    fake.emit("pythonProgress", {
      ext_id: "acme.tool",
      request_key: "x",
      fraction: 0.5,
      message: null,
    });
    fake.emit("pythonJob", { ...started("x"), phase: "Finished" });
    expect(store.jobs()).toEqual([]);
  });

  it("method は浄化される（制御文字・双方向制御文字を除く）", () => {
    const { fake, store } = setup();
    fake.emit("pythonJob", started("1", "a\u0000b‮c"));
    expect(store.jobs()[0]?.method).toBe("abc");
  });

  it("完了したジョブは 50 件まで残り、実行中は削られない", () => {
    const { fake, store } = setup();
    fake.emit("pythonJob", started("running"));
    for (let i = 0; i < 60; i++) {
      fake.emit("pythonJob", started(`k${i}`));
      fake.emit("pythonJob", { ...started(`k${i}`), phase: "Finished" });
    }
    const finished = store.jobs().filter((j) => j.phase === "Finished");
    expect(finished).toHaveLength(50);
    expect(finished[0]?.requestKey).toBe("k10");
    expect(finished.at(-1)?.requestKey).toBe("k59");
    expect(store.jobs().some((j) => j.requestKey === "running")).toBe(true);
  });

  it("reset（プロジェクトを閉じたとき）で一覧が空になり、保留の進捗も捨てる", () => {
    const { fake, store } = setup();
    fake.emit("pythonJob", started("1"));
    fake.emit("pythonProgress", {
      ext_id: "acme.tool",
      request_key: "1",
      fraction: 0.3,
      message: null,
    });
    store.reset();
    expect(store.jobs()).toEqual([]);
    vi.advanceTimersByTime(PROGRESS_MS * 2);
    expect(store.jobs()).toEqual([]);
  });
});

describe("JobStore: 進捗の反映は 100 ms にまとめる", () => {
  const progress = (key: string, fraction: number | null, message = "") => ({
    ext_id: "acme.tool",
    request_key: key,
    fraction,
    message: message === "" ? null : message,
  });

  it("同じ要求は、最新だけが 100 ms 後に反映される", () => {
    const { fake, store } = setup();
    fake.emit("pythonJob", started("1"));
    fake.emit("pythonProgress", progress("1", 0.1, "a"));
    fake.emit("pythonProgress", progress("1", 0.2, "b"));
    fake.emit("pythonProgress", progress("1", 0.3, "c"));
    expect(store.jobs()[0]?.fraction).toBeNull();
    vi.advanceTimersByTime(PROGRESS_MS - 1);
    expect(store.jobs()[0]?.fraction).toBeNull();
    vi.advanceTimersByTime(1);
    expect(store.jobs()[0]).toMatchObject({ fraction: 0.3, message: "c" });
  });

  it("要求ごとに最新が残る。割合が無い進捗は null（不定）", () => {
    const { fake, store } = setup();
    fake.emit("pythonJob", started("1"));
    fake.emit("pythonJob", started("2"));
    fake.emit("pythonProgress", progress("1", 0.5));
    fake.emit("pythonProgress", progress("2", null, "準備中"));
    vi.advanceTimersByTime(PROGRESS_MS);
    const [a, b] = store.jobs();
    expect(a?.fraction).toBe(0.5);
    expect(b).toMatchObject({ fraction: null, message: "準備中" });
  });

  it("割合は 0〜1 に収める", () => {
    const { fake, store } = setup();
    fake.emit("pythonJob", started("1"));
    fake.emit("pythonProgress", progress("1", 7));
    vi.advanceTimersByTime(PROGRESS_MS);
    expect(store.jobs()[0]?.fraction).toBe(1);
  });

  it("完了したあとに保留の進捗が届いても、完了の行は戻らない", () => {
    const { fake, store } = setup();
    fake.emit("pythonJob", started("1"));
    fake.emit("pythonProgress", progress("1", 0.4));
    fake.emit("pythonJob", { ...started("1"), phase: "Finished" });
    vi.advanceTimersByTime(PROGRESS_MS * 2);
    expect(store.jobs()[0]).toMatchObject({ phase: "Finished" });
    expect(store.jobs()[0]?.fraction).not.toBe(0.4);
  });

  it("subscribe の通知は、進捗では 100 ms に 1 回", () => {
    const { fake, store } = setup();
    fake.emit("pythonJob", started("1"));
    const listener = vi.fn();
    store.subscribe(listener);
    for (let i = 1; i <= 20; i++) {
      fake.emit("pythonProgress", progress("1", i / 20));
    }
    expect(listener).not.toHaveBeenCalled();
    vi.advanceTimersByTime(PROGRESS_MS);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("WorkerRow: ワーカーの状態", () => {
  it("状態 7 種の表示（環境の構築中・起動中・待機中・処理中・異常終了・環境の失敗・無効）", () => {
    expect(workerDisplay("Syncing")).toBe("syncing");
    expect(workerDisplay("Starting")).toBe("starting");
    expect(workerDisplay("Ready")).toBe("idle");
    expect(workerDisplay("Busy")).toBe("busy");
    expect(workerDisplay("Crashed")).toBe("crashed");
    expect(workerDisplay("EnvFailed")).toBe("envFailed");
    expect(workerDisplay("Disabled")).toBe("disabled");
    // 起動していないもの・止めている途中は、待機中にまとめる
    expect(workerDisplay("Stopped")).toBe("idle");
    expect(workerDisplay("EnvMissing")).toBe("idle");
    expect(workerDisplay("Stopping")).toBe("idle");
  });

  it("refresh で python_state から行を作る", async () => {
    const { store } = setup({
      pythonState: async () => [
        status("b.ext", "Ready"),
        status("a.ext", "Crashed", {
          in_flight: 2,
          reason: { code: "crashed", detail_json: '{"exitCode":1}' },
        }),
      ],
    });
    await store.refresh();
    expect(store.workers()).toEqual([
      {
        extId: "a.ext",
        state: "Crashed",
        display: "crashed",
        reasonCode: "crashed",
        reasonDetail: '{"exitCode":1}',
        inFlight: 2,
      },
      {
        extId: "b.ext",
        state: "Ready",
        display: "idle",
        reasonCode: null,
        reasonDetail: null,
        inFlight: 0,
      },
    ]);
  });

  it("PythonStateEvent で、その拡張機能の行が更新・追加される", async () => {
    const { fake, store } = setup({
      pythonState: async () => [status("a.ext", "Ready")],
    });
    await store.refresh();
    fake.emit("pythonState", status("a.ext", "Busy", { in_flight: 1 }));
    fake.emit("pythonState", status("c.ext", "Syncing"));
    expect(store.workers().map((w) => [w.extId, w.display])).toEqual([
      ["a.ext", "busy"],
      ["c.ext", "syncing"],
    ]);
  });

  it("環境の構築中（Syncing）は、ジョブではなくワーカーの状態として出る", async () => {
    const { fake, store } = setup();
    fake.emit("pythonState", status("a.ext", "Syncing"));
    expect(store.workers()[0]?.display).toBe("syncing");
    expect(store.jobs()).toEqual([]);
  });

  it("python_state の失敗は error に残り、行は前のまま", async () => {
    const { store } = setup({
      pythonState: async () => {
        throw new Error("boom");
      },
    });
    await store.refresh();
    expect(store.error()).toBe("boom");
    expect(store.workers()).toEqual([]);
  });

  it("reset は、ワーカーの状態を消さない（アプリ全体の状態のため）", async () => {
    const { store } = setup({
      pythonState: async () => [status("a.ext", "Ready")],
    });
    await store.refresh();
    store.reset();
    expect(store.workers()).toHaveLength(1);
  });

  it("dispose で購読を外す", () => {
    const { fake, store } = setup();
    store.dispose();
    fake.emit("pythonJob", started("1"));
    expect(store.jobs()).toEqual([]);
  });
});

describe("bindJobStatus: ステータスバー", () => {
  it("status.jobs に実行中の件数、setProgress に割合の平均を出す", () => {
    const { fake, store } = setup();
    const statusStore = createStatusStore();
    const off = bindJobStatus(store, statusStore);
    fake.emit("pythonJob", started("1"));
    fake.emit("pythonJob", started("2"));
    expect(statusStore.state().jobs).toBe(2);
    expect(statusStore.state().progress).toBeNull();
    fake.emit("pythonProgress", {
      ext_id: "acme.tool",
      request_key: "1",
      fraction: 0.5,
      message: null,
    });
    vi.advanceTimersByTime(PROGRESS_MS);
    expect(statusStore.percent()).toBe(50);
    fake.emit("pythonJob", { ...started("1"), phase: "Finished" });
    fake.emit("pythonJob", { ...started("2"), phase: "Finished" });
    expect(statusStore.state()).toMatchObject({ jobs: 0, progress: null });
    off();
  });

  it("ジョブの進捗を出していないときは、ほかの進捗（走査）に触らない", () => {
    const { fake, store } = setup();
    const statusStore = createStatusStore();
    bindJobStatus(store, statusStore);
    statusStore.setProgress({ done: 3, total: 10 });
    fake.emit("pythonJob", started("1"));
    fake.emit("pythonJob", { ...started("1"), phase: "Finished" });
    expect(statusStore.state().progress).toEqual({ done: 3, total: 10 });
  });

  it("reset で件数が 0 に戻る", () => {
    const { fake, store } = setup();
    const statusStore = createStatusStore();
    bindJobStatus(store, statusStore);
    fake.emit("pythonJob", started("1"));
    store.reset();
    expect(statusStore.state().jobs).toBe(0);
  });
});

describe("JobStore: 書き出し・取り込みの行（kind: transfer）", () => {
  function fakeRunner() {
    let run: TransferRun | null = null;
    const listeners = new Set<() => void>();
    const cancel = vi.fn(async () => {});
    return {
      source: {
        current: () => run,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => void listeners.delete(listener);
        },
        cancel,
      },
      cancel,
      set(next: TransferRun | null) {
        run = next;
        for (const listener of [...listeners]) listener();
      },
    };
  }
  const makeRun = (over: Partial<TransferRun> = {}): TransferRun =>
    ({
      id: "run-1",
      kind: "export",
      porter: "acme.tool/csv",
      request: {
        porter: {
          key: "acme.tool/csv",
          extId: "acme.tool",
          title: "CSV\u0007",
          output: "file",
        },
      },
      phase: "running",
      fraction: null,
      message: undefined,
      startedAt: 5,
      ...over,
    }) as TransferRun;
  const make = (maxFinished?: number) => {
    const fake = createFakePort();
    const runner = fakeRunner();
    const store = createJobStore({
      port: fake.port,
      now: () => 1000,
      transfer: runner.source,
      ...(maxFinished === undefined ? {} : { maxFinished }),
    });
    return { fake, runner, store };
  };

  it("実行が始まると、kind: transfer の行が出る（形式名は浄化）。Python の行は kind: python", () => {
    const { fake, runner, store } = make();
    fake.emit("pythonJob", started("1"));
    runner.set(makeRun());
    const rows = store.jobs();
    expect(rows.map((j) => j.kind)).toEqual(["python", "transfer"]);
    expect(rows[1]).toMatchObject({
      extId: "acme.tool",
      requestKey: "run-1",
      method: "CSV",
      phase: "Started",
      fraction: null,
      message: null,
      cancelling: false,
    });
    expect(store.activeCount()).toBe(2);
  });

  it("進捗とメッセージが行に出る（まとめは実行側。ここでは遅らせない）", () => {
    const { runner, store } = make();
    runner.set(makeRun());
    runner.set(makeRun({ fraction: 0.4, message: "half" }));
    expect(store.jobs()[0]).toMatchObject({ fraction: 0.4, message: "half" });
  });

  it("キャンセル中は cancelling。キャンセルは実行側へ渡る（Python の port は呼ばない）", async () => {
    const { fake, runner, store } = make();
    runner.set(makeRun());
    await store.cancelTransfer();
    expect(runner.cancel).toHaveBeenCalledTimes(1);
    runner.set(makeRun({ phase: "cancelling" }));
    expect(store.jobs()[0]).toMatchObject({
      phase: "Started",
      cancelling: true,
    });
    expect(fake.calls.filter((c) => c.name === "cancelJob")).toEqual([]);
  });

  it("取り込み中は、編集できない理由の印（editBlocked）。書き出しは付かない", () => {
    const { runner, store } = make();
    runner.set(makeRun({ kind: "import" }));
    expect(store.jobs()[0]?.editBlocked).toBe(true);
    runner.set(makeRun({ id: "run-1", kind: "import", phase: "done" }));
    expect(store.jobs()[0]?.editBlocked).toBe(false);
    runner.set(makeRun({ id: "run-2", kind: "export" }));
    expect(store.jobs().at(-1)?.editBlocked).toBe(false);
  });

  it("終わると、done は Finished、cancelled は Cancelled、failed と aborted は Failed。aborted は印が付く", () => {
    const { runner, store } = make();
    const phases = [
      ["done", "Finished", false],
      ["cancelled", "Cancelled", false],
      ["failed", "Failed", false],
      ["aborted", "Failed", true],
    ] as const;
    phases.forEach(([phase, expected, aborted], i) => {
      runner.set(makeRun({ id: `run-${i}`, phase }));
      expect(store.jobs().at(-1)).toMatchObject({ phase: expected, aborted });
    });
    expect(store.activeCount()).toBe(0);
  });

  it("完了済みの件数は上限まで（古いものから捨てる）。実行中は捨てない", () => {
    const { runner, store } = make(2);
    for (let i = 0; i < 4; i += 1) {
      runner.set(makeRun({ id: `run-${i}`, phase: "done" }));
    }
    runner.set(makeRun({ id: "run-live", phase: "running" }));
    expect(store.jobs().map((j) => j.requestKey)).toEqual([
      "run-2",
      "run-3",
      "run-live",
    ]);
  });

  it("transfer の進捗は、Python のステータスバーの進捗に混ぜない。件数には数える", () => {
    const { runner, store } = make();
    const statusStore = createStatusStore();
    bindJobStatus(store, statusStore);
    runner.set(makeRun({ fraction: 0.5 }));
    expect(statusStore.state().jobs).toBe(1);
    expect(statusStore.state().progress).toBeNull();
  });

  it("reset で、終わった行は消える。実行中の行は残る", () => {
    const { runner, store } = make();
    runner.set(makeRun({ id: "old", phase: "done" }));
    runner.set(makeRun({ id: "live" }));
    store.reset();
    expect(store.jobs().map((j) => j.requestKey)).toEqual(["live"]);
  });
});
