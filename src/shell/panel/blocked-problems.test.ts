import { createRoot, createSignal } from "solid-js";
import { describe, expect, it } from "vitest";
import type { ExtensionRow } from "../extensions/store";
import type { TrustPhase, TrustState } from "../trust/store";
import { createBlockedProblems } from "./blocked-problems";

function row(id: string, over: Partial<ExtensionRow> = {}): ExtensionRow {
  return {
    id,
    name: id,
    version: "1.0.0",
    publisher: null,
    description: null,
    icon: null,
    readme: null,
    changelog: null,
    status: "enabled",
    disabledReason: null,
    origin: "installed",
    problems: [],
    permissions: [{ permission: "python.spawn", risk: "code" }],
    ...over,
  };
}

function setup(rows: ExtensionRow[], phase: TrustPhase = "undecided") {
  const [list, setList] = createSignal(rows);
  let state: TrustState = {
    phase,
    folder: "/p",
    asking: false,
    blocked: new Map(),
  };
  const listeners = new Set<() => void>();
  const trust = {
    state: () => state,
    subscribe(l: () => void) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
  const setPhase = (next: TrustPhase) => {
    state = { ...state, phase: next };
    for (const l of [...listeners]) l();
  };
  const blocked = createBlockedProblems({
    trust,
    extensions: { rows: list },
  });
  return { blocked, setPhase, setList };
}

const ids = (b: ReturnType<typeof setup>["blocked"]) =>
  b.groups().map((g) => g.extId);

describe("blocked-problems", () => {
  it("制限中は、python.spawn を宣言した有効な拡張機能ごとに start_blocked が出る", () => {
    createRoot((dispose) => {
      const { blocked } = setup([
        row("a.one"),
        row("b.two"),
        row("c.off", { status: "disabled" }),
      ]);
      expect(ids(blocked)).toEqual(["a.one", "b.two"]);
      const item = blocked.groups()[0]?.items[0];
      expect(item?.code).toBe("start_blocked");
      expect(item?.actions).toEqual(["chooseTrust"]);
      dispose();
    });
  });

  it("python.spawn を宣言しない拡張機能には出ない", () => {
    createRoot((dispose) => {
      const { blocked } = setup([row("a.plain", { permissions: [] })]);
      expect(ids(blocked)).toEqual([]);
      dispose();
    });
  });

  it("信頼すると消え、制限に戻ると出る", () => {
    createRoot((dispose) => {
      const { blocked, setPhase } = setup([row("a.one")]);
      expect(ids(blocked)).toEqual(["a.one"]);
      setPhase("trusted");
      expect(ids(blocked)).toEqual([]);
      setPhase("chosen");
      expect(ids(blocked)).toEqual(["a.one"]);
      dispose();
    });
  });

  it("制限していないときは出ない", () => {
    createRoot((dispose) => {
      const { blocked } = setup([row("a.one")], "unrestricted");
      expect(ids(blocked)).toEqual([]);
      dispose();
    });
  });

  it("失敗応答の start_blocked も同じ問題になり、重複しない", () => {
    createRoot((dispose) => {
      const { blocked } = setup([row("a.one")]);
      blocked.reportFailure("a.one", { reason: "start_blocked" });
      blocked.reportFailure("a.one", { reason: "start_blocked" });
      expect(blocked.groups()).toHaveLength(1);
      expect(blocked.groups()[0]?.items).toHaveLength(1);
      dispose();
    });
  });

  it("宣言から導けない拡張機能も、失敗応答があれば出る。信頼で消える", () => {
    createRoot((dispose) => {
      const { blocked, setPhase } = setup([]);
      blocked.reportFailure("x.ext", { reason: "start_blocked" });
      expect(ids(blocked)).toEqual(["x.ext"]);
      setPhase("trusted");
      expect(ids(blocked)).toEqual([]);
      dispose();
    });
  });

  it("start_blocked 以外の失敗は無視する", () => {
    createRoot((dispose) => {
      const { blocked } = setup([]);
      blocked.reportFailure("x.ext", { reason: "crashed" });
      blocked.reportFailure("x.ext", undefined);
      expect(ids(blocked)).toEqual([]);
      dispose();
    });
  });
});
