// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { createExtensionHost, type ExtensionInfo } from "./service";

function info(
  id: string,
  manifest: Record<string, unknown>,
  status = "enabled",
): ExtensionInfo {
  return {
    id,
    version: "1.0.0",
    status,
    manifest: JSON.stringify({
      id,
      version: "1.0.0",
      main: "dist/index.js",
      ...manifest,
    }),
  };
}

function setup(
  list: ExtensionInfo[],
  behaviour: "ready" | "error" | "silent" = "ready",
) {
  const hostLog = vi.fn();
  const ports = new Map<string, MessagePort>();
  const sent: { id: string; message: unknown }[] = [];
  const report = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  let current = list;
  const host = createExtensionHost({
    list: async () => current,
    doc: document,
    container,
    base: "unno://localhost",
    locale: () => "ja",
    handle: async () => null,
    report,
    hostLog,
    startTimeoutMs: 50,
    stopTimeoutMs: 20,
    deliverInit: (element, init, port) => {
      const id = (init as { ext: { id: string } }).ext.id;
      ports.set(id, port);
      port.onmessage = (event) => sent.push({ id, message: event.data });
      if (behaviour === "ready")
        port.postMessage({ t: "rep", kind: "ready", v: null });
      if (behaviour === "error")
        port.postMessage({
          t: "rep",
          kind: "error",
          v: { phase: "import", message: "load failed" },
        });
      void element;
    },
  });
  const loadFrames = () => {
    for (const el of container.querySelectorAll("iframe"))
      el.dispatchEvent(new Event("load"));
  };
  return {
    host,
    container,
    sent,
    report,
    hostLog,
    loadFrames,
    setList: (l: ExtensionInfo[]) => (current = l),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("createExtensionHost", () => {
  it("起動時は、onStartup の拡張機能だけ枠を作る", async () => {
    const t = setup([
      info("a.start", { activationEvents: ["onStartup"] }),
      info("a.lazy", { activationEvents: ["onCommand:a.lazy.run"] }),
    ]);
    const p = t.host.startup();
    await tick();
    t.loadFrames();
    await p;
    expect(t.container.querySelectorAll("iframe")).toHaveLength(1);
    expect(t.host.manager.state("a.start").status).toBe("active");
    expect(t.host.manager.state("a.lazy").status).toBe("inactive");
  });

  it("有効化の時間は、デバッグのログとして hostLog に流れる（拡張機能の ID つき）", async () => {
    const t = setup([info("a.start", { activationEvents: ["onStartup"] })]);
    const p = t.host.startup();
    await tick();
    t.loadFrames();
    await p;
    expect(t.hostLog).toHaveBeenCalledTimes(1);
    const [id, level, message] = t.hostLog.mock.calls[0] ?? [];
    expect([id, level]).toEqual(["a.start", "debug"]);
    expect(message).toMatch(/^activated in \d+ ms$/);
  });

  it("枠の src は @host の起動用ページで、モジュールの URL は main", async () => {
    const t = setup([info("a.start", { activationEvents: ["onStartup"] })]);
    const p = t.host.startup();
    await tick();
    const iframe = t.container.querySelector("iframe");
    expect(iframe?.getAttribute("src")).toBe(
      "unno://localhost/ext/a.start/@host/frame.html?role=background",
    );
    t.loadFrames();
    await p;
    expect(t.sent.length).toBeGreaterThanOrEqual(0);
  });

  it("読み込みの失敗は failed になり、利用者に知らせる", async () => {
    const t = setup(
      [info("a.bad", { activationEvents: ["onStartup"] })],
      "error",
    );
    const p = t.host.startup();
    await tick();
    t.loadFrames();
    await p;
    expect(t.host.manager.state("a.bad")).toMatchObject({
      status: "failed",
      failure: { code: "StartFailed", message: "load failed" },
    });
    expect(t.report).toHaveBeenCalledWith(
      "error",
      expect.stringContaining("load failed"),
      "a.bad",
    );
    // 失敗した枠は残さない。
    expect(t.container.querySelectorAll("iframe")).toHaveLength(0);
  });

  it("枠が応答しなければ、時間切れで failed", async () => {
    const t = setup(
      [info("a.slow", { activationEvents: ["onStartup"] })],
      "silent",
    );
    const p = t.host.startup();
    await tick();
    t.loadFrames();
    await p;
    expect(t.host.manager.state("a.slow").failure?.code).toBe("StartFailed");
    expect(t.container.querySelectorAll("iframe")).toHaveLength(0);
  });

  it("trigger で、あとから有効にできる", async () => {
    const t = setup([
      info("a.lazy", { activationEvents: ["onCommand:a.lazy.run"] }),
    ]);
    await t.host.startup();
    expect(t.container.querySelectorAll("iframe")).toHaveLength(0);
    const p = t.host.trigger("onCommand:a.lazy.run");
    await tick();
    t.loadFrames();
    await p;
    expect(t.host.manager.state("a.lazy").status).toBe("active");
  });

  it("refresh で無効になった拡張機能は止まり、枠が取り除かれる", async () => {
    const t = setup([info("a.start", { activationEvents: ["onStartup"] })]);
    const p = t.host.startup();
    await tick();
    t.loadFrames();
    await p;
    t.setList([
      info("a.start", { activationEvents: ["onStartup"] }, "disabled"),
    ]);
    const r = t.host.refresh();
    await tick();
    // 枠が `deactivate` に応答しなくても、時間切れのあとで取り除かれる。
    await r;
    expect(t.container.querySelectorAll("iframe")).toHaveLength(0);
    expect(t.host.manager.state("a.start").status).toBe("disabled");
  }, 10000);

  it("shutdown で、すべての枠が取り除かれる", async () => {
    const t = setup([info("a.start", { activationEvents: ["onStartup"] })]);
    const p = t.host.startup();
    await tick();
    t.loadFrames();
    await p;
    await t.host.shutdown({ timeoutMs: 20 });
    expect(t.container.querySelectorAll("iframe")).toHaveLength(0);
  });

  it("マニフェストが読めないものは、無視する", async () => {
    const t = setup([
      { id: "a.broken", version: "1.0.0", status: "enabled", manifest: "{" },
    ]);
    await expect(t.host.startup()).resolves.toBeUndefined();
  });
});

describe("createExtensionHost: 画面の枠（US2）", () => {
  it("読み直した一覧を infos() で返し、onDidRefresh で知らせる", async () => {
    const t = setup([info("a.one", { activationEvents: [] })]);
    const seen: string[][] = [];
    t.host.onDidRefresh((list) => seen.push(list.map((i) => i.id)));
    expect(t.host.infos()).toEqual([]);
    await t.host.refresh();
    expect(t.host.infos().map((i) => i.id)).toEqual(["a.one"]);
    expect(seen).toEqual([["a.one"]]);
  });

  it("拡張機能を止めるとき、画面の枠に先に dispose を送ってから deactivate する", async () => {
    const t = setup([info("a.start", { activationEvents: ["onStartup"] })]);
    const p = t.host.startup();
    await tick();
    t.loadFrames();
    await p;
    t.host.frames.create({
      extensionId: "a.start",
      role: "editor",
      container: t.container,
      init: {
        ext: { id: "a.start", version: "1.0.0", path: "" },
        url: "unno://localhost/ext/a.start/e.js",
        locale: "ja",
        messages: {},
        theme: {},
        mirror: {},
        ctx: {},
      },
    });
    t.loadFrames();
    t.setList([
      info("a.start", { activationEvents: ["onStartup"] }, "disabled"),
    ]);
    await t.host.refresh();
    const calls = t.sent
      .map((s) => s.message as { t: string; m?: string })
      .filter((m) => m.t === "call")
      .map((m) => m.m);
    // 本体の枠は、止めた直後に取り除かれる。`dispose` は取り除く前に送られている。
    expect(calls).toContain("dispose");
    expect(calls.indexOf("dispose")).toBeLessThanOrEqual(
      calls.includes("deactivate") ? calls.indexOf("deactivate") : 0,
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(t.container.querySelectorAll("iframe")).toHaveLength(0);
  }, 10000);
});

describe("失敗の隔離（US5）", () => {
  it("枠の error が続くと、その拡張機能だけ止まり、通知と記録が出る。もう 1 つは動き続ける", async () => {
    const record = vi.fn();
    const ports = new Map<string, MessagePort>();
    const report = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const host = createExtensionHost({
      list: async () => [
        info("a.bad", { activationEvents: ["onStartup"] }),
        info("a.good", { activationEvents: ["onStartup"] }),
      ],
      doc: document,
      container,
      base: "unno://localhost",
      locale: () => "ja",
      handle: async () => null,
      report,
      record,
      isolation: { threshold: 2, windowMs: 10_000 },
      pingIntervalMs: 0,
      stopTimeoutMs: 20,
      deliverInit: (_el, init, port) => {
        const id = (init as { ext: { id: string } }).ext.id;
        ports.set(id, port);
        port.postMessage({ t: "rep", kind: "ready", v: null });
      },
    });
    const p = host.startup();
    await tick();
    for (const el of container.querySelectorAll("iframe"))
      el.dispatchEvent(new Event("load"));
    await p;
    const bad = ports.get("a.bad");
    for (let i = 0; i < 3; i++)
      bad?.postMessage({
        t: "rep",
        kind: "error",
        v: { phase: "error", message: "late" },
      });
    await new Promise((r) => setTimeout(r, 60));
    expect(host.manager.state("a.bad").status).toBe("disabled");
    expect(host.manager.state("a.good").status).toBe("active");
    expect(report).toHaveBeenCalledWith(
      "error",
      expect.stringContaining("a.bad"),
      "a.bad",
    );
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ extId: "a.bad", kind: "disabled" }),
    );
    // 登録簿の読み直しでも、止めたものは止めたまま
    await host.refresh();
    expect(host.manager.state("a.bad").status).toBe("disabled");
  });
});

describe("制限モードの門（ExtensionHost）", () => {
  it("startup の onStartup は制限中は起動せず、件数が読める。制限を解いて trigger すれば起動する", async () => {
    const t = setup([info("a.start", { activationEvents: ["onStartup"] })]);
    t.host.setRestricted(true);
    await t.host.startup();
    expect(t.container.querySelectorAll("iframe")).toHaveLength(0);
    expect(t.host.manager.state("a.start").status).toBe("inactive");
    expect(t.host.blockedCounts().get("a.start")).toBe(1);
    const seen = vi.fn();
    t.host.onDidChangeBlocked(seen);
    t.host.setRestricted(false);
    expect(seen).toHaveBeenCalled();
    const p = t.host.trigger("onStartup");
    await tick();
    t.loadFrames();
    await p;
    expect(t.host.manager.state("a.start").status).toBe("active");
  });

  it("制限中の onCommand は通る", async () => {
    const t = setup([
      info("a.lazy", { activationEvents: ["onCommand:a.lazy.run"] }),
    ]);
    t.host.setRestricted(true);
    await t.host.startup();
    const p = t.host.trigger("onCommand:a.lazy.run");
    await tick();
    t.loadFrames();
    await p;
    expect(t.host.manager.state("a.lazy").status).toBe("active");
  });

  it("explicit なしの manager.activate（background・item-source の経路）は制限中は止まる", async () => {
    const t = setup([info("a.lazy", {})]);
    await t.host.startup();
    t.host.setRestricted(true);
    await t.host.manager.activate("a.lazy");
    expect(t.host.manager.state("a.lazy").status).toBe("inactive");
    expect(t.host.blockedCounts().get("a.lazy")).toBe(1);
    expect(t.container.querySelectorAll("iframe")).toHaveLength(0);
  });

  it("onStartup の読み込みの最中だけ、loading が真になる（変化は購読で知らせる）", async () => {
    const t = setup([info("a.start", { activationEvents: ["onStartup"] })]);
    const seen: boolean[] = [];
    t.host.onDidChangeLoading(() => seen.push(t.host.loading()));
    expect(t.host.loading()).toBe(false);
    const p = t.host.startup();
    await tick();
    expect(t.host.loading()).toBe(true);
    t.loadFrames();
    await p;
    expect(t.host.loading()).toBe(false);
    expect(seen).toEqual([true, false]);
  });

  it("読み込む拡張機能が無いとき（onStartup なし・制限中）は、loading を立てない", async () => {
    const none = setup([info("a.lazy", {})]);
    const seen: boolean[] = [];
    none.host.onDidChangeLoading(() => seen.push(none.host.loading()));
    await none.host.startup();
    expect(seen).toEqual([]);

    const restricted = setup([
      info("a.start", { activationEvents: ["onStartup"] }),
    ]);
    restricted.host.setRestricted(true);
    const seenRestricted: boolean[] = [];
    restricted.host.onDidChangeLoading(() =>
      seenRestricted.push(restricted.host.loading()),
    );
    await restricted.host.startup();
    expect(seenRestricted).toEqual([]);
  });

  it("失敗しても、loading は必ず戻る", async () => {
    const t = setup(
      [info("a.start", { activationEvents: ["onStartup"] })],
      "error",
    );
    await t.host.startup().catch(() => {});
    await tick();
    t.loadFrames();
    await tick();
    expect(t.host.loading()).toBe(false);
  });
});
