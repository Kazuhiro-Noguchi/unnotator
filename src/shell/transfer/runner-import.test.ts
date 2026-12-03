// 実行（`TransferRunner`）の試験: 取り込みの経路（T034。data-model.md の TransferRun・RunReport、FR-030・FR-033）。
// あわせて、編集の抑止の文脈キー `transferRunning`（T043 の `lock.ts`）を確かめる。
import { describe, expect, it, vi } from "vitest";
import { bindTransferLock } from "./lock";
import { createFakeTransferPort } from "./port-fake";
import {
  createTransferRunner,
  type ImportRunRequest,
  type TransferRunHost,
  type TransferRunPhase,
} from "./runner";

const EXT = "com.example.a";

const request = (extra: Partial<ImportRunRequest> = {}): ImportRunRequest => ({
  porter: { key: `${EXT}/csv`, extId: EXT, title: "CSV", input: "file" },
  location: "/in/data.csv",
  options: { header: true },
  ...extra,
});

const changeSet = {
  seq: 3,
  origin: "apply" as const,
  changes: [],
  asset_ids: [],
};

function setup(
  options: {
    host?: Partial<TransferRunHost>;
    port?: Parameters<typeof createFakeTransferPort>[0];
  } = {},
) {
  const fake = createFakeTransferPort({
    importStageBegin: async () => ({ stage: "stage-1" }),
    importOpen: async () => ({ session: "imp-1", entries: ["data.csv"] }),
    importStageCommit: async () => changeSet,
    ...options.port,
  });
  const host: TransferRunHost = {
    runExport: vi.fn(async () => ({ written: 0, skipped: [] })),
    runImport: vi.fn(async () => ({ created: 4, skipped: [] })),
    ...options.host,
  };
  let clock = 1000;
  const runner = createTransferRunner({
    port: fake.port,
    host,
    now: () => clock++,
  });
  const phases: TransferRunPhase[] = [];
  runner.subscribe(() => {
    const phase = runner.current()?.phase;
    if (phase !== undefined && phases.at(-1) !== phase) phases.push(phase);
  });
  const names = () => fake.calls.map((c) => c.name);
  return { ...fake, host, runner, phases, names };
}

describe("取り込みの成功", () => {
  it("作業場 → import_open → 枠で import → import_stage_commit の順に呼び、完了の件数を返す", async () => {
    const t = setup({
      host: {
        runImport: vi.fn(async () => ({
          created: 4,
          skipped: [
            { reason: "unsupported", count: 1 },
            { reason: "unsupported", count: 2 },
          ],
        })),
      },
    });
    const report = await t.runner.startImport(request());
    expect(t.names()).toEqual([
      "importStageBegin",
      "importOpen",
      "importStageCommit",
      "importClose",
    ]);
    expect(t.calls[0]?.args).toEqual([EXT, "CSV"]);
    expect(t.calls[1]?.args).toEqual([EXT, "csv", "/in/data.csv", "file"]);
    expect(t.host.runImport).toHaveBeenCalledWith(
      expect.objectContaining({
        extId: EXT,
        localId: "csv",
        session: "imp-1",
        stage: "stage-1",
        source: "/in/data.csv",
        options: { header: true },
      }),
    );
    expect(t.calls[2]?.args).toEqual(["stage-1"]);
    expect(t.calls[3]?.args).toEqual([EXT, "imp-1"]);
    expect(report).toEqual({
      outcome: "done",
      count: 4,
      skipped: [{ reason: "unsupported", count: 3 }],
    });
    expect(t.phases).toEqual(["preparing", "running", "finalizing", "done"]);
    expect(t.runner.current()?.kind).toBe("import");
    expect(t.runner.isActive()).toBe(false);
    // 成功のときは、abort を呼ばない
    expect(t.names()).not.toContain("importStageAbort");
  });
});

describe("失敗・キャンセル・例外・停止では作業場を捨てる（FR-030）", () => {
  it("枠の中（拡張機能）の失敗: commit せず、finally で abort。理由は extension_failed", async () => {
    const t = setup({
      host: {
        runImport: vi.fn(async () => {
          throw new Error("parse error at line 3");
        }),
      },
    });
    const report = await t.runner.startImport(request());
    expect(report.outcome).toBe("failed");
    expect(report.failure?.code).toBe("extension_failed");
    expect(report.failure?.message).toContain("parse error");
    expect(t.names()).toEqual([
      "importStageBegin",
      "importOpen",
      "importStageAbort",
      "importClose",
    ]);
    expect(t.calls[2]?.args).toEqual(["stage-1"]);
    expect(t.phases.at(-1)).toBe("failed");
  });

  it("拡張機能が止まった（枠が無くなった）ときも、abort して失敗にする", async () => {
    const t = setup({
      host: {
        runImport: vi.fn(async () => {
          throw Object.assign(new Error("no frame"), {
            name: "TransferHostError",
          });
        }),
      },
    });
    const report = await t.runner.startImport(request());
    expect(report.outcome).toBe("failed");
    expect(t.names()).toContain("importStageAbort");
    expect(t.names()).not.toContain("importStageCommit");
  });

  it("import_open の失敗（範囲外など）: 枠を呼ばず、abort。IPC の理由コードを返す", async () => {
    const t = setup({
      port: {
        importOpen: async () => {
          throw {
            kind: "invalid",
            message: JSON.stringify({
              message: "not allowed",
              reason: "path_rejected:absolute",
            }),
          };
        },
      },
    });
    const report = await t.runner.startImport(request());
    expect(report.failure?.code).toBe("path_rejected:absolute");
    expect(t.host.runImport).not.toHaveBeenCalled();
    expect(t.names()).toEqual([
      "importStageBegin",
      "importOpen",
      "importStageAbort",
    ]);
  });

  it("import_stage_begin の失敗（取り込み中・編集中）: 作業場が無いので abort しない", async () => {
    const t = setup({
      port: {
        importStageBegin: async () => {
          throw {
            kind: "busy",
            message: JSON.stringify({
              message: "busy",
              reason: "import_in_progress",
            }),
          };
        },
      },
    });
    const report = await t.runner.startImport(request());
    expect(report.failure?.code).toBe("import_in_progress");
    expect(t.names()).toEqual(["importStageBegin"]);
  });

  it("import_stage_commit の失敗: 失敗として返し、abort も呼ぶ（冪等）。DB は変わらない", async () => {
    const t = setup({
      port: {
        importStageCommit: async () => {
          throw {
            kind: "invalid",
            message: JSON.stringify({ message: "bad", reason: "invalid" }),
          };
        },
      },
    });
    const report = await t.runner.startImport(request());
    expect(report.outcome).toBe("failed");
    expect(t.names()).toContain("importStageAbort");
    expect(t.names().at(-1)).toBe("importClose");
  });

  it("abort の失敗は、元の失敗を隠さない", async () => {
    const t = setup({
      host: {
        runImport: vi.fn(async () => {
          throw new Error("boom");
        }),
      },
      port: {
        importStageAbort: async () => {
          throw new Error("abort failed");
        },
        importClose: async () => {
          throw new Error("close failed");
        },
      },
    });
    const report = await t.runner.startImport(request());
    expect(report.failure?.message).toContain("boom");
    expect(t.names()).toContain("importClose");
  });

  it("キャンセル: cancel() で枠へ中断が届き、commit せず abort。Cancelling → Cancelled", async () => {
    let signal: AbortSignal | undefined;
    const t = setup({
      host: {
        runImport: vi.fn(
          (r: { signal: AbortSignal }) =>
            new Promise<never>((_, reject) => {
              signal = r.signal;
              r.signal.addEventListener("abort", () =>
                reject(new DOMException("aborted", "AbortError")),
              );
            }),
        ),
      },
    });
    const running = t.runner.startImport(request());
    await vi.waitFor(() => expect(signal).toBeDefined());
    const cancelled = t.runner.cancel();
    expect(t.runner.current()?.phase).toBe("cancelling");
    const report = await running;
    await cancelled;
    expect(signal?.aborted).toBe(true);
    expect(report).toEqual({ outcome: "cancelled", count: 0, skipped: [] });
    expect(t.phases).toEqual([
      "preparing",
      "running",
      "cancelling",
      "cancelled",
    ]);
    expect(t.names()).toEqual([
      "importStageBegin",
      "importOpen",
      "importStageAbort",
      "importClose",
    ]);
  });

  it("実行していないときの cancel() は、何もしない", async () => {
    const t = setup();
    await expect(t.runner.cancel()).resolves.toBeUndefined();
  });
});

describe("同時に 1 つ（FR-023）", () => {
  it("取り込みの実行中は、取り込みも書き出しも busy で拒否する", async () => {
    let release: (() => void) | undefined;
    const t = setup({
      host: {
        runImport: vi.fn(
          () =>
            new Promise<{ created: number; skipped: [] }>((resolve) => {
              release = () => resolve({ created: 1, skipped: [] });
            }),
        ),
      },
    });
    const first = t.runner.startImport(request());
    await vi.waitFor(() => expect(release).toBeDefined());
    await expect(t.runner.startImport(request())).rejects.toMatchObject({
      code: "busy",
    });
    await expect(
      t.runner.startExport({
        porter: { key: `${EXT}/x`, extId: EXT, title: "X", output: "file" },
        scope: { assets: "all", labelIds: null },
        location: "/out",
        options: {},
        overwriteConfirmed: false,
      }),
    ).rejects.toMatchObject({ code: "busy" });
    release?.();
    expect((await first).outcome).toBe("done");
  });
});

describe("transferRunning の文脈キー（T043）", () => {
  function bind(t: ReturnType<typeof setup>) {
    const values = new Map<string, unknown>();
    const off = bindTransferLock({
      ctx: { set: (key, value) => void values.set(key, value) },
      runner: t.runner,
      port: t.port,
    });
    return { values, off };
  }

  it("取り込みの実行中だけ true。終わる（成功・失敗）と false に戻る", async () => {
    let release: (() => void) | undefined;
    const t = setup({
      host: {
        runImport: vi.fn(
          () =>
            new Promise<{ created: number; skipped: [] }>((resolve) => {
              release = () => resolve({ created: 1, skipped: [] });
            }),
        ),
      },
    });
    const { values } = bind(t);
    expect(values.get("transferRunning")).toBe(false);
    const running = t.runner.startImport(request());
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(values.get("transferRunning")).toBe(true);
    release?.();
    await running;
    expect(values.get("transferRunning")).toBe(false);
  });

  it("書き出しの実行中は、編集を止めない（false のまま）", async () => {
    let release: (() => void) | undefined;
    const t = setup({
      host: {
        runExport: vi.fn(
          () =>
            new Promise<{ written: number; skipped: [] }>((resolve) => {
              release = () => resolve({ written: 1, skipped: [] });
            }),
        ),
      },
      port: {
        resolveScope: async () => ({ asset_ids: ["a1"], truncated: false }),
      },
    });
    const { values } = bind(t);
    const running = t.runner.startExport({
      porter: { key: `${EXT}/x`, extId: EXT, title: "X", output: "file" },
      scope: { assets: "all", labelIds: null },
      location: "/out",
      options: {},
      overwriteConfirmed: false,
    });
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(values.get("transferRunning")).toBe(false);
    release?.();
    await running;
  });

  it("transfer://lock の変化にも従う（画面が知らない取り込みの抑止）", () => {
    const t = setup();
    const { values, off } = bind(t);
    t.emit({ locked: true, owner: EXT });
    expect(values.get("transferRunning")).toBe(true);
    t.emit({ locked: false, owner: null });
    expect(values.get("transferRunning")).toBe(false);
    off();
    t.emit({ locked: true, owner: EXT });
    expect(values.get("transferRunning")).toBe(false);
  });
});
