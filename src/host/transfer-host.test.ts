// 登録された `ExporterImpl`・`ImporterImpl` を、裏の枠へ呼ぶ（T021。`src/host/transfer-host.ts`）。
// `signal`・`progress`・`writeFile`・`readFile` は、枠の中（`packages/frame-runtime`）で組み立てる。ここでは、ホスト側の呼び方を確かめる。
// 型・名前は、`item-source-host.ts`（`createItemLister`）に倣う仮のもの。実装が入るまでは、モジュールが無く、typecheck は通らない。
import { describe, expect, it, vi } from "vitest";
import { ChannelError } from "./channel";
import { createTransferHost, type TransferHostDeps } from "./transfer-host";

const EXT = "com.example.a";
const SESSION = "session-1";

interface FakeFrame {
  call: ReturnType<typeof vi.fn<(m: string, a: unknown) => Promise<unknown>>>;
}

function setup(overrides: Partial<TransferHostDeps> = {}) {
  const frame: FakeFrame = {
    call: vi.fn(async () => ({ written: 3, skipped: [] })),
  };
  const activate = vi.fn(
    async (_id: string, _options: { explicit: boolean }) => {},
  );
  const background = vi.fn(async (_id: string) => frame);
  const onProgress = vi.fn();
  const host = createTransferHost({
    activate,
    background,
    ...overrides,
  });
  return { host, frame, activate, background, onProgress };
}

const exportRequest = (signal: AbortSignal, onProgress = vi.fn()) => ({
  extId: EXT,
  localId: "csv",
  session: SESSION,
  assetIds: ["a1", "a2"],
  labelIds: null as string[] | null,
  /** 表示用の文字列。書き込みには使えない。 */
  destination: "/Users/me/out.csv",
  options: { pretty: true },
  signal,
  onProgress,
});

const importRequest = (signal: AbortSignal, onProgress = vi.fn()) => ({
  extId: EXT,
  localId: "csv",
  session: SESSION,
  source: "/Users/me/in.csv",
  options: {},
  signal,
  onProgress,
});

describe("起動（FR-023 の前提。research.md R8）", () => {
  it("実行の直前に、その拡張機能だけを explicit つきで起動する（制限モードでも通る）", async () => {
    const { host, activate, background } = setup();
    await host.runExport(exportRequest(new AbortController().signal));
    expect(activate).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledWith(EXT, { explicit: true });
    expect(background).toHaveBeenCalledWith(EXT);
    // 起動が、枠の呼び出しより先
    expect(activate.mock.invocationCallOrder[0]).toBeLessThan(
      background.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("同じ onExport を宣言した他の拡張機能は起こさない（イベントでの一括の起動はしない）", async () => {
    const trigger = vi.fn(async () => {});
    const { host, activate } = setup({
      trigger,
      // 取り込みの結果の形を返す枠（既定の枠は書き出しの結果を返す）
      background: async () => ({
        call: async () => ({ created: 0, skipped: [] }),
      }),
    } as Partial<TransferHostDeps>);
    await host.runImport(importRequest(new AbortController().signal));
    expect(trigger).not.toHaveBeenCalled();
    expect(activate.mock.calls.map((c) => c[0])).toEqual([EXT]);
  });

  it("枠が作れなければ、failed で返す。呼び出しは起きない", async () => {
    const { host } = setup({ background: async () => undefined });
    await expect(
      host.runExport(exportRequest(new AbortController().signal)),
    ).rejects.toMatchObject({ kind: "failed" });
  });
});

describe("書き出し", () => {
  it("枠へ invoke で export を呼び、ExportContext の素を渡す。結果を返す", async () => {
    const { host, frame } = setup();
    const controller = new AbortController();
    const result = await host.runExport(exportRequest(controller.signal));
    expect(result).toEqual({ written: 3, skipped: [] });
    expect(frame.call).toHaveBeenCalledWith(
      "invoke",
      expect.objectContaining({
        kind: "exporters",
        localId: "csv",
        member: "export",
        args: [
          {
            assetIds: ["a1", "a2"],
            labelIds: null,
            destination: "/Users/me/out.csv",
            options: { pretty: true },
            session: SESSION,
          },
        ],
        withSignal: expect.any(String),
      }),
      // 長くかかってよい呼び出し（既定の 30 秒の `Timeout` を使わない）
      { timeoutMs: null },
    );
  });

  it("枠へ渡す素には、signal・progress・writeFile・関数を含めない（枠の中で組み立てる）", async () => {
    const { host, frame } = setup();
    await host.runExport(exportRequest(new AbortController().signal));
    const call = frame.call.mock.calls.find(([m]) => m === "invoke");
    const payload = call?.[1] as
      | { args: Record<string, unknown>[] }
      | undefined;
    const context = payload?.args[0];
    expect(Object.keys(context ?? {}).sort()).toEqual([
      "assetIds",
      "destination",
      "labelIds",
      "options",
      "session",
    ]);
  });

  it("中断すると、枠へ abort を伝える。拡張機能が止まったら、AbortError で返す", async () => {
    const calls: Array<[string, unknown]> = [];
    let stop: () => void = () => {};
    const { host } = setup({
      background: async () => ({
        call: (m: string, a: unknown) => {
          calls.push([m, a]);
          if (m === "invoke")
            return new Promise((_, reject) => {
              stop = () => reject(new ChannelError("Internal", "AbortError"));
            });
          return Promise.resolve(null);
        },
      }),
    });
    const controller = new AbortController();
    const promise = host.runExport(exportRequest(controller.signal));
    const settled = vi.fn();
    promise.then(settled, settled);
    await new Promise((r) => setTimeout(r, 0));
    controller.abort();
    await new Promise((r) => setTimeout(r, 0));
    const invoke = calls.find(([m]) => m === "invoke")?.[1] as {
      withSignal: string;
    };
    expect(calls).toContainEqual(["abort", { token: invoke.withSignal }]);
    // 拡張機能が止まるまでは、返さない（応じないものの打ち切りは、呼び出し側が `terminate` で行う）
    expect(settled).not.toHaveBeenCalled();
    stop();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
  });

  it("中断したあとに結果が返っても、AbortError で返す（取り消した実行の結果は使わない）", async () => {
    let finish: (v: unknown) => void = () => {};
    const { host } = setup({
      background: async () => ({
        call: (m: string) =>
          m === "invoke"
            ? new Promise((resolve) => {
                finish = resolve;
              })
            : Promise.resolve(null),
      }),
    });
    const controller = new AbortController();
    const promise = host.runExport(exportRequest(controller.signal));
    await new Promise((r) => setTimeout(r, 0));
    controller.abort();
    finish({ written: 1, skipped: [] });
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
  });

  it("terminate は、その拡張機能の裏の枠を作り直し、応じない実行を unresponsive で終える", async () => {
    const recreate = vi.fn(async (_id: string) => {});
    const { host } = setup({
      recreateFrame: recreate,
      background: async () => ({
        call: (m: string) =>
          m === "invoke" ? new Promise(() => {}) : Promise.resolve(null),
      }),
    });
    const controller = new AbortController();
    const promise = host.runExport(exportRequest(controller.signal));
    const caught = promise.then(
      () => null,
      (e: unknown) => e,
    );
    await new Promise((r) => setTimeout(r, 0));
    controller.abort();
    await host.terminate(EXT);
    expect(recreate).toHaveBeenCalledWith(EXT);
    expect(await caught).toMatchObject({ kind: "unresponsive" });
  });

  it("terminate は、ほかの拡張機能の実行には触れない", async () => {
    const recreate = vi.fn(async (_id: string) => {});
    const { host } = setup({ recreateFrame: recreate });
    await host.terminate("com.example.other");
    expect(recreate).toHaveBeenCalledWith("com.example.other");
    // 実行中でなくても失敗しない
    await expect(host.terminate(EXT)).resolves.toBeUndefined();
  });

  it("拡張機能の例外は隔離され、failed（理由の文つき）で返る。ホストは落ちない", async () => {
    const { host } = setup({
      background: async () => ({
        call: async () => {
          throw new ChannelError("Internal", "boom");
        },
      }),
    });
    await expect(
      host.runExport(exportRequest(new AbortController().signal)),
    ).rejects.toMatchObject({
      kind: "failed",
      message: expect.stringContaining("boom"),
    });
  });

  it("形の合わない結果（written が数でない・skipped が配列でない）は failed", async () => {
    for (const value of [
      null,
      { written: "3", skipped: [] },
      { written: 1, skipped: "x" },
    ]) {
      const { host } = setup({
        background: async () => ({ call: async () => value }),
      });
      await expect(
        host.runExport(exportRequest(new AbortController().signal)),
      ).rejects.toMatchObject({ kind: "failed" });
    }
  });
});

describe("取り込み", () => {
  it("枠へ invoke で import を呼び、結果を返す", async () => {
    const { host } = setup({
      background: async () => ({
        call: vi.fn(async () => ({
          created: 5,
          skipped: [{ reason: "x", count: 1 }],
        })),
      }),
    });
    const result = await host.runImport(
      importRequest(new AbortController().signal),
    );
    expect(result).toEqual({
      created: 5,
      skipped: [{ reason: "x", count: 1 }],
    });
  });

  it("invoke の kind は importers、member は import", async () => {
    const call = vi.fn(async () => ({ created: 0, skipped: [] }));
    const { host } = setup({ background: async () => ({ call }) });
    await host.runImport(importRequest(new AbortController().signal));
    expect(call).toHaveBeenCalledWith(
      "invoke",
      expect.objectContaining({
        kind: "importers",
        localId: "csv",
        member: "import",
        args: [{ source: "/Users/me/in.csv", options: {}, session: SESSION }],
      }),
      // 長くかかってよい呼び出し（既定の 30 秒の `Timeout` を使わない）
      { timeoutMs: null },
    );
  });

  it("拡張機能の例外は隔離され、failed で返る", async () => {
    const { host } = setup({
      background: async () => ({
        call: async () => {
          throw new Error("crash");
        },
      }),
    });
    await expect(
      host.runImport(importRequest(new AbortController().signal)),
    ).rejects.toMatchObject({ kind: "failed" });
  });
});

describe("進捗", () => {
  it("枠からの進捗の報告を、onProgress へ渡す（割合は 0〜1 に収め、文は sanitizeText を通す）", async () => {
    const onProgress = vi.fn();
    const { host } = setup();
    host.deliverProgress(SESSION, { fraction: 2, message: "ok\u0007<b>" });
    host.deliverProgress(SESSION, { fraction: -1 });
    // 実行中でなければ、無視する
    expect(onProgress).not.toHaveBeenCalled();
    const running = host.runExport(
      exportRequest(new AbortController().signal, onProgress),
    );
    host.deliverProgress(SESSION, { fraction: 2, message: "ok\u0007<b>" });
    host.deliverProgress(SESSION, { fraction: -1 });
    host.deliverProgress(SESSION, { message: "no fraction" });
    await running;
    expect(onProgress.mock.calls).toEqual([
      [1, "ok<b>"],
      [0, undefined],
      [null, "no fraction"],
    ]);
  });
});

describe("進捗の間引き（1 秒に 20 回まで）", () => {
  it("同じ 1 秒のうちに 21 回目からは捨てる。1 秒たてば、また受ける", async () => {
    let clock = 10_000;
    const onProgress = vi.fn();
    const { host } = setup({ now: () => clock } as Partial<TransferHostDeps>);
    const running = host.runExport(
      exportRequest(new AbortController().signal, onProgress),
    );
    for (let i = 0; i < 30; i += 1) {
      host.deliverProgress(SESSION, { fraction: i / 100 });
      clock += 10; // 30 回で 300 ms
    }
    expect(onProgress).toHaveBeenCalledTimes(20);
    clock += 1_000;
    host.deliverProgress(SESSION, { fraction: 0.9, message: "later" });
    expect(onProgress).toHaveBeenCalledTimes(21);
    expect(onProgress).toHaveBeenLastCalledWith(0.9, "later");
    await running;
  });

  it("間引いても、実行が終わるまでの報告は壊れない（完了の 1.0 は、実行の終わりで表す）", async () => {
    const clock = 0;
    const onProgress = vi.fn();
    const { host } = setup({ now: () => clock } as Partial<TransferHostDeps>);
    const running = host.runExport(
      exportRequest(new AbortController().signal, onProgress),
    );
    for (let i = 0; i < 100; i += 1)
      host.deliverProgress(SESSION, { fraction: 0.5 });
    await running;
    expect(onProgress.mock.calls.length).toBeLessThanOrEqual(20);
  });
});

describe("取り込みの作業場への振り分け（T041）", () => {
  const staging = () => ({
    begin: vi.fn(),
    finish: vi.fn(async () => {}),
    discard: vi.fn(),
  });
  const withStage = (signal: AbortSignal) => ({
    ...importRequest(signal),
    stage: "stage-1",
  });

  it("stage があれば、実行の前に振り分けを始め、成功したら送り切る", async () => {
    const s = staging();
    const { host } = setup({
      staging: s,
      background: async () => ({
        call: vi.fn(async () => ({ created: 1, skipped: [] })),
      }),
    });
    await host.runImport(withStage(new AbortController().signal));
    expect(s.begin).toHaveBeenCalledWith(EXT, "stage-1");
    expect(s.finish).toHaveBeenCalledWith(EXT);
    expect(s.discard).not.toHaveBeenCalled();
  });

  it("拡張機能の失敗・送り切れない失敗では、捨てる", async () => {
    const s = staging();
    const failing = setup({
      staging: s,
      background: async () => ({
        call: vi.fn(async () => {
          throw new ChannelError("Internal", "boom");
        }),
      }),
    });
    await expect(
      failing.host.runImport(withStage(new AbortController().signal)),
    ).rejects.toBeDefined();
    expect(s.discard).toHaveBeenCalledWith(EXT);

    const s2 = staging();
    s2.finish.mockRejectedValueOnce(new Error("limit"));
    const { host } = setup({
      staging: s2,
      background: async () => ({
        call: vi.fn(async () => ({ created: 1, skipped: [] })),
      }),
    });
    await expect(
      host.runImport(withStage(new AbortController().signal)),
    ).rejects.toThrow("limit");
    expect(s2.discard).toHaveBeenCalledWith(EXT);
  });

  it("stage が無ければ、振り分けない", async () => {
    const s = staging();
    const { host } = setup({
      staging: s,
      background: async () => ({
        call: vi.fn(async () => ({ created: 0, skipped: [] })),
      }),
    });
    await host.runImport(importRequest(new AbortController().signal));
    expect(s.begin).not.toHaveBeenCalled();
  });
});
