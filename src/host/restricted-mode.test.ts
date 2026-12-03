// @vitest-environment happy-dom
// 制限モードの結合テスト（011 T061）。TrustStore と ExtensionHost（門）をつなぎ、
// `ext-startup` 相当の偽の拡張機能で、信頼していないフォルダを開く流れを確かめる。
// Python が実際に起動しないことは、010 の Rust のテスト（set_policy）と実機で確かめる。
import { describe, expect, it } from "vitest";
import { createFakePort } from "../shell/extensions/port";
import { openWithTrust } from "../shell/trust/open-flow";
import { createTrustStore } from "../shell/trust/store";
import { createExtensionHost, type ExtensionInfo } from "./service";

function info(id: string, manifest: Record<string, unknown>): ExtensionInfo {
  return {
    id,
    version: "1.0.0",
    status: "enabled",
    manifest: JSON.stringify({
      id,
      version: "1.0.0",
      main: "dist/index.js",
      ...manifest,
    }),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

function setup(trusted: boolean) {
  const container = document.createElement("div");
  document.body.append(container);
  const list = [
    // ext-startup: 起動時に動く
    info("acme.startup", { activationEvents: ["onStartup"] }),
    // ext-py 相当: 画面を開くなどで動く（python.spawn を宣言）
    info("acme.py", {
      activationEvents: ["onCommand:acme.py.run"],
      permissions: ["python.spawn"],
    }),
    // ファイルを開く経路でだけ起動する
    info("acme.file", {}),
  ];
  const host = createExtensionHost({
    list: async () => list,
    doc: document,
    container,
    base: "unno://localhost",
    locale: () => "ja",
    handle: async () => null,
    report: () => {},
    startTimeoutMs: 200,
    stopTimeoutMs: 20,
    deliverInit: (_el, init, port) => {
      void init;
      port.postMessage({ t: "rep", kind: "ready", v: null });
    },
  });
  const loadFrames = () => {
    for (const el of container.querySelectorAll("iframe"))
      el.dispatchEvent(new Event("load"));
  };
  const fake = createFakePort({
    trustStatus: async () => ({ trusted, installed_count: 3 }),
  });
  const store = createTrustStore({
    port: fake.port,
    host: {
      setRestricted: (on) => host.setRestricted(on),
      deactivateAll: () => host.manager.deactivateAll({ timeoutMs: 20 }),
      trigger: (event) => host.trigger(event),
      blockedCounts: () => host.blockedCounts(),
      onDidChangeBlocked: (l) => host.onDidChangeBlocked(l),
    },
  });
  /** 開く流れ: 判定 → 制限の準備 → projectOpen → startup。 */
  const open = async () => {
    await openWithTrust({
      trust: store,
      folder: "/data/project",
      open: async () => {},
    });
    const p = host.startup();
    await tick();
    loadFrames();
    await p;
  };
  const stateOf = (id: string) => host.manager.state(id).status;
  return { host, store, fake, open, loadFrames, stateOf, container };
}

describe("制限モード（信頼していないフォルダ）", () => {
  it("onStartup は起動しない。python_set_policy(true) が呼ばれる", async () => {
    const t = setup(false);
    await t.open();
    expect(t.stateOf("acme.startup")).toBe("inactive");
    expect(t.container.querySelectorAll("iframe")).toHaveLength(0);
    const policy = t.fake.calls.filter((c) => c.name === "pythonSetPolicy");
    expect(policy.map((c) => c.args)).toEqual([[true]]);
    expect(t.host.blockedCounts().get("acme.startup")).toBe(1);
  });

  it("onCommand は起動する（利用者の明示の操作）", async () => {
    const t = setup(false);
    await t.open();
    const p = t.host.trigger("onCommand:acme.py.run");
    await tick();
    t.loadFrames();
    await p;
    expect(t.stateOf("acme.py")).toBe("active");
  });

  it("ファイルを開く経路（manager.activate の直呼び）は止まる", async () => {
    const t = setup(false);
    await t.open();
    await t.host.manager.activate("acme.file");
    expect(t.stateOf("acme.file")).toBe("inactive");
    expect(t.host.blockedCounts().get("acme.file")).toBe(1);
  });

  it("起動済みの拡張機能は、プロジェクトのデータを開く前に止める", async () => {
    const t = setup(false);
    // アプリの起動時に、制限なしで起動済み
    const p = t.host.startup();
    await tick();
    t.loadFrames();
    await p;
    expect(t.stateOf("acme.startup")).toBe("active");
    await t.open();
    expect(t.stateOf("acme.startup")).toBe("inactive");
  });

  it("信頼すると onStartup が走る。選んでから起動まで 2 秒以内（SC-005）", async () => {
    const t = setup(false);
    await t.open();
    expect(t.stateOf("acme.startup")).toBe("inactive");
    const started = performance.now();
    const p = t.store.trust();
    await tick();
    t.loadFrames();
    await p;
    const elapsed = performance.now() - started;
    expect(t.stateOf("acme.startup")).toBe("active");
    expect(elapsed).toBeLessThan(2000);
    const policy = t.fake.calls.filter((c) => c.name === "pythonSetPolicy");
    expect(policy.map((c) => c.args)).toEqual([[true], [false]]);
  });

  it("記録が書けなければ、onStartup は走らない", async () => {
    const t = setup(false);
    t.fake.port.trustSet = async () => {
      throw new Error("io");
    };
    await t.open();
    await t.store.trust();
    expect(t.stateOf("acme.startup")).toBe("inactive");
  });
});

describe("信頼しているフォルダ", () => {
  it("制限されず、onStartup が走る。python_set_policy(true) は呼ばれない", async () => {
    const t = setup(true);
    await t.open();
    expect(t.stateOf("acme.startup")).toBe("active");
    expect(
      t.fake.calls.some(
        (c) => c.name === "pythonSetPolicy" && c.args[0] === true,
      ),
    ).toBe(false);
  });
});
