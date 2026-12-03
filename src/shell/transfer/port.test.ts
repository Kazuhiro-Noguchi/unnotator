// 書き出し・取り込みの port（T017）。偽の port が、呼び出しを記録し、ロックの通知を配ることを確かめる。
import { describe, expect, it } from "vitest";
import { parseTransferFailure } from "./port";
import { createFakeTransferPort } from "./port-fake";

describe("偽の transfer port", () => {
  it("呼び出しを関数名と引数で記録し、既定の応答を返す", async () => {
    const { port, calls } = createFakeTransferPort();
    expect(await port.resolveScope({ assets: "all", labelIds: null })).toEqual({
      asset_ids: [],
      truncated: false,
    });
    expect(await port.exportOpen("a.b", "p", "/x", "file", false)).toEqual({
      session: "exp-1",
    });
    await port.exportWriteFile(
      "a.b",
      "exp-1",
      "a.json",
      new Uint8Array([1, 2]),
    );
    expect(calls.map((c) => c.name)).toEqual([
      "resolveScope",
      "exportOpen",
      "exportWriteFile",
    ]);
    expect(calls[2]?.args).toEqual([
      "a.b",
      "exp-1",
      "a.json",
      new Uint8Array([1, 2]),
    ]);
  });

  it("差し込んだ応答を使い、無いものは拒否する", async () => {
    const { port } = createFakeTransferPort({
      typeCounts: async () => [{ type: "box", count: 3 }],
    });
    expect(await port.typeCounts({ assets: "done", labelIds: null })).toEqual([
      { type: "box", count: 3 },
    ]);
    await expect(port.importReadFile("a.b", "s")).rejects.toThrow(
      /no fake response/,
    );
  });

  it("ロックの通知を購読者へ配り、解除できる", () => {
    const { port, emit } = createFakeTransferPort();
    const seen: unknown[] = [];
    const off = port.onLock((e) => seen.push(e));
    emit({ locked: true, owner: "a.b" });
    off();
    emit({ locked: false, owner: null });
    expect(seen).toEqual([{ locked: true, owner: "a.b" }]);
  });
});

describe("parseTransferFailure", () => {
  it("理由コードを読む", () => {
    expect(
      parseTransferFailure(
        JSON.stringify({ message: "m", reason: "import_in_progress" }),
      ),
    ).toEqual({ message: "m", reason: "import_in_progress" });
  });

  it("JSON でなければ、全体を説明にする", () => {
    expect(parseTransferFailure("boom")).toEqual({ message: "boom" });
  });
});
