// 実行（`TransferRunner`）の試験: 拡張機能による「アセットの追加」（kind: "assets" の取り込み）。
// 作業場（編集の抑止）は使わず、入力のセッションに追加先を結び、終わったら書いたものだけを登録する。
import { describe, expect, it, vi } from "vitest";
import { createFakeTransferPort } from "./port-fake";
import {
  createTransferRunner,
  type ImportRunRequest,
  type TransferRunHost,
} from "./runner";

const EXT = "com.example.a";

const request = (extra: Partial<ImportRunRequest> = {}): ImportRunRequest => ({
  porter: {
    key: `${EXT}/convert`,
    extId: EXT,
    title: "Convert",
    input: "folder",
    target: "assets",
  },
  location: "/in/raw",
  options: { quality: 3 },
  assets: { dest: "photos/2026", conflict: "rename" },
  ...extra,
});

const done = {
  added: 5,
  existing: 1,
  renamed: 1,
  skipped: 0,
  overwritten: 0,
  rejected: [],
  links_ignored: 0,
  scan: null,
};

function setup(
  options: {
    host?: Partial<TransferRunHost>;
    port?: Parameters<typeof createFakeTransferPort>[0];
  } = {},
) {
  const fake = createFakeTransferPort({
    importOpen: async () => ({ session: "imp-1", entries: [] }),
    importAssetsFinish: async () => done,
    ...options.port,
  });
  const host: TransferRunHost = {
    runExport: vi.fn(async () => ({ written: 0, skipped: [] })),
    runImport: vi.fn(async () => ({ created: 7, skipped: [] })),
    ...options.host,
  };
  const runner = createTransferRunner({ port: fake.port, host });
  return { ...fake, host, runner, names: () => fake.calls.map((c) => c.name) };
}

describe("アセットを追加する取り込み", () => {
  it("作業場を使わず、open → 追加先を結ぶ → 枠で import → 登録 → close の順。結果に件数を載せる", async () => {
    const t = setup();
    const report = await t.runner.startImport(request());
    expect(t.names()).toEqual([
      "importOpen",
      "importAssetsAttach",
      "importAssetsFinish",
      "importClose",
    ]);
    expect(t.calls[0]?.args).toEqual([EXT, "convert", "/in/raw", "folder"]);
    expect(t.calls[1]?.args).toEqual([EXT, "imp-1", "photos/2026", "rename"]);
    expect(t.calls[2]?.args).toEqual([EXT, "imp-1"]);
    const hostRequest = vi.mocked(t.host.runImport).mock.calls[0]?.[0];
    expect(hostRequest).toMatchObject({ extId: EXT, session: "imp-1" });
    expect(
      hostRequest && "stage" in hostRequest && hostRequest.stage,
    ).toBeFalsy();
    expect(report).toMatchObject({ outcome: "done", count: 7, assets: done });
  });

  it("追加先と同名の扱いが無いリクエストは、枠を呼ぶ前に失敗にする", async () => {
    const t = setup();
    const { assets: _drop, ...noAssets } = request();
    const report = await t.runner.startImport(noAssets);
    expect(report.outcome).toBe("failed");
    expect(t.host.runImport).not.toHaveBeenCalled();
    expect(t.names()).not.toContain("importStageBegin");
  });

  it("結びつけに失敗したら、枠を呼ばずに失敗。入力は閉じる", async () => {
    const t = setup({
      port: {
        importAssetsAttach: async () => {
          throw {
            code: "path_rejected",
            message: JSON.stringify({
              message: "bad",
              reason: "path_rejected:parent_traversal",
            }),
          };
        },
      },
    });
    const report = await t.runner.startImport(request());
    expect(report).toMatchObject({
      outcome: "failed",
      failure: { code: "path_rejected:parent_traversal" },
    });
    expect(t.host.runImport).not.toHaveBeenCalled();
    expect(t.names()).toContain("importClose");
  });

  it("拡張機能が失敗しても、それまでに書いたものは登録する（件数は失敗の結果に載せる）", async () => {
    const t = setup({
      host: {
        runImport: vi.fn(async () => {
          throw new Error("boom");
        }),
      },
    });
    const report = await t.runner.startImport(request());
    expect(report).toMatchObject({
      outcome: "failed",
      failure: { code: "extension_failed" },
      assets: done,
    });
    expect(t.names()).toEqual([
      "importOpen",
      "importAssetsAttach",
      "importAssetsFinish",
      "importClose",
    ]);
  });

  it("中止しても、書いたものは登録する", async () => {
    let release: () => void = () => {};
    const t = setup({
      host: {
        runImport: vi.fn(
          (r) =>
            new Promise<{ created: number; skipped: never[] }>(
              (_resolve, reject) => {
                release = () =>
                  reject(new DOMException("aborted", "AbortError"));
                r.signal.addEventListener("abort", () => release());
              },
            ),
        ),
      },
    });
    const running = t.runner.startImport(request());
    await new Promise((r) => setTimeout(r, 0));
    await t.runner.cancel();
    const report = await running;
    expect(report.outcome).toBe("cancelled");
    expect(t.names()).toContain("importAssetsFinish");
  });

  it("登録に失敗しても、実行の結果は返す（件数なし）", async () => {
    const t = setup({
      port: {
        importAssetsFinish: async () => {
          throw new Error("scan failed");
        },
      },
    });
    const report = await t.runner.startImport(request());
    expect(report.outcome).toBe("done");
    expect(report.assets).toBeUndefined();
  });

  it("アノテーションの取り込みは、これまでどおり作業場を使う", async () => {
    const t = setup({
      port: {
        importStageBegin: async () => ({ stage: "s1" }),
        importStageCommit: async () => ({
          seq: 1,
          origin: "apply",
          changes: [],
          asset_ids: [],
        }),
      },
    });
    const { assets: _a, ...rest } = request();
    await t.runner.startImport({
      ...rest,
      porter: { ...rest.porter, target: "annotations" },
    });
    expect(t.names()).toContain("importStageBegin");
    expect(t.names()).not.toContain("importAssetsAttach");
  });
});
