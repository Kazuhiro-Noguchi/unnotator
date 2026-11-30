import { describe, expect, it, vi } from "vitest";
import {
  createFakePort,
  createPort,
  type ExtensionsPort,
  parseInstallFailure,
} from "./port";

describe("createFakePort", () => {
  it("呼び出しを引数つきで記録する", async () => {
    const fake = createFakePort();
    await fake.port.setEnabled("a.b", false);
    await fake.port.consent("a.b", ["python.spawn"]);
    expect(fake.calls).toEqual([
      { name: "setEnabled", args: ["a.b", false] },
      { name: "consent", args: ["a.b", ["python.spawn"]] },
    ]);
  });

  it("応答を差し込める", async () => {
    const fake = createFakePort({
      trustStatus: async () => ({ trusted: true, installed_count: 2 }),
    });
    expect(await fake.port.trustStatus("/p")).toEqual({
      trusted: true,
      installed_count: 2,
    });
  });

  it("差し込んだ応答の拒否が呼び出し元に届く", async () => {
    const fake = createFakePort({
      install: async () => {
        throw { code: "invalid_package", message: "x" };
      },
    });
    await expect(fake.port.install("/x", "d", false)).rejects.toMatchObject({
      code: "invalid_package",
    });
    expect(fake.calls[0]?.name).toBe("install");
  });

  it("既定の応答は空の結果を返す", async () => {
    const { port } = createFakePort();
    expect(await port.list(null)).toEqual([]);
    expect(await port.problems()).toEqual([]);
    expect(await port.pythonState()).toEqual([]);
    expect(await port.outputTail("a.b", 10)).toEqual([]);
    expect(await port.trustList()).toEqual([]);
  });

  it("イベントの購読と発火ができ、解除できる", () => {
    const fake = createFakePort();
    const seen: string[] = [];
    const off = fake.port.onExtensionsChanged((e) => seen.push(e.reason));
    fake.emit("extensionsChanged", { reason: "install" });
    off();
    fake.emit("extensionsChanged", { reason: "remove" });
    expect(seen).toEqual(["install"]);
  });
});

describe("createPort", () => {
  const port: ExtensionsPort = createPort();
  it("ExtensionsPort の関数をすべて持つ", () => {
    const fake = createFakePort().port;
    expect(Object.keys(port).sort()).toEqual(Object.keys(fake).sort());
  });
});

describe("createPort の結線", () => {
  it("cancelJob は python_cancel_job（画面用）を呼ぶ", async () => {
    const { commands } = await import("../../ipc");
    const spy = vi.spyOn(commands, "pythonCancelJob").mockResolvedValue();
    await createPort().cancelJob("a.b", "k1");
    expect(spy).toHaveBeenCalledWith("a.b", "k1");
    spy.mockRestore();
  });
});

describe("createPort の結線（無効・削除）", () => {
  it("setEnabled は env_removed を envRemoved にして返す", async () => {
    const { commands } = await import("../../ipc");
    const spy = vi
      .spyOn(commands, "extensionSetEnabled")
      .mockResolvedValue({ env_removed: true });
    expect(await createPort().setEnabled("a.b", false)).toEqual({
      envRemoved: true,
    });
    expect(spy).toHaveBeenCalledWith("a.b", false);
    spy.mockRestore();
  });

  it("remove は remove_python_env を渡す", async () => {
    const { commands } = await import("../../ipc");
    const spy = vi.spyOn(commands, "extensionRemove").mockResolvedValue(null);
    await createPort().remove("a.b", null, true);
    expect(spy).toHaveBeenCalledWith("a.b", null, true);
    await createPort().remove("a.b", "1.0.0", false);
    expect(spy).toHaveBeenLastCalledWith("a.b", "1.0.0", false);
    spy.mockRestore();
  });
});

describe("createPort の結線（信頼・推奨の案内）", () => {
  it("trustStatus は trust_status の結果を返す", async () => {
    const { commands } = await import("../../ipc");
    const spy = vi
      .spyOn(commands, "trustStatus")
      .mockResolvedValue({ trusted: true, installed_count: 3 });
    expect(await createPort().trustStatus("/p")).toEqual({
      trusted: true,
      installed_count: 3,
    });
    expect(spy).toHaveBeenCalledWith("/p");
    spy.mockRestore();
  });

  it("trustSet は folder と trusted を渡し、失敗は拒否になる", async () => {
    const { commands } = await import("../../ipc");
    const spy = vi.spyOn(commands, "trustSet").mockResolvedValue(null);
    await createPort().trustSet("/p", true);
    expect(spy).toHaveBeenCalledWith("/p", true);
    spy.mockRejectedValue({ code: "io", message: "x" });
    await expect(createPort().trustSet("/p", true)).rejects.toMatchObject({
      code: "io",
    });
    spy.mockRestore();
  });

  it("trustList は trust_list を呼ぶ", async () => {
    const { commands } = await import("../../ipc");
    const spy = vi.spyOn(commands, "trustList").mockResolvedValue(["/a"]);
    expect(await createPort().trustList()).toEqual(["/a"]);
    spy.mockRestore();
  });

  it("recommendationsDismissed・recommendationsDismiss は IPC に結ぶ", async () => {
    const { commands } = await import("../../ipc");
    const read = vi
      .spyOn(commands, "recommendationsDismissed")
      .mockResolvedValue(["a.b"]);
    const write = vi
      .spyOn(commands, "recommendationsDismiss")
      .mockResolvedValue(null);
    expect(await createPort().recommendationsDismissed("/p")).toEqual(["a.b"]);
    expect(read).toHaveBeenCalledWith("/p");
    await createPort().recommendationsDismiss("/p", "a.b", true);
    expect(write).toHaveBeenCalledWith("/p", "a.b", true);
    read.mockRestore();
    write.mockRestore();
  });
});

describe("createPort の結線（出力）", () => {
  it("outputTail は ext_output_tail を呼び、行を返す", async () => {
    const { commands } = await import("../../ipc");
    const lines = [{ at_ms: 1, level: "info", text: "x" }];
    const spy = vi.spyOn(commands, "extOutputTail").mockResolvedValue(lines);
    expect(await createPort().outputTail("a.b", 10)).toEqual(lines);
    spy.mockResolvedValue([{ at_ms: null, level: "info", text: "y" }]);
    expect((await createPort().outputTail("a.b", null))[0]?.at_ms).toBe(0);
    expect(spy).toHaveBeenCalledWith("a.b", 10);
    spy.mockRestore();
  });

  it("onOutput は ExtensionOutputEvent を購読する", async () => {
    const { events } = await import("../../ipc");
    const off = vi.fn();
    const spy = vi
      .spyOn(events.extensionOutputEvent, "listen")
      .mockImplementation(async (handler) => {
        handler({ payload: { ext_id: "a.b" } } as never);
        return off;
      });
    const seen: string[] = [];
    const unlisten = createPort().onOutput((e) => seen.push(e.ext_id));
    expect(seen).toEqual(["a.b"]);
    unlisten();
    await Promise.resolve();
    expect(off).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("createFakePort（出力）", () => {
  it("onOutput へイベントを送れる", () => {
    const fake = createFakePort();
    const seen: string[] = [];
    fake.port.onOutput((e) => seen.push(e.ext_id));
    fake.emit("output", { ext_id: "a.b" });
    expect(seen).toEqual(["a.b"]);
  });
});

describe("createFakePort（無効）", () => {
  it("setEnabled の既定の応答は envRemoved: false", async () => {
    expect(await createFakePort().port.setEnabled("a.b", true)).toEqual({
      envRemoved: false,
    });
  });
});

describe("parseInstallFailure", () => {
  it("分類ごとの詳細を取り出す", () => {
    const detail = parseInstallFailure(
      JSON.stringify({
        message: "bad",
        pointer: "/permissions",
        problems: [{ pointer: "/permissions", message: "x" }],
      }),
    );
    expect(detail.pointer).toBe("/permissions");
    expect(detail.problems?.[0]?.message).toBe("x");
  });

  it("JSON でなければ全体を説明にする", () => {
    expect(parseInstallFailure("boom")).toEqual({ message: "boom" });
    expect(parseInstallFailure("[1]")).toEqual({ message: "[1]" });
  });
});

describe("開発用フォルダ", () => {
  it("devModeAddFolder・devModeRemoveFolder は IPC に結ぶ", async () => {
    const { commands } = await import("../../ipc");
    const add = vi.spyOn(commands, "devmodeAddFolder").mockResolvedValue(null);
    const rm = vi
      .spyOn(commands, "devmodeRemoveFolder")
      .mockResolvedValue(null);
    await createPort().devModeAddFolder("/dev/x");
    await createPort().devModeRemoveFolder("/dev/x");
    expect(add).toHaveBeenCalledWith("/dev/x");
    expect(rm).toHaveBeenCalledWith("/dev/x");
    add.mockRestore();
    rm.mockRestore();
  });

  it("偽の port は呼び出しを記録する", async () => {
    const fake = createFakePort();
    await fake.port.devModeAddFolder("/a");
    await fake.port.devModeRemoveFolder("/a");
    expect(fake.calls.map((c) => c.name)).toEqual([
      "devModeAddFolder",
      "devModeRemoveFolder",
    ]);
  });
});
