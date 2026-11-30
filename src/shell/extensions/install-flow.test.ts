import { describe, expect, it, vi } from "vitest";
import { createInstallFlow } from "./install-flow";
import { createFakePort, type PackageSummary } from "./port";
import { summary } from "./testing";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(over: Parameters<typeof createFakePort>[0] = {}) {
  const fake = createFakePort({
    inspect: async () => summary(),
    install: async () => ({
      id: "acme.tool",
      version: "1.0.0",
      already_installed: false,
    }),
    ...over,
  });
  const pick = vi.fn(async (): Promise<string | null> => "/tmp/a.unnoplugin");
  const onDone = vi.fn();
  const onFailed = vi.fn();
  const flow = createInstallFlow({
    port: fake.port,
    pick,
    language: () => "ja",
    onDone,
    onFailed,
  });
  const names = () => fake.calls.map((c) => c.name);
  return { fake, pick, onDone, onFailed, flow, names };
}

async function toReviewing(s: ReturnType<typeof setup>) {
  await s.flow.start();
  expect(s.flow.state().phase).toBe("reviewing");
}

describe("InstallFlow の状態遷移", () => {
  it("idle → picking → inspecting → reviewing → installing → done と進む", async () => {
    const picked = deferred<string | null>();
    const inspected = deferred<PackageSummary>();
    const installed = deferred<{
      id: string;
      version: string;
      already_installed: boolean;
    }>();
    const s = setup({
      inspect: () => inspected.promise,
      install: () => installed.promise,
    });
    s.pick.mockImplementation(() => picked.promise);
    expect(s.flow.state().phase).toBe("idle");

    const started = s.flow.start();
    expect(s.flow.state().phase).toBe("picking");
    picked.resolve("/tmp/a.unnoplugin");
    await tick();
    expect(s.flow.state().phase).toBe("inspecting");
    inspected.resolve(summary({ permissions: [], new_permissions: [] }));
    await started;
    expect(s.flow.state().phase).toBe("reviewing");

    const confirming = s.flow.confirm();
    expect(s.flow.state().phase).toBe("installing");
    installed.resolve({
      id: "acme.tool",
      version: "1.0.0",
      already_installed: false,
    });
    await confirming;
    const state = s.flow.state();
    expect(state.phase).toBe("done");
    expect(s.onDone).toHaveBeenCalledWith({
      id: "acme.tool",
      version: "1.0.0",
      alreadyInstalled: false,
    });
  });

  it("検査には、選んだパスと言語を渡す", async () => {
    const s = setup();
    await toReviewing(s);
    expect(s.fake.calls[0]).toEqual({
      name: "inspect",
      args: ["/tmp/a.unnoplugin", "ja"],
    });
  });

  it("ファイルを選ばずに閉じたら、何も呼ばず idle に戻る", async () => {
    const s = setup();
    s.pick.mockResolvedValue(null);
    await s.flow.start();
    expect(s.flow.state().phase).toBe("idle");
    expect(s.names()).toEqual([]);
  });

  it("reviewing でキャンセルしたら、何も導入しない", async () => {
    const s = setup();
    await toReviewing(s);
    s.flow.decide("project.read", "allow");
    s.flow.cancel();
    expect(s.flow.state().phase).toBe("idle");
    expect(s.names()).toEqual(["inspect"]);
  });

  it("すべての権限を選ぶまで導入できない", async () => {
    const s = setup();
    await toReviewing(s);
    expect(s.flow.canInstall()).toBe(false);
    s.flow.decide("project.read", "allow");
    expect(s.flow.canInstall()).toBe(false);
    await s.flow.confirm();
    expect(s.names()).toEqual(["inspect"]);
    expect(s.flow.state().phase).toBe("reviewing");
    s.flow.decide("python.spawn", "deny");
    expect(s.flow.canInstall()).toBe(true);
  });

  it("許可した権限だけ consent を呼び、拒否した権限は呼ばない。confirmed_publisher は偽", async () => {
    const s = setup();
    await toReviewing(s);
    s.flow.decide("project.read", "allow");
    s.flow.decide("python.spawn", "deny");
    await s.flow.confirm();
    expect(s.fake.calls.slice(1)).toEqual([
      {
        name: "install",
        args: ["/tmp/a.unnoplugin", "sha256:abc", false],
      },
      { name: "consent", args: ["acme.tool", ["project.read"]] },
    ]);
    expect(s.flow.state().phase).toBe("done");
  });

  it("すべて拒否したら consent は呼ばない", async () => {
    const s = setup();
    await toReviewing(s);
    s.flow.decide("project.read", "deny");
    s.flow.decide("python.spawn", "deny");
    await s.flow.confirm();
    expect(s.names()).toEqual(["inspect", "install"]);
  });

  it("更新のときは、増えた権限だけを聞く", async () => {
    const s = setup({
      inspect: async () =>
        summary({
          installed_versions: ["0.9.0"],
          new_permissions: ["python.spawn"],
        }),
    });
    await toReviewing(s);
    const state = s.flow.state();
    if (state.phase !== "reviewing") throw new Error("reviewing ではない");
    expect(state.permissions.map((p) => p.permission)).toEqual([
      "python.spawn",
    ]);
    s.flow.decide("python.spawn", "allow");
    await s.flow.confirm();
    expect(s.fake.calls.at(-1)).toEqual({
      name: "consent",
      args: ["acme.tool", ["python.spawn"]],
    });
  });

  it("強い権限（code）を一覧の先頭にする", async () => {
    const s = setup();
    await toReviewing(s);
    const state = s.flow.state();
    if (state.phase !== "reviewing") throw new Error("reviewing ではない");
    expect(state.permissions[0]?.risk).toBe("code");
  });
});

describe("InstallFlow の失敗", () => {
  const codes = [
    "invalid_package",
    "manifest_invalid",
    "engine_mismatch",
    "id_reserved",
    "publisher_missing",
    "io_failed",
    "changed_since_inspect",
  ];

  it.each(codes)(
    "検査の失敗 %s は、分類のコードで failed になる",
    async (code) => {
      const s = setup({
        inspect: async () => {
          throw {
            code,
            message: JSON.stringify({
              message: "詳細",
              pointer: "/engines/unnotator",
              required: ">=2",
              current: "1.0.0",
            }),
          };
        },
      });
      await s.flow.start();
      const state = s.flow.state();
      if (state.phase !== "failed") throw new Error("failed ではない");
      expect(state.failure.code).toBe(code);
      expect(state.failure.detail.message).toBe("詳細");
      expect(state.failure.detail.required).toBe(">=2");
      expect(s.onFailed).toHaveBeenCalledTimes(1);
    },
  );

  it.each(codes)(
    "導入の失敗 %s は、consent を呼ばずに failed になる",
    async (code) => {
      const s = setup({
        install: async () => {
          throw { code, message: "JSON ではない" };
        },
      });
      await toReviewing(s);
      s.flow.decide("project.read", "allow");
      s.flow.decide("python.spawn", "allow");
      await s.flow.confirm();
      const state = s.flow.state();
      if (state.phase !== "failed") throw new Error("failed ではない");
      expect(state.failure.code).toBe(code);
      expect(state.failure.detail.message).toBe("JSON ではない");
      expect(s.names()).not.toContain("consent");
    },
  );

  it("failed から閉じると idle に戻る", async () => {
    const s = setup({
      inspect: async () => {
        throw { code: "invalid_package", message: "x" };
      },
    });
    await s.flow.start();
    s.flow.cancel();
    expect(s.flow.state().phase).toBe("idle");
  });
});

describe("InstallFlow: 同じ版が導入済み", () => {
  it("検査で分かったら、導入せず、通知するだけで idle に戻る", async () => {
    const s = setup({
      inspect: async () =>
        summary({ already_installed: true, installed_versions: ["1.0.0"] }),
    });
    await s.flow.start();
    expect(s.flow.state().phase).toBe("idle");
    expect(s.names()).toEqual(["inspect"]);
    expect(s.onDone).toHaveBeenCalledWith({
      id: "acme.tool",
      version: "1.0.0",
      alreadyInstalled: true,
    });
  });

  it("導入の結果が already_installed なら、通知するだけで idle に戻り、consent は呼ばない", async () => {
    const s = setup({
      install: async () => ({
        id: "acme.tool",
        version: "1.0.0",
        already_installed: true,
      }),
    });
    await toReviewing(s);
    s.flow.decide("project.read", "allow");
    s.flow.decide("python.spawn", "allow");
    await s.flow.confirm();
    expect(s.flow.state().phase).toBe("idle");
    expect(s.names()).not.toContain("consent");
    expect(s.onDone).toHaveBeenCalledWith({
      id: "acme.tool",
      version: "1.0.0",
      alreadyInstalled: true,
    });
  });
});

describe("InstallFlow: 発行元の確認（R4）", () => {
  const unknown = () => summary({ publisher_known: false });

  it("既知の発行元なら、発行元の確認は要らず、confirmed は偽で渡す", async () => {
    const s = setup();
    await toReviewing(s);
    const state = s.flow.state();
    if (state.phase !== "reviewing") throw new Error("reviewing ではない");
    expect(state.needsPublisherConfirmation).toBe(false);
    s.flow.decide("project.read", "allow");
    s.flow.decide("python.spawn", "deny");
    await s.flow.confirm();
    expect(s.fake.calls.find((c) => c.name === "install")?.args).toEqual([
      "/tmp/a.unnoplugin",
      "sha256:abc",
      false,
    ]);
  });

  it("未知の発行元なら発行元の確認が要り、確認するまで導入できない", async () => {
    const s = setup({ inspect: async () => unknown() });
    await toReviewing(s);
    const state = s.flow.state();
    if (state.phase !== "reviewing") throw new Error("reviewing ではない");
    expect(state.needsPublisherConfirmation).toBe(true);
    expect(state.publisherConfirmed).toBe(false);
    s.flow.decide("project.read", "allow");
    s.flow.decide("python.spawn", "deny");
    expect(s.flow.canInstall()).toBe(false);
    await s.flow.confirm();
    expect(s.names()).toEqual(["inspect"]);
  });

  it("発行元を確認しても、権限を選び終えるまで導入できない（代わりにならない）", async () => {
    const s = setup({ inspect: async () => unknown() });
    await toReviewing(s);
    s.flow.confirmPublisher(true);
    expect(s.flow.canInstall()).toBe(false);
    s.flow.decide("project.read", "allow");
    expect(s.flow.canInstall()).toBe(false);
    await s.flow.confirm();
    expect(s.names()).toEqual(["inspect"]);
    s.flow.decide("python.spawn", "deny");
    expect(s.flow.canInstall()).toBe(true);
  });

  it("確認を外すと、また導入できなくなる", async () => {
    const s = setup({ inspect: async () => unknown() });
    await toReviewing(s);
    s.flow.decide("project.read", "allow");
    s.flow.decide("python.spawn", "allow");
    s.flow.confirmPublisher(true);
    expect(s.flow.canInstall()).toBe(true);
    s.flow.confirmPublisher(false);
    expect(s.flow.canInstall()).toBe(false);
  });

  it("確認したあと導入すると、confirmed = true で install を呼ぶ。権限の同意は別に呼ぶ", async () => {
    const s = setup({ inspect: async () => unknown() });
    await toReviewing(s);
    s.flow.confirmPublisher(true);
    s.flow.decide("project.read", "allow");
    s.flow.decide("python.spawn", "deny");
    await s.flow.confirm();
    expect(s.fake.calls.find((c) => c.name === "install")?.args).toEqual([
      "/tmp/a.unnoplugin",
      "sha256:abc",
      true,
    ]);
    expect(s.fake.calls.find((c) => c.name === "consent")?.args).toEqual([
      "acme.tool",
      ["project.read"],
    ]);
  });

  it("発行元なし（publisher が null）は、未知として確認が要る", async () => {
    const s = setup({
      inspect: async () => summary({ publisher: null, publisher_known: false }),
    });
    await toReviewing(s);
    const state = s.flow.state();
    if (state.phase !== "reviewing") throw new Error("reviewing ではない");
    expect(state.needsPublisherConfirmation).toBe(true);
  });

  it("reviewing 以外では confirmPublisher は何もしない", () => {
    const s = setup();
    s.flow.confirmPublisher(true);
    expect(s.flow.state().phase).toBe("idle");
  });

  it("権限が 0 件でも、未知の発行元なら確認するまで導入できない", async () => {
    const s = setup({
      inspect: async () =>
        summary({
          publisher_known: false,
          permissions: [],
          new_permissions: [],
        }),
    });
    await toReviewing(s);
    expect(s.flow.canInstall()).toBe(false);
    s.flow.confirmPublisher(true);
    expect(s.flow.canInstall()).toBe(true);
  });

  it("publisher_unconfirmed の失敗は、分類のコードのまま failed になり、consent は呼ばない", async () => {
    const s = setup({
      inspect: async () => unknown(),
      install: async () => {
        throw {
          code: "publisher_unconfirmed",
          message: JSON.stringify({ message: "x" }),
        };
      },
    });
    await toReviewing(s);
    s.flow.confirmPublisher(true);
    s.flow.decide("project.read", "allow");
    s.flow.decide("python.spawn", "allow");
    await s.flow.confirm();
    const state = s.flow.state();
    if (state.phase !== "failed") throw new Error("failed ではない");
    expect(state.failure.code).toBe("publisher_unconfirmed");
    expect(s.names()).not.toContain("consent");
  });
});
