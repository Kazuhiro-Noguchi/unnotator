// @vitest-environment happy-dom
// ホスト〜枠〜偽の IPC をつないだ書き出しの試験（T025。SC-008）。
// 本物の `startFrame`（枠）・`HostChannel`・Host API・`createTransferHost`・`TransferRunner` を、
// 試験用の拡張機能（scripts/fixtures/extensions/ext-porter-*）で動かす。Rust との境目（IPC）だけが偽物。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrame } from "../../packages/frame-runtime/src/bootstrap";
import { createFakeTransferPort } from "../shell/transfer/port-fake";
import {
  createTransferRunner,
  type ExportRunRequest,
} from "../shell/transfer/runner";
import { Registrations } from "./activation";
import { HostChannel } from "./channel";
import { HOST_METHODS } from "./frames";
import { createHostApi } from "./host-api/api";
import { createManifestIndex } from "./host-api/manifests";
import { createHostState } from "./host-api/state";
import { fakeIpc, fakeShell, openGate } from "./host-api/test-support";
import { createTransferHost } from "./transfer-host";

// happy-dom では `import.meta.url` を file: として読めないので、リポジトリの根（vitest の cwd）から引く。
const FIXTURES = resolve(process.cwd(), "scripts/fixtures/extensions");

function fixture(name: string) {
  const dir = resolve(FIXTURES, name);
  const manifest = readFileSync(resolve(dir, "unnotator-plugin.json"), "utf8");
  const id = (JSON.parse(manifest) as { id: string }).id;
  return { id, manifest, entry: resolve(dir, "dist/index.js") };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** 偽の IPC の書き込み。Rust の `ScopedRoot` に倣い、外へ出る指定を拒否する。 */
function scopedWrite(writes: { rel: string; bytes: number[] }[]) {
  return vi.fn(
    async (_ext: string, _session: string, rel: string, bytes: number[]) => {
      if (rel.startsWith("/") || rel.split("/").includes("..")) {
        throw new Error(
          JSON.stringify({
            message: "path rejected",
            reason: `path_rejected:${rel.startsWith("/") ? "absolute" : "parent_traversal"}`,
          }),
        );
      }
      writes.push({ rel, bytes });
    },
  );
}

async function setup(name: "ext-porter-ok" | "ext-porter-bad") {
  const fx = fixture(name);
  const writes: { rel: string; bytes: number[] }[] = [];
  const exportWriteFile = scopedWrite(writes);
  const api = createHostApi({
    gate: openGate(),
    locale: () => "ja",
    manifests: createManifestIndex(() => [
      { id: fx.id, manifest: fx.manifest },
    ]),
    registrations: (
      (regs) => () =>
        regs
    )(new Registrations()),
    members: new Map(),
    shell: fakeShell(),
    callFrame: vi.fn(async () => null),
    ipc: fakeIpc({ exportWriteFile }),
    state: createHostState(),
  });

  const transferHost = createTransferHost({
    activate: async () => {},
    background: async () => ({
      call: (m, a) => channel.call(m, a),
    }),
  });
  const messages = new MessageChannel();
  const channel = new HostChannel(messages.port1, {
    extId: fx.id,
    methods: HOST_METHODS,
    handle: (request) => api.handle(request),
    onReport: (kind, value) => {
      if (kind === "progress")
        transferHost.deliverProgress(
          (value as { session: string }).session,
          value,
        );
    },
  });
  const ready = new Promise<void>((resolve) => {
    const original = messages.port1.onmessage;
    messages.port1.onmessage = (event) => {
      original?.call(messages.port1, event);
      const data = event.data as { t?: string; kind?: string };
      if (data.t === "rep" && data.kind === "ready") resolve();
    };
  });
  const stop = startFrame({
    win: window,
    doc: document,
    importModule: (url) => import(/* @vite-ignore */ url),
  });
  cleanups.push(() => {
    stop();
    channel.close();
    messages.port2.close();
  });
  window.dispatchEvent(
    Object.assign(new Event("message"), {
      data: {
        t: "init",
        ext: { id: fx.id, version: "1.0.0", path: "" },
        role: "background",
        url: fx.entry,
        locale: "ja",
        messages: {},
        theme: {},
        mirror: {
          selection: [],
          "labels.active": null,
          settings: {},
          "assets.current": null,
          "tools.active": null,
        },
        base: "unno://localhost",
        ctx: {},
      },
      ports: [messages.port2],
      source: window.parent,
    }),
  );
  await ready;

  const fake = createFakeTransferPort({
    resolveScope: async () => ({
      asset_ids: ["a1", "a2", "a3"],
      truncated: false,
    }),
    exportFinish: async () => ({ files: writes.length, bytes: 0 }),
  });
  const runner = createTransferRunner({ port: fake.port, host: transferHost });
  const request = (
    localId: string,
    extra: Partial<ExportRunRequest> = {},
  ): ExportRunRequest => ({
    porter: {
      key: `${fx.id}/${localId}`,
      extId: fx.id,
      title: localId,
      output: "file",
    },
    scope: { assets: "all", labelIds: ["l1"] },
    location: "/out/result.json",
    options: { title: "x", pretty: true },
    overwriteConfirmed: false,
    ...extra,
  });
  return { fx, writes, exportWriteFile, runner, request, calls: fake.calls };
}

describe("ext-porter-ok（正常）", () => {
  it("assetIds・labelIds・options を受け取り、writeFile で書き、ExportResult が RunReport になる", async () => {
    const t = await setup("ext-porter-ok");
    const report = await t.runner.startExport(t.request("rich"));
    expect(report).toEqual({
      outcome: "done",
      count: 3,
      skipped: [{ reason: "unsupported", count: 0 }],
    });
    expect(t.writes).toHaveLength(1);
    expect(t.writes[0]?.rel).toBe("out.json");
    const written = JSON.parse(
      Buffer.from(t.writes[0]?.bytes ?? []).toString("utf8"),
    );
    expect(written).toEqual({
      assetIds: ["a1", "a2", "a3"],
      labelIds: ["l1"],
      options: { title: "x", pretty: true },
    });
    // 書き込みは、拡張機能 ID（経路で決まる）とセッションだけで行われる
    expect(t.exportWriteFile).toHaveBeenCalledWith(
      t.fx.id,
      "exp-1",
      "out.json",
      expect.any(Array),
    );
    expect(t.calls.map((c) => c.name)).toEqual([
      "resolveScope",
      "exportOpen",
      "exportFinish",
    ]);
  });

  it("進捗の報告が、実行の割合・メッセージに届く", async () => {
    const t = await setup("ext-porter-ok");
    const seen: (string | undefined)[] = [];
    t.runner.subscribe(() => seen.push(t.runner.current()?.message));
    await t.runner.startExport(t.request("plain"));
    expect(seen).toContain("start");
  });
});

describe("ext-porter-bad（出力先の外へ書く。SC-008）", () => {
  it.each(["dotdot", "absolute"])(
    "%s は拒否され、その拡張機能の失敗として報告される。export_abort を呼び、確定しない",
    async (localId) => {
      const t = await setup("ext-porter-bad");
      const report = await t.runner.startExport(t.request(localId));
      expect(report.outcome).toBe("failed");
      expect(report.failure?.code).toBe("extension_failed");
      expect(report.failure?.message).toContain("path_rejected");
      expect(t.writes).toEqual([]);
      const names = t.calls.map((c) => c.name);
      expect(names).toContain("exportAbort");
      expect(names).not.toContain("exportFinish");
      // アプリは止まらず、次の実行を始められる
      expect(t.runner.isActive()).toBe(false);
    },
  );
});
