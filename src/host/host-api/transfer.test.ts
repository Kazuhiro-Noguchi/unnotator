// `export.writeFile`・`import.readFile`（T020 で実装。`src/host/host-api/transfer.ts`）。
// 出力先・入力元は、利用者が選んだものだけ。拡張機能は、セッション ID と相対パスしか渡せない（FR-026〜028）。
import { describe, expect, it, vi } from "vitest";
import type { HostIpc } from "./ipc";
import { gateAllowing, setup } from "./test-support";

const EXT = "com.example.a";
const OTHER = "com.example.b";
/** `export.writeFile` の 1 回の上限（data-model.md の「上限」）。 */
const MAX_WRITE = 64 * 1024 * 1024;

function transferSetup(
  ipc: Partial<HostIpc> = {},
  gate?: ReturnType<typeof gateAllowing>,
) {
  const exportWriteFile = vi.fn(async () => {});
  const importReadFile = vi.fn(async () => [104, 105]);
  const t = setup({
    ...(gate === undefined ? {} : { gate }),
    ipc: { exportWriteFile, importReadFile, ...ipc },
  });
  return { ...t, exportWriteFile, importReadFile };
}

describe("export.writeFile", () => {
  it("拡張機能 ID は経路から決まり、セッション・相対パス・バイト列を Rust へ渡す。文字は UTF-8", async () => {
    const { call, exportWriteFile } = transferSetup();
    await call("export.writeFile", ["s1", "a/b.txt", "hiあ"], OTHER);
    expect(exportWriteFile).toHaveBeenCalledWith(
      OTHER,
      "s1",
      "a/b.txt",
      [104, 105, 0xe3, 0x81, 0x82],
    );
  });

  it("ArrayBuffer も書ける", async () => {
    const { call, exportWriteFile } = transferSetup();
    await call("export.writeFile", [
      "s1",
      "x.bin",
      new Uint8Array([1, 2, 3]).buffer,
    ]);
    expect(exportWriteFile).toHaveBeenCalledWith(EXT, "s1", "x.bin", [1, 2, 3]);
  });

  it("引数に拡張機能 ID・出力先を混ぜても、使わない（余分な引数は無視）", async () => {
    const { call, exportWriteFile } = transferSetup();
    await call("export.writeFile", ["s1", "x.txt", "a", OTHER, "/etc"], EXT);
    expect(exportWriteFile).toHaveBeenCalledWith(EXT, "s1", "x.txt", [97]);
  });

  it("fs.export が無いと、Rust を呼ぶ前に PermissionDenied（TS の門）", async () => {
    const { call, exportWriteFile } = transferSetup(
      {},
      gateAllowing("fs.import"),
    );
    await expect(
      call("export.writeFile", ["s1", "x.txt", "a"]),
    ).rejects.toMatchObject({ code: "PermissionDenied" });
    expect(exportWriteFile).not.toHaveBeenCalled();
  });

  it("fs.import だけでは書けない。fs.export だけで書ける", async () => {
    const t = transferSetup({}, gateAllowing("fs.export"));
    await expect(
      t.call("export.writeFile", ["s1", "x.txt", "a"]),
    ).resolves.toBeUndefined();
    expect(t.exportWriteFile).toHaveBeenCalledTimes(1);
  });

  it("セッションと相対パスは、空でない文字列だけ。長さを超えると ValidationFailed", async () => {
    const { call, exportWriteFile } = transferSetup();
    const bad: unknown[][] = [
      [],
      [1, "x.txt", "a"],
      ["s1", 1, "a"],
      ["s1", { path: "x" }, "a"],
      ["", "x.txt", "a"],
      ["s1", "", "a"],
      ["s1".repeat(200), "x.txt", "a"],
      ["s1", "a/".repeat(2048), "a"],
    ];
    for (const args of bad) {
      await expect(call("export.writeFile", args)).rejects.toMatchObject({
        code: "ValidationFailed",
      });
    }
    expect(exportWriteFile).not.toHaveBeenCalled();
  });

  it("中身は文字または ArrayBuffer だけ（数・オブジェクト・null・型付き配列・欠落は拒否）", async () => {
    const { call, exportWriteFile } = transferSetup();
    const bad: unknown[] = [
      undefined,
      null,
      1,
      { a: 1 },
      [1, 2],
      new Uint8Array([1]),
    ];
    for (const data of bad) {
      await expect(
        call("export.writeFile", ["s1", "x.txt", data]),
      ).rejects.toMatchObject({ code: "ValidationFailed" });
    }
    expect(exportWriteFile).not.toHaveBeenCalled();
  });

  it("1 回 64 MiB を超える中身は ValidationFailed。ちょうど 64 MiB は通る", async () => {
    const { call, exportWriteFile } = transferSetup();
    await expect(
      call("export.writeFile", [
        "s1",
        "big.bin",
        new ArrayBuffer(MAX_WRITE + 1),
      ]),
    ).rejects.toMatchObject({ code: "ValidationFailed" });
    expect(exportWriteFile).not.toHaveBeenCalled();
    await call("export.writeFile", [
      "s1",
      "big.bin",
      new ArrayBuffer(MAX_WRITE),
    ]);
    expect(exportWriteFile).toHaveBeenCalledTimes(1);
  });

  it("Rust がパスを拒否したら、理由の文を保ったまま ValidationFailed で返す", async () => {
    const { call } = transferSetup({
      exportWriteFile: vi.fn(async () => {
        throw { code: "invalid", message: "path_rejected:parent_traversal" };
      }),
    });
    await expect(
      call("export.writeFile", ["s1", "../x.txt", "a"]),
    ).rejects.toMatchObject({
      code: "ValidationFailed",
      message: "path_rejected:parent_traversal",
    });
  });

  it("Rust の権限の拒否は PermissionDenied、持ち主でない・開いていないセッションは NotFound", async () => {
    const t = transferSetup({
      exportWriteFile: vi
        .fn()
        .mockRejectedValueOnce({ code: "permission_denied", message: "no" })
        .mockRejectedValueOnce({ code: "not_found", message: "not_open" }),
    });
    await expect(
      t.call("export.writeFile", ["s1", "x.txt", "a"]),
    ).rejects.toMatchObject({ code: "PermissionDenied" });
    await expect(
      t.call("export.writeFile", ["s1", "x.txt", "a"]),
    ).rejects.toMatchObject({ code: "NotFound" });
  });
});

describe("import.readFile", () => {
  it("拡張機能 ID は経路から決まり、バイト列を ArrayBuffer にして返す", async () => {
    const { call, importReadFile } = transferSetup();
    const data = (await call(
      "import.readFile",
      ["s1", "a/b.json"],
      OTHER,
    )) as ArrayBuffer;
    expect(importReadFile).toHaveBeenCalledWith(OTHER, "s1", "a/b.json");
    expect(data).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(data)]).toEqual([104, 105]);
  });

  it("相対パスを省くと、ファイル形式の入力そのものを読む", async () => {
    const { call, importReadFile } = transferSetup();
    await call("import.readFile", ["s1"]);
    expect(importReadFile).toHaveBeenCalledWith(EXT, "s1", null);
    await call("import.readFile", ["s1", undefined]);
    expect(importReadFile).toHaveBeenLastCalledWith(EXT, "s1", null);
  });

  it("fs.import が無いと、Rust を呼ぶ前に PermissionDenied。fs.export だけでは読めない", async () => {
    const { call, importReadFile } = transferSetup(
      {},
      gateAllowing("fs.export"),
    );
    await expect(
      call("import.readFile", ["s1", "a.json"]),
    ).rejects.toMatchObject({
      code: "PermissionDenied",
    });
    expect(importReadFile).not.toHaveBeenCalled();
  });

  it("セッションは空でない文字列、相対パスは文字列だけ。長さを超えると ValidationFailed", async () => {
    const { call, importReadFile } = transferSetup();
    const bad: unknown[][] = [
      [],
      [1],
      [""],
      ["s1", 1],
      ["s1", { path: "x" }],
      ["s1".repeat(200)],
      ["s1", "a/".repeat(2048)],
    ];
    for (const args of bad) {
      await expect(call("import.readFile", args)).rejects.toMatchObject({
        code: "ValidationFailed",
      });
    }
    expect(importReadFile).not.toHaveBeenCalled();
  });

  it("Rust の size_limit・path_rejected は、拡張機能へ理由の文つきで返す", async () => {
    const { call } = transferSetup({
      importReadFile: vi.fn(async () => {
        throw { code: "invalid", message: "size_limit" };
      }),
    });
    await expect(
      call("import.readFile", ["s1", "big.bin"]),
    ).rejects.toMatchObject({
      code: "ValidationFailed",
      message: "size_limit",
    });
  });
});
