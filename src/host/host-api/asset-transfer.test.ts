// `export.readAsset`（project.read）・`import.writeAsset`（assets.write）。
// 拡張機能は、セッション ID と相対パスしか渡せない。書き込み先は利用者が選んだもの。相対パスの最終の検査は Rust。
import { describe, expect, it, vi } from "vitest";
import type { HostIpc } from "./ipc";
import { gateAllowing, setup } from "./test-support";

const EXT = "com.example.a";
const OTHER = "com.example.b";
const MAX_WRITE = 64 * 1024 * 1024;

function assetSetup(
  ipc: Partial<HostIpc> = {},
  gate?: ReturnType<typeof gateAllowing>,
) {
  const importWriteAsset = vi.fn(async () => {});
  const assetRead = vi.fn(
    async (
      _ext: string,
      _id: string,
      offset: number,
      _length: number | null,
    ) => (offset === 0 ? [104, 105] : []),
  );
  const t = setup({
    ...(gate === undefined ? {} : { gate }),
    ipc: { importWriteAsset, assetRead, ...ipc },
  });
  return { ...t, importWriteAsset, assetRead };
}

describe("import.writeAsset", () => {
  it("拡張機能 ID は経路から決まり、セッション・相対パス・バイト列を Rust へ渡す", async () => {
    const { call, importWriteAsset } = assetSetup();
    await call("import.writeAsset", ["s1", "a/b.png", "hiあ"], OTHER);
    expect(importWriteAsset).toHaveBeenCalledWith(
      OTHER,
      "s1",
      "a/b.png",
      [104, 105, 0xe3, 0x81, 0x82],
    );
  });

  it("ArrayBuffer も書ける。余分な引数（追加先など）は使わない", async () => {
    const { call, importWriteAsset } = assetSetup();
    await call("import.writeAsset", [
      "s1",
      "x.bin",
      new Uint8Array([1, 2, 3]).buffer,
      "/etc",
    ]);
    expect(importWriteAsset).toHaveBeenCalledWith(
      EXT,
      "s1",
      "x.bin",
      [1, 2, 3],
    );
  });

  it("assets.write が無いと、Rust を呼ぶ前に PermissionDenied。fs.import・fs.export だけでは書けない", async () => {
    const { call, importWriteAsset } = assetSetup(
      {},
      gateAllowing("fs.import", "fs.export", "project.write"),
    );
    await expect(
      call("import.writeAsset", ["s1", "x.png", "a"]),
    ).rejects.toMatchObject({ code: "PermissionDenied" });
    expect(importWriteAsset).not.toHaveBeenCalled();
  });

  it("assets.write だけで書ける", async () => {
    const t = assetSetup({}, gateAllowing("assets.write"));
    await expect(
      t.call("import.writeAsset", ["s1", "x.png", "a"]),
    ).resolves.toBeUndefined();
    expect(t.importWriteAsset).toHaveBeenCalledTimes(1);
  });

  it("セッションと相対パスは空でない文字列だけ。中身は文字か ArrayBuffer だけ", async () => {
    const { call, importWriteAsset } = assetSetup();
    const bad: unknown[][] = [
      [],
      [1, "x.png", "a"],
      ["s1", 1, "a"],
      ["", "x.png", "a"],
      ["s1", "", "a"],
      ["s1", "x".repeat(1025), "a"],
      ["s1", "x.png", 1],
      ["s1", "x.png", null],
      ["s1", "x.png", new Uint8Array([1])],
      ["s1", "x.png"],
    ];
    for (const args of bad) {
      await expect(call("import.writeAsset", args)).rejects.toMatchObject({
        code: "ValidationFailed",
      });
    }
    expect(importWriteAsset).not.toHaveBeenCalled();
  });

  it("1 回 64 MiB を超える中身は拒否（境界の通過は export.writeFile の試験と同じ変換なので、メモリを節約してここでは試さない）", async () => {
    const { call, importWriteAsset } = assetSetup();
    await expect(
      call("import.writeAsset", [
        "s1",
        "x.bin",
        new ArrayBuffer(MAX_WRITE + 1),
      ]),
    ).rejects.toMatchObject({ code: "ValidationFailed" });
    expect(importWriteAsset).not.toHaveBeenCalled();
  });

  it("Rust がパスを拒否したら、理由の文を保ったまま ValidationFailed。権限の拒否は PermissionDenied、開いていないセッションは NotFound", async () => {
    const t = assetSetup({
      importWriteAsset: vi
        .fn()
        .mockRejectedValueOnce({
          code: "invalid",
          message: "path_rejected:parent_traversal",
        })
        .mockRejectedValueOnce({ code: "permission_denied", message: "no" })
        .mockRejectedValueOnce({ code: "not_found", message: "not_open" }),
    });
    await expect(
      t.call("import.writeAsset", ["s1", "../x.png", "a"]),
    ).rejects.toMatchObject({
      code: "ValidationFailed",
      message: "path_rejected:parent_traversal",
    });
    await expect(
      t.call("import.writeAsset", ["s1", "x.png", "a"]),
    ).rejects.toMatchObject({ code: "PermissionDenied" });
    await expect(
      t.call("import.writeAsset", ["s1", "x.png", "a"]),
    ).rejects.toMatchObject({ code: "NotFound" });
  });
});

describe("export.readAsset", () => {
  it("セッションを除いて、アセットの中身を ArrayBuffer で返す（project.read）", async () => {
    const { call, assetRead } = assetSetup();
    const out = (await call("export.readAsset", ["s1", "a1"])) as ArrayBuffer;
    expect(new Uint8Array(out)).toEqual(new Uint8Array([104, 105]));
    expect(assetRead).toHaveBeenNthCalledWith(1, EXT, "a1", 0, null);
  });

  it("project.read が無いと PermissionDenied（fs.export だけでは読めない）", async () => {
    const { call, assetRead } = assetSetup({}, gateAllowing("fs.export"));
    await expect(call("export.readAsset", ["s1", "a1"])).rejects.toMatchObject({
      code: "PermissionDenied",
    });
    expect(assetRead).not.toHaveBeenCalled();
  });

  it("引数は、空でないセッションとアセット ID の文字列だけ", async () => {
    const { call, assetRead } = assetSetup();
    for (const args of [
      [],
      ["s1"],
      [1, "a1"],
      ["s1", 1],
      ["", "a1"],
      ["s1", ""],
    ]) {
      await expect(call("export.readAsset", args)).rejects.toMatchObject({
        code: "ValidationFailed",
      });
    }
    expect(assetRead).not.toHaveBeenCalled();
  });
});
