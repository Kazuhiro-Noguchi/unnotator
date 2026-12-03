// 実行（`TransferRunner`）の試験: 書き出しの経路（T022。data-model.md の TransferRun.phase・RunReport、FR-023）。
import { describe, expect, it, vi } from "vitest";
import { createFakeTransferPort } from "./port-fake";
import {
  createTransferRunner,
  type ExportRunRequest,
  type TransferRunHost,
  type TransferRunPhase,
} from "./runner";

const request = (extra: Partial<ExportRunRequest> = {}): ExportRunRequest => ({
  porter: {
    key: "com.example.a/csv",
    extId: "com.example.a",
    title: "CSV",
    output: "file",
  },
  scope: { assets: "all", labelIds: null },
  location: "/out/result.csv",
  options: { pretty: true },
  overwriteConfirmed: false,
  ...extra,
});

function setup(
  options: {
    host?: Partial<TransferRunHost>;
    port?: Parameters<typeof createFakeTransferPort>[0];
    /** 進捗のまとめの間隔（既定の 100 ms は、runner-cancel.test.ts で確かめる）。 */
    progressMs?: number;
  } = {},
) {
  const fake = createFakeTransferPort({
    resolveScope: async () => ({ asset_ids: ["a1", "a2"], truncated: false }),
    ...options.port,
  });
  const host: TransferRunHost = {
    runExport: vi.fn(async () => ({ written: 2, skipped: [] })),
    runImport: vi.fn(async () => ({ created: 0, skipped: [] })),
    ...options.host,
  };
  let clock = 1000;
  const runner = createTransferRunner({
    port: fake.port,
    host,
    now: () => clock++,
    ...(options.progressMs === undefined
      ? {}
      : { progressMs: options.progressMs }),
  });
  const phases: TransferRunPhase[] = [];
  runner.subscribe(() => {
    const phase = runner.current()?.phase;
    if (phase !== undefined && phases.at(-1) !== phase) phases.push(phase);
  });
  return { ...fake, host, runner, phases };
}

describe("書き出しの成功", () => {
  it("Preparing → Running → Finalizing → Done の順に進み、RunReport を返す", async () => {
    const t = setup();
    const report = await t.runner.startExport(request());
    expect(t.phases).toEqual(["preparing", "running", "finalizing", "done"]);
    expect(report).toEqual({ outcome: "done", count: 2, skipped: [] });
    expect(t.runner.current()?.report).toEqual(report);
    expect(t.runner.isActive()).toBe(false);
  });

  it("対象の解決 → export_open → 枠で export → export_finish の順に呼ぶ", async () => {
    const t = setup();
    await t.runner.startExport(
      request({
        scope: { assets: { selected: ["a1"] }, labelIds: ["l1"] },
        overwriteConfirmed: true,
      }),
    );
    expect(t.calls.map((c) => c.name)).toEqual([
      "resolveScope",
      "exportOpen",
      "exportFinish",
    ]);
    expect(t.calls[0]?.args).toEqual([
      { assets: { selected: ["a1"] }, labelIds: ["l1"] },
    ]);
    // 拡張機能 ID・porter の局所名・出力先・形・上書きの確認済み
    expect(t.calls[1]?.args).toEqual([
      "com.example.a",
      "csv",
      "/out/result.csv",
      "file",
      true,
    ]);
    expect(t.calls[2]?.args).toEqual(["com.example.a", "exp-1"]);
    expect(t.host.runExport).toHaveBeenCalledWith(
      expect.objectContaining({
        extId: "com.example.a",
        localId: "csv",
        session: "exp-1",
        assetIds: ["a1", "a2"],
        labelIds: ["l1"],
        destination: "/out/result.csv",
        options: { pretty: true },
      }),
    );
  });

  it("スキップは、理由ごとの件数にまとめ、理由は浄化する", async () => {
    const t = setup({
      host: {
        runExport: async () => ({
          written: 5,
          skipped: [
            { reason: "unsupported", count: 2 },
            { reason: "bro\u0000ken", count: 1 },
            { reason: "unsupported", count: 3 },
          ],
        }),
      },
    });
    const report = await t.runner.startExport(request());
    expect(report.skipped).toEqual([
      { reason: "unsupported", count: 5 },
      { reason: "broken", count: 1 },
    ]);
  });

  it("進捗は 0〜1 に収め、文は浄化する。分からなければ null（不定）", async () => {
    const seen: {
      fraction: number | null | undefined;
      message: string | undefined;
    }[] = [];
    const t = setup({
      progressMs: 0,
      host: {
        runExport: async (req) => {
          req.onProgress(0.5, "half\u0007way");
          seen.push({
            fraction: t.runner.current()?.fraction,
            message: t.runner.current()?.message,
          });
          req.onProgress(null, undefined);
          seen.push({
            fraction: t.runner.current()?.fraction,
            message: t.runner.current()?.message,
          });
          return { written: 0, skipped: [] };
        },
      },
    });
    await t.runner.startExport(request());
    expect(seen).toEqual([
      { fraction: 0.5, message: "halfway" },
      { fraction: null, message: undefined },
    ]);
  });

  it("開始・終了の時刻を持つ", async () => {
    const t = setup();
    await t.runner.startExport(request());
    const run = t.runner.current();
    expect(run?.startedAt).toBe(1000);
    expect(run?.finishedAt).toBeGreaterThan(1000);
    expect(run?.kind).toBe("export");
    expect(run?.porter).toBe("com.example.a/csv");
  });
});

describe("書き出しの失敗（DB・出力先は変わらない）", () => {
  it("枠の例外は failed。export_abort を呼び、export_finish は呼ばない", async () => {
    const t = setup({
      host: {
        runExport: async () => {
          throw new Error("boom");
        },
      },
    });
    const report = await t.runner.startExport(request());
    expect(report.outcome).toBe("failed");
    expect(report.failure).toMatchObject({
      code: "extension_failed",
      message: "boom",
    });
    expect(t.runner.current()?.phase).toBe("failed");
    const names = t.calls.map((c) => c.name);
    expect(names).toContain("exportAbort");
    expect(names).not.toContain("exportFinish");
    expect(t.runner.isActive()).toBe(false);
  });

  it("失敗の文は浄化する（拡張機能の文字）", async () => {
    const t = setup({
      host: {
        runExport: async () => {
          throw new Error("<b>bad</b>‮");
        },
      },
    });
    const report = await t.runner.startExport(request());
    expect(report.failure?.message).toBe("<b>bad</b>");
  });

  it("export_open の失敗は、理由コードつきの failed。枠は呼ばず、abort も要らない", async () => {
    const t = setup({
      port: {
        exportOpen: async () => {
          throw {
            kind: "Internal",
            message: JSON.stringify({ message: "exists", reason: "exists" }),
          };
        },
      },
    });
    const report = await t.runner.startExport(request());
    expect(report.outcome).toBe("failed");
    expect(report.failure?.code).toBe("exists");
    expect(t.host.runExport).not.toHaveBeenCalled();
    expect(t.calls.map((c) => c.name)).not.toContain("exportAbort");
  });

  it("対象が 0 件なら、export_open の前に失敗する", async () => {
    const t = setup({
      port: { resolveScope: async () => ({ asset_ids: [], truncated: false }) },
    });
    const report = await t.runner.startExport(request());
    expect(report.failure?.code).toBe("empty_scope");
    expect(t.calls.map((c) => c.name)).toEqual(["resolveScope"]);
  });

  it("export_finish の失敗は failed（理由コードを引き継ぐ）。一時の場所の後始末のため abort も呼ぶ", async () => {
    const t = setup({
      port: {
        exportFinish: async () => {
          throw {
            kind: "Internal",
            message: JSON.stringify({ message: "x", reason: "size_limit" }),
          };
        },
      },
    });
    const report = await t.runner.startExport(request());
    expect(report.outcome).toBe("failed");
    expect(report.failure?.code).toBe("size_limit");
    expect(t.calls.map((c) => c.name)).toContain("exportAbort");
  });

  it("中断（AbortError）は cancelled。abort を呼ぶ", async () => {
    const t = setup({
      host: {
        runExport: async () => {
          throw new DOMException("aborted", "AbortError");
        },
      },
    });
    const report = await t.runner.startExport(request());
    expect(report.outcome).toBe("cancelled");
    expect(t.runner.current()?.phase).toBe("cancelled");
    expect(t.calls.map((c) => c.name)).toContain("exportAbort");
  });
});

describe("同時に 1 つ（FR-023）", () => {
  it("実行中に別の実行を始めると、busy で拒否する。終われば始められる", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = setup({
      host: {
        runExport: async () => {
          await gate;
          return { written: 1, skipped: [] };
        },
      },
    });
    const first = t.runner.startExport(request());
    await vi.waitFor(() => expect(t.runner.current()?.phase).toBe("running"));
    expect(t.runner.isActive()).toBe(true);
    await expect(t.runner.startExport(request())).rejects.toMatchObject({
      code: "busy",
    });
    release();
    await first;
    await expect(t.runner.startExport(request())).resolves.toMatchObject({
      outcome: "done",
    });
  });
});
