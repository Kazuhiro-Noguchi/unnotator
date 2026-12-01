import { describe, expect, it, vi } from "vitest";
import { Registrations } from "../activation";
import { createManifestIndex } from "./manifests";
import { onPythonRequestFailed } from "./misc";
import { fakeShell, gateAllowing, setup } from "./test-support";

const EXT = "com.example.a";
const manifest = JSON.stringify({
  id: EXT,
  contributes: {
    commands: [{ id: "run", title: "x" }],
    annotationTypes: [{ id: "rect", version: 1 }],
    itemProviders: [{ id: "pages" }],
    exporters: [{ id: "csv" }],
    importers: [{ id: "csv" }],
    statusBarItems: [
      {
        id: "tool-a",
        alignment: "right",
        priority: 5,
        command: "com.example.a/run",
      },
    ],
    views: [{ id: "list" }],
    tools: [{ id: "pen" }],
  },
});
const other = JSON.stringify({
  id: "com.example.b",
  contributes: { views: [{ id: "panel" }], tools: [{ id: "brush" }] },
});
const manifests = createManifestIndex(() => [
  { id: EXT, manifest },
  { id: "com.example.b", manifest: other },
]);

function miscSetup(overrides: Parameters<typeof setup>[0] = {}) {
  const shell = fakeShell();
  const registrations = new Registrations();
  const members = new Map<string, readonly string[]>();
  const callFrame = vi.fn(async () => "result");
  const t = setup({
    manifests,
    shell,
    members,
    callFrame,
    registrations: () => registrations,
    ...overrides,
  });
  return { ...t, shell, registrations, members, callFrame };
}

describe("register（宣言がないものは拒否。FR-031）", () => {
  it("宣言したコマンドは登録でき、シェルのコマンドの処理に結ばれる。実行は枠の invoke になる", async () => {
    const { call, shell, registrations, callFrame } = miscSetup();
    await call("commands.register", { localId: "run", members: [] });
    expect(registrations.keys(EXT)).toEqual([`commands:${EXT}/run`]);
    const provide = shell.provideCommand as ReturnType<typeof vi.fn>;
    expect(provide).toHaveBeenCalledWith(`${EXT}/run`, expect.any(Function));
    const run = provide.mock.calls[0]?.[1] as (a: unknown) => Promise<unknown>;
    await expect(run({ x: 1 })).resolves.toBe("result");
    expect(callFrame).toHaveBeenCalledWith(EXT, "invoke", {
      kind: "commands",
      localId: "run",
      args: [{ x: 1 }],
    });
  });

  it("宣言のない名前は ValidationFailed で、何も登録しない", async () => {
    const { call, shell, registrations } = miscSetup();
    for (const [m, id] of [
      ["commands.register", "nope"],
      ["annotationTypes.register", "circle"],
      ["items.register", "other"],
      ["exporters.register", "xml"],
      ["importers.register", "xml"],
    ] as const) {
      await expect(call(m, { localId: id, members: [] })).rejects.toMatchObject(
        { code: "ValidationFailed" },
      );
    }
    expect(registrations.keys(EXT)).toEqual([]);
    expect(shell.provideCommand).not.toHaveBeenCalled();
  });

  it("種別・アイテム提供・書き出し・取り込みの登録は、メンバーの名前を覚える", async () => {
    const { call, members, registrations } = miscSetup();
    await call("annotationTypes.register", {
      localId: "rect",
      members: ["summarize", "validate"],
    });
    await call("items.register", { localId: "pages", members: ["list"] });
    await call("exporters.register", { localId: "csv", members: ["export"] });
    await call("importers.register", { localId: "csv", members: ["import"] });
    expect(members.get(`${EXT}\u0000rect`)).toEqual(["summarize", "validate"]);
    expect(registrations.keys(EXT)).toHaveLength(4);
  });

  it("同じものの二重登録は拒否。取り消し（disposeAll）で、シェルの処理も外れる", async () => {
    const dispose = vi.fn();
    const shell = fakeShell({ provideCommand: vi.fn(() => ({ dispose })) });
    const { call, registrations } = miscSetup({ shell });
    await call("commands.register", { localId: "run", members: [] });
    await expect(
      call("commands.register", { localId: "run", members: [] }),
    ).rejects.toMatchObject({ code: "ValidationFailed" });
    registrations.disposeAll(EXT);
    expect(dispose).toHaveBeenCalledTimes(1);
    // 取り消した後は、もう一度登録できる
    await call("commands.register", { localId: "run", members: [] });
  });

  it("editors / previewers / views の register は、マニフェストの entry で宣言するので拒否する", async () => {
    const { call } = miscSetup();
    for (const m of [
      "editors.register",
      "previewers.register",
      "views.register",
    ]) {
      await expect(
        call(m, { localId: "x", members: [] }),
      ).rejects.toMatchObject({ code: "ValidationFailed" });
    }
  });

  it("登録の引数が不正なら ValidationFailed（localId・members の型）", async () => {
    const { call } = miscSetup();
    await expect(
      call("commands.register", { localId: 1 }),
    ).rejects.toMatchObject({
      code: "ValidationFailed",
    });
    await expect(
      call("commands.register", { localId: "run", members: "x" }),
    ).rejects.toMatchObject({ code: "ValidationFailed" });
    await expect(call("commands.register", null)).rejects.toMatchObject({
      code: "ValidationFailed",
    });
  });
});

describe("commands / tools", () => {
  it("commands.execute: シェルのコマンドを実行して値を返す。未登録は NotFound、失敗は Internal", async () => {
    const executeCommand = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: 7 })
      .mockResolvedValueOnce({ ok: false, reason: "unknown" })
      .mockResolvedValueOnce({ ok: false, reason: "failed" });
    const { call } = miscSetup({ shell: fakeShell({ executeCommand }) });
    await expect(call("commands.execute", ["a.b/c", { k: 1 }])).resolves.toBe(
      7,
    );
    expect(executeCommand).toHaveBeenCalledWith("a.b/c", { k: 1 });
    await expect(call("commands.execute", ["a.b/c"])).rejects.toMatchObject({
      code: "NotFound",
    });
    await expect(call("commands.execute", ["a.b/c"])).rejects.toMatchObject({
      code: "Internal",
    });
    await expect(call("commands.execute", [1])).rejects.toMatchObject({
      code: "ValidationFailed",
    });
  });

  it("tools.activate: 宣言されたツールか null だけ。写し（tools.active）を更新する", async () => {
    const { call, state } = miscSetup();
    await call("tools.activate", [`${EXT}/pen`]);
    expect(state.get("tools.active")).toBe(`${EXT}/pen`);
    await call("tools.activate", [`com.example.b/brush`]);
    expect(state.get("tools.active")).toBe("com.example.b/brush");
    await call("tools.activate", [null]);
    expect(state.get("tools.active")).toBeNull();
    await expect(call("tools.activate", ["x.y/zzz"])).rejects.toMatchObject({
      code: "NotFound",
    });
    expect(state.get("tools.active")).toBeNull();
  });
});

describe("ui / context（表示する文字は文字として扱い、長さを制限する。FR-031）", () => {
  it("ui.notify: レベルを検査し、長い文字列は切り詰めて、送り主の ID つきで出す", async () => {
    const notify = vi.fn();
    const { call } = miscSetup({ shell: fakeShell({ notify }) });
    await call("ui.notify", ["<b>こんにちは</b>"]);
    await call("ui.notify", ["x".repeat(5000), "error"]);
    expect(notify).toHaveBeenNthCalledWith(1, "info", "<b>こんにちは</b>", EXT);
    expect(notify.mock.calls[1]?.[1]).toHaveLength(500);
    expect(notify.mock.calls[1]?.[0]).toBe("error");
    await expect(call("ui.notify", ["x", "fatal"])).rejects.toMatchObject({
      code: "ValidationFailed",
    });
    await expect(call("ui.notify", [{}])).rejects.toMatchObject({
      code: "ValidationFailed",
    });
  });

  it("ui.confirm: ホストが描く確認。結果は真偽値。文言は切り詰める", async () => {
    const confirm = vi.fn(async () => false);
    const { call } = miscSetup({ shell: fakeShell({ confirm }) });
    await expect(
      call("ui.confirm", ["消しますか？", { okLabel: "消す" }]),
    ).resolves.toBe(false);
    expect(confirm).toHaveBeenCalledWith({
      extId: EXT,
      message: "消しますか？",
      okLabel: "消す",
      cancelLabel: undefined,
    });
    await call("ui.confirm", ["m".repeat(5000)]);
    expect(
      (confirm.mock.calls[1] as unknown as [{ message: string }])[0].message
        .length,
    ).toBeLessThanOrEqual(1000);
  });

  it("ui.setStatusBarItem: 宣言した項目だけ。位置・優先度・コマンドはマニフェストから。null で消す", async () => {
    const setStatusBarItem = vi.fn();
    const { call } = miscSetup({ shell: fakeShell({ setStatusBarItem }) });
    await call("ui.setStatusBarItem", [
      "tool-a",
      { text: "100%", tooltip: "倍率" },
    ]);
    expect(setStatusBarItem).toHaveBeenCalledWith(
      {
        source: EXT,
        id: "tool-a",
        alignment: "right",
        priority: 5,
        text: "100%",
        tooltip: "倍率",
        command: "com.example.a/run",
      },
      { source: EXT, id: "tool-a" },
    );
    await call("ui.setStatusBarItem", ["tool-a", null]);
    expect(setStatusBarItem).toHaveBeenLastCalledWith(null, {
      source: EXT,
      id: "tool-a",
    });
    await expect(
      call("ui.setStatusBarItem", ["undeclared", { text: "x" }]),
    ).rejects.toMatchObject({ code: "ValidationFailed" });
    await expect(
      call("ui.setStatusBarItem", ["tool-a", { text: 5 }]),
    ).rejects.toMatchObject({ code: "ValidationFailed" });
  });

  it("ui.showView: 宣言されたビューだけ（自分のものも、他の拡張機能のものも）", async () => {
    const showView = vi.fn();
    const { call } = miscSetup({ shell: fakeShell({ showView }) });
    await call("ui.showView", [`${EXT}/list`]);
    await call("ui.showView", ["com.example.b/panel"]);
    expect(showView).toHaveBeenCalledTimes(2);
    await expect(call("ui.showView", ["x.y/z"])).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("context.set: キーと値を検査し、拡張機能 ID の名前空間に入れる", async () => {
    const setContext = vi.fn();
    const { call } = miscSetup({ shell: fakeShell({ setContext }) });
    await call("context.set", ["hasSelection", true]);
    await call("context.set", ["mode", null]);
    expect(setContext).toHaveBeenCalledWith(EXT, "hasSelection", true);
    await expect(call("context.set", ["bad key!", 1])).rejects.toMatchObject({
      code: "ValidationFailed",
    });
    await expect(call("context.set", ["k", { a: 1 }])).rejects.toMatchObject({
      code: "ValidationFailed",
    });
  });
});

describe("storage（plugin_data。Undo 対象外）", () => {
  it("set / get: JSON の値を、プロジェクト・アセット・アイテムの単位で出し入れする。ID は自分に固定", async () => {
    const storageSet = vi.fn(async () => {});
    const storageGet = vi.fn(async () => '{"a":[1,2]}');
    const { call } = miscSetup({ ipc: { storageSet, storageGet } });
    await call("storage.set", ["k", { a: [1, 2] }]);
    await call("storage.set", ["k", 1, { assetId: "a1" }]);
    await call("storage.set", ["k", 2, { assetId: "a1", itemKey: "page:3" }]);
    expect(storageSet.mock.calls).toEqual([
      [EXT, { kind: "project", id: "" }, "k", '{"a":[1,2]}'],
      [EXT, { kind: "asset", id: "a1" }, "k", "1"],
      [EXT, { kind: "item", id: "a1/page:3" }, "k", "2"],
    ]);
    await expect(call("storage.get", ["k"])).resolves.toEqual({ a: [1, 2] });
    expect(storageGet).toHaveBeenCalledWith(
      EXT,
      { kind: "project", id: "" },
      "k",
    );
  });

  it("get: 無ければ undefined。不正なスコープ・キー・大きすぎる値は ValidationFailed", async () => {
    const storageSet = vi.fn(async () => {});
    const { call } = miscSetup({
      ipc: { storageGet: vi.fn(async () => null), storageSet },
    });
    await expect(call("storage.get", ["k"])).resolves.toBeUndefined();
    await expect(call("storage.get", ["", undefined])).rejects.toMatchObject({
      code: "ValidationFailed",
    });
    await expect(
      call("storage.get", ["k", { itemKey: "p" }]),
    ).rejects.toMatchObject({ code: "ValidationFailed" });
    await expect(
      call("storage.set", ["k", "x".repeat(2 * 1024 * 1024)]),
    ).rejects.toMatchObject({ code: "ValidationFailed" });
    await expect(call("storage.set", ["k", undefined])).rejects.toMatchObject({
      code: "ValidationFailed",
    });
    expect(storageSet).not.toHaveBeenCalled();
  });
});

describe("projectFiles", () => {
  it("read: 無ければ null、あれば ArrayBuffer。write: 文字列も ArrayBuffer も書ける", async () => {
    const projectFileRead = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce([104, 105]);
    const projectFileWrite = vi.fn(async () => {});
    const { call } = miscSetup({ ipc: { projectFileRead, projectFileWrite } });
    await expect(call("projectFiles.read", ["a.txt"])).resolves.toBeNull();
    const data = (await call("projectFiles.read", ["a.txt"])) as ArrayBuffer;
    expect(new Uint8Array(data)).toEqual(new Uint8Array([104, 105]));
    await call("projectFiles.write", ["a.txt", "hi"]);
    await call("projectFiles.write", ["b.bin", new Uint8Array([1, 2]).buffer]);
    expect(projectFileWrite.mock.calls).toEqual([
      [EXT, "a.txt", [104, 105]],
      [EXT, "b.bin", [1, 2]],
    ]);
    await expect(
      call("projectFiles.write", ["a.txt", 5]),
    ).rejects.toMatchObject({
      code: "ValidationFailed",
    });
  });
});

describe("python.request", () => {
  const ok = (value: unknown) => JSON.stringify(value);

  it("IPC を呼び、結果の JSON を返す（拡張機能 ID はホストが付ける）", async () => {
    const pythonRequest = vi.fn(async () => ok({ boxes: [{ x: 1 }] }));
    const { call } = miscSetup({ ipc: { pythonRequest } });
    const result = await call("python.request", ["detect", { threshold: 0.5 }]);
    expect(result).toEqual({ boxes: [{ x: 1 }] });
    expect(pythonRequest).toHaveBeenCalledWith(
      EXT,
      "detect",
      '{"threshold":0.5}',
      expect.any(String),
    );
  });

  it("params を省くと null を送る", async () => {
    const pythonRequest = vi.fn(async () => ok(null));
    const { call } = miscSetup({ ipc: { pythonRequest } });
    await call("python.request", ["ping"]);
    expect(pythonRequest).toHaveBeenCalledWith(
      EXT,
      "ping",
      "null",
      expect.any(String),
    );
  });

  it("要求ごとに違う鍵を付ける（キャンセル・進捗の対応に使う）", async () => {
    const pythonRequest = vi.fn(
      async (_ext: string, _method: string, _params: string, _key: string) =>
        ok(1),
    );
    const { call } = miscSetup({ ipc: { pythonRequest } });
    await call("python.request", ["a", {}]);
    await call("python.request", ["a", {}]);
    const keys = pythonRequest.mock.calls.map((c) => c[3]);
    expect(new Set(keys).size).toBe(2);
  });

  it("形の悪い引数は、IPC を呼ばずに ValidationFailed", async () => {
    const pythonRequest = vi.fn(async () => ok(1));
    const { call } = miscSetup({ ipc: { pythonRequest } });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const args of [
      [],
      [""],
      [5],
      ["x".repeat(201)],
      ["bad\nname"],
      ["m", circular],
      ["m", 10n],
    ]) {
      await expect(call("python.request", args)).rejects.toMatchObject({
        code: "ValidationFailed",
      });
    }
    expect(pythonRequest).not.toHaveBeenCalled();
  });

  it("ワーカーのエラーのコードを、拡張機能のエラーの名前に写す", async () => {
    const cases: [number, string][] = [
      [-33004, "PermissionDenied"],
      [-33002, "WorkerCrashed"],
      [-33003, "Timeout"],
      [-32800, "Cancelled"],
      [-33001, "PythonUnavailable"],
      [-32601, "NotFound"],
      [-32602, "ValidationFailed"],
      [-32603, "Internal"],
      [-33100, "Internal"],
      [-33555, "Internal"],
    ];
    for (const [code, name] of cases) {
      const pythonRequest = vi.fn(async () => {
        throw {
          code,
          message: "boom",
          data_json: '{"reason":{"code":"crashed"}}',
        };
      });
      const { call } = miscSetup({ ipc: { pythonRequest } });
      await expect(call("python.request", ["m", {}])).rejects.toMatchObject({
        code: name,
        message: "boom",
        details: { code, data: { reason: { code: "crashed" } } },
      });
    }
  });

  it("IPC が権限の失敗（文字列のコード）を返しても、既存の写像で扱う", async () => {
    const pythonRequest = vi.fn(async () => {
      throw { code: "permission_denied", message: "no" };
    });
    const { call } = miscSetup({ ipc: { pythonRequest } });
    await expect(call("python.request", ["m", {}])).rejects.toMatchObject({
      code: "PermissionDenied",
    });
  });

  it("失敗応答の data を購読口へ渡す（start_blocked を問題にするため）", async () => {
    const pythonRequest = vi.fn(async () => {
      throw {
        code: -33001,
        message: "blocked",
        data_json: '{"reason":"start_blocked"}',
      };
    });
    const { call } = miscSetup({ ipc: { pythonRequest } });
    const seen: [string, unknown][] = [];
    const off = onPythonRequestFailed((id, data) => seen.push([id, data]));
    await expect(call("python.request", ["m", {}])).rejects.toMatchObject({
      code: "PythonUnavailable",
    });
    off();
    expect(seen).toEqual([[EXT, { reason: "start_blocked" }]]);
  });

  it("枠が付けた鍵を、拡張機能 ID つきの要求の鍵にする", async () => {
    const pythonRequest = vi.fn(async () => ok(1));
    const { call } = miscSetup({ ipc: { pythonRequest } });
    await call("python.request", ["m", {}, "abcd-1234_XY"]);
    expect(pythonRequest).toHaveBeenCalledWith(
      EXT,
      "m",
      "{}",
      `${EXT}#abcd-1234_XY`,
    );
  });

  it("形の悪い鍵は、IPC を呼ばずに ValidationFailed", async () => {
    const pythonRequest = vi.fn(async () => ok(1));
    const { call } = miscSetup({ ipc: { pythonRequest } });
    for (const key of ["", 5, "a#b", "a b", "x".repeat(65), "日本語"]) {
      await expect(
        call("python.request", ["m", {}, key]),
      ).rejects.toMatchObject({ code: "ValidationFailed" });
    }
    expect(pythonRequest).not.toHaveBeenCalled();
  });

  it("キャンセルの操作は、拡張機能 ID つきの鍵で IPC を呼ぶ", async () => {
    const pythonCancel = vi.fn(async () => {});
    const { call } = miscSetup({ ipc: { pythonCancel } });
    await call("python.request", { op: "cancel", key: "abcd1234" });
    expect(pythonCancel).toHaveBeenCalledWith(EXT, `${EXT}#abcd1234`);
    for (const bad of [
      { op: "cancel" },
      { op: "cancel", key: "a#b" },
      { op: "x", key: "abcd1234" },
    ]) {
      await expect(call("python.request", bad)).rejects.toMatchObject({
        code: "ValidationFailed",
      });
    }
    expect(pythonCancel).toHaveBeenCalledTimes(1);
  });

  it("python.spawn が無ければ、IPC の前に PermissionDenied（Python UI の入り口）", async () => {
    const pythonRequest = vi.fn(async () => ok(1));
    const { call } = miscSetup({
      ipc: { pythonRequest },
      gate: gateAllowing(),
    });
    await expect(call("python.request", ["m", {}])).rejects.toMatchObject({
      code: "PermissionDenied",
    });
    expect(pythonRequest).not.toHaveBeenCalled();
  });

  describe("python.readBlob", () => {
    const ID = "blob_0123456789abcdef";

    it("範囲を進めながら最後まで読み、1 つの ArrayBuffer にして返す", async () => {
      const chunks = [
        { bytes: [1, 2, 3], done: false },
        { bytes: [4, 5, 6], done: false },
        { bytes: [7], done: true },
      ];
      const pythonReadBlob = vi.fn(
        async (
          _ext: string,
          _id: string,
          _offset: number,
          _length: number | null,
        ) => chunks.shift() ?? { bytes: [], done: true },
      );
      const { call } = miscSetup({ ipc: { pythonReadBlob } });
      const buffer = (await call("python.readBlob", [ID])) as ArrayBuffer;
      expect([...new Uint8Array(buffer)]).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(pythonReadBlob.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual([
        [EXT, ID, 0],
        [EXT, ID, 3],
        [EXT, ID, 6],
      ]);
    });

    it("空のブロブも返せる", async () => {
      const pythonReadBlob = vi.fn(async () => ({ bytes: [], done: true }));
      const { call } = miscSetup({ ipc: { pythonReadBlob } });
      const buffer = (await call("python.readBlob", [ID])) as ArrayBuffer;
      expect(buffer.byteLength).toBe(0);
    });

    it("形の悪い ID は、IPC を呼ばずに ValidationFailed", async () => {
      const pythonReadBlob = vi.fn(async () => ({ bytes: [], done: true }));
      const { call } = miscSetup({ ipc: { pythonReadBlob } });
      for (const bad of [
        undefined,
        5,
        "",
        "blob_x",
        "../etc/passwd",
        "blob_0123456789abcdeg",
      ]) {
        await expect(call("python.readBlob", [bad])).rejects.toMatchObject({
          code: "ValidationFailed",
        });
      }
      expect(pythonReadBlob).not.toHaveBeenCalled();
    });

    it("見つからない（持ち主でない・読み済み・期限切れ）は NotFound", async () => {
      const pythonReadBlob = vi.fn(async () => {
        throw {
          code: -32602,
          message: "blob not found",
          data_json: '{"reason":"not_found"}',
        };
      });
      const { call } = miscSetup({ ipc: { pythonReadBlob } });
      await expect(call("python.readBlob", [ID])).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    it("python.spawn が無ければ、IPC の前に PermissionDenied", async () => {
      const pythonReadBlob = vi.fn(async () => ({ bytes: [], done: true }));
      const { call } = miscSetup({
        ipc: { pythonReadBlob },
        gate: gateAllowing(),
      });
      await expect(call("python.readBlob", [ID])).rejects.toMatchObject({
        code: "PermissionDenied",
      });
      expect(pythonReadBlob).not.toHaveBeenCalled();
    });
  });
});
