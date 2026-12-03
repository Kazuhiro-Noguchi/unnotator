import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionEntryDto } from "../../ipc";
import { createFakePort } from "./port";
import { createExtensionStore, statusOf } from "./store";

function entry(over: Partial<ExtensionEntryDto> = {}): ExtensionEntryDto {
  return {
    id: "acme.tool",
    version: "1.0.0",
    origin: "installed",
    status: "enabled",
    installed_versions: ["1.0.0"],
    problems: [],
    declared_permissions: [],
    ...over,
  } as ExtensionEntryDto;
}

function problem(kind: string, message = "m") {
  return {
    extension_id: "acme.tool",
    version: "1.0.0",
    kind,
    pointer: "",
    message,
    detail: null,
  };
}

const flush = async () => {
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("statusOf（状態の印）", () => {
  it("有効・無効", () => {
    expect(statusOf(entry())).toBe("enabled");
    expect(statusOf(entry({ status: "disabled" }))).toBe("disabled");
  });

  it("問題があって無効（invalid）は、問題あり", () => {
    expect(
      statusOf(
        entry({ status: "invalid", problems: [problem("manifestSchema")] }),
      ),
    ).toBe("problem");
  });

  it("依存の不足", () => {
    expect(
      statusOf(
        entry({
          status: "invalid",
          problems: [problem("missingDependency")],
        }),
      ),
    ).toBe("missingDependency");
  });

  it("版の不一致（依存の版・エンジンの版）", () => {
    for (const kind of ["dependencyVersion", "engine"]) {
      expect(
        statusOf(entry({ status: "invalid", problems: [problem(kind)] })),
      ).toBe("versionMismatch");
    }
  });

  it("警告（locale）だけなら、有効のまま", () => {
    expect(statusOf(entry({ problems: [problem("locale")] }))).toBe("enabled");
  });
});

describe("ExtensionStore", () => {
  it("1 回の list の結果から、行を作る（権限は risk つき）", async () => {
    const fake = createFakePort({
      list: async () => [
        entry({
          display_name: "Acme",
          publisher: "Acme Inc.",
          description: "説明",
          declared_permissions: [
            { permission: "python.spawn", risk: "code" },
            { permission: "net.fetch", risk: "network" },
            { permission: "project.read", risk: "normal" },
          ],
        }),
      ],
    });
    const store = createExtensionStore({ port: fake.port });
    await store.refresh();
    expect(fake.calls.filter((c) => c.name === "list")).toHaveLength(1);
    expect(store.rows()).toEqual([
      expect.objectContaining({
        id: "acme.tool",
        name: "Acme",
        version: "1.0.0",
        publisher: "Acme Inc.",
        description: "説明",
        status: "enabled",
        permissions: [
          { permission: "python.spawn", risk: "code" },
          { permission: "net.fetch", risk: "network" },
          { permission: "project.read", risk: "normal" },
        ],
      }),
    ]);
    store.dispose();
  });

  it("名前・発行元・説明は、sanitizeText を通す（制御・双方向制御文字を除き、長さを切る）", async () => {
    const fake = createFakePort({
      list: async () => [
        entry({
          display_name: `A\u0000b‮c${"x".repeat(100)}`,
          publisher: `P‮q${"y".repeat(100)}`,
          description: "d".repeat(500),
        }),
      ],
    });
    const store = createExtensionStore({ port: fake.port });
    await store.refresh();
    const row = store.rows()[0];
    expect(row?.name.startsWith("Abc")).toBe(true);
    expect(row?.name).not.toMatch(/\p{Cc}/u);
    expect(row?.name).not.toContain("\u202e");
    expect(Array.from(row?.name ?? "")).toHaveLength(64);
    expect(Array.from(row?.publisher ?? "")).toHaveLength(64);
    expect(row?.publisher).not.toContain("‮");
    expect(Array.from(row?.description ?? "")).toHaveLength(400);
    store.dispose();
  });

  it("名前が無いときは ID を出す", async () => {
    const fake = createFakePort({ list: async () => [entry()] });
    const store = createExtensionStore({ port: fake.port });
    await store.refresh();
    expect(store.rows()[0]?.name).toBe("acme.tool");
    store.dispose();
  });

  it("問題の文も sanitizeText を通す", async () => {
    const fake = createFakePort({
      list: async () => [
        entry({
          status: "invalid",
          problems: [problem("engine", `x\u0000${"z".repeat(500)}`)],
        }),
      ],
    });
    const store = createExtensionStore({ port: fake.port });
    await store.refresh();
    const message = store.rows()[0]?.problems[0]?.message ?? "";
    expect(message).not.toMatch(/\p{Cc}/u);
    expect(Array.from(message)).toHaveLength(400);
    store.dispose();
  });

  it("ExtensionsChanged・PermissionsChanged で読み直す", async () => {
    let n = 0;
    const fake = createFakePort({
      list: async () => [entry({ version: `1.0.${n++}` })],
    });
    const store = createExtensionStore({ port: fake.port });
    await store.refresh();
    expect(store.rows()[0]?.version).toBe("1.0.0");
    fake.emit("extensionsChanged", { reason: "install" });
    await vi.advanceTimersByTimeAsync(500);
    expect(store.rows()[0]?.version).toBe("1.0.1");
    fake.emit("permissionsChanged", { id: "acme.tool" });
    await vi.advanceTimersByTimeAsync(500);
    expect(store.rows()[0]?.version).toBe("1.0.2");
    store.dispose();
  });

  it("連続した通知は、1 回の読み直しにまとめる", async () => {
    const fake = createFakePort({ list: async () => [entry()] });
    const store = createExtensionStore({ port: fake.port });
    await store.refresh();
    fake.calls.length = 0;
    for (let i = 0; i < 5; i++) {
      fake.emit("extensionsChanged", { reason: "state" });
      fake.emit("permissionsChanged", { id: "acme.tool" });
    }
    await vi.advanceTimersByTimeAsync(500);
    expect(fake.calls.filter((c) => c.name === "list")).toHaveLength(1);
    store.dispose();
  });

  it("読み直しの最中に来た通知は、終わった後にもう 1 回だけ読む", async () => {
    let release: (() => void) | undefined;
    let calls = 0;
    const fake = createFakePort({
      list: () => {
        calls++;
        return new Promise<ExtensionEntryDto[]>((resolve) => {
          release = () => resolve([entry()]);
        });
      },
    });
    const store = createExtensionStore({ port: fake.port });
    fake.emit("extensionsChanged", { reason: "state" });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(1);
    fake.emit("extensionsChanged", { reason: "state" });
    fake.emit("extensionsChanged", { reason: "state" });
    await vi.advanceTimersByTimeAsync(500);
    release?.();
    await flush();
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(2);
    release?.();
    await flush();
    store.dispose();
  });

  it("読み込みに失敗したら、error を持ち、行は前のまま", async () => {
    let fail = false;
    const fake = createFakePort({
      list: async () => {
        if (fail) throw new Error("boom");
        return [entry()];
      },
    });
    const store = createExtensionStore({ port: fake.port });
    await store.refresh();
    fail = true;
    await store.refresh();
    expect(store.error()).toBe("boom");
    expect(store.rows()).toHaveLength(1);
    store.dispose();
  });

  it("dispose のあとは、通知で読み直さない", async () => {
    const fake = createFakePort({ list: async () => [entry()] });
    const store = createExtensionStore({ port: fake.port });
    store.dispose();
    fake.emit("extensionsChanged", { reason: "state" });
    await vi.advanceTimersByTimeAsync(500);
    expect(fake.calls.filter((c) => c.name === "list")).toHaveLength(0);
  });
});
