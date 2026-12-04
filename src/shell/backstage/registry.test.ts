// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { createContext } from "../when/context";
import { registerCoreBackstage } from "./core";
import { type BackstagePage, createBackstageRegistry } from "./registry";

function setup() {
  const ctx = createContext();
  const problems: unknown[] = [];
  const registry = createBackstageRegistry(ctx, (p) => problems.push(p));
  return { ctx, problems, registry };
}

function page(id: string, extra: Partial<BackstagePage> = {}): BackstagePage {
  return {
    id,
    title: { ja: id, en: id },
    icon: "$(file)",
    order: 100,
    page: () => null,
    source: "test",
    ...extra,
  };
}

describe("BackstageRegistry", () => {
  it("register で足したタブが get・list に出る。コアの変更は要らない", () => {
    const { registry } = setup();
    registry.register(page("theme"));
    expect(registry.get("theme")?.id).toBe("theme");
    expect(registry.list().map((e) => e.page.id)).toEqual(["theme"]);
  });

  it("id の重複は拒否し、先に登録したものを壊さない", () => {
    const { registry } = setup();
    registry.register(page("a", { title: { ja: "先", en: "first" } }));
    expect(() =>
      registry.register(page("a", { title: { ja: "後", en: "second" } })),
    ).toThrow();
    expect(registry.get("a")?.title).toEqual({ ja: "先", en: "first" });
    expect(registry.list()).toHaveLength(1);
  });

  it("解除すると消え、解除は何度呼んでも 1 回分", () => {
    const { registry } = setup();
    const d = registry.register(page("a"));
    registry.register(page("b"));
    d.dispose();
    d.dispose();
    expect(registry.list().map((e) => e.page.id)).toEqual(["b"]);
    // 解除したあとは、同じ id を登録し直せる
    registry.register(page("a"));
    expect(registry.list().map((e) => e.page.id)).toEqual(["b", "a"]);
  });

  it("order の小さい順。同じ order は登録順", () => {
    const { registry } = setup();
    registry.register(page("c", { order: 20 }));
    registry.register(page("a", { order: 10 }));
    registry.register(page("d", { order: 20 }));
    registry.register(page("b", { order: 10 }));
    expect(registry.list().map((e) => e.page.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("when が偽のタブは、消さずに enabled = false で返す。真に戻ると enabled = true", () => {
    const { registry, ctx } = setup();
    registry.register(page("x", { when: "projectOpen" }));
    registry.register(page("y"));
    const enabled = () =>
      Object.fromEntries(registry.list().map((e) => [e.page.id, e.enabled]));
    expect(enabled()).toEqual({ x: false, y: true });
    ctx.set("projectOpen", true);
    expect(enabled()).toEqual({ x: true, y: true });
  });

  it("正しくない when 式は、問題として報告し、無効として返す", () => {
    const { registry, problems } = setup();
    registry.register(page("bad", { when: "&& &&" }));
    expect(registry.list()[0]?.enabled).toBe(false);
    expect(problems).toHaveLength(1);
  });

  it("登録・解除で購読者に知らせる。購読の解除後は呼ばない", () => {
    const { registry } = setup();
    const listener = vi.fn();
    const off = registry.subscribe(listener);
    const d = registry.register(page("a"));
    d.dispose();
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    registry.register(page("b"));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("source を指定して、まとめて解除できる", () => {
    const { registry } = setup();
    registry.register(page("a", { source: "feature.x" }));
    registry.register(page("b", { source: "feature.x" }));
    registry.register(page("c", { source: "core" }));
    registry.unregister("feature.x");
    expect(registry.list().map((e) => e.page.id)).toEqual(["c"]);
  });
});

describe("実行項目（action）", () => {
  it("action のタブは、page を持たず、コマンドの ID を持つ", () => {
    const { registry } = setup();
    const { page: _page, ...rest } = page("run");
    registry.register({ ...rest, action: "core.project.new" });
    expect(registry.get("run")?.action).toBe("core.project.new");
    expect(registry.get("run")?.page).toBeUndefined();
  });

  it("page と action の両方、またはどちらも無い宣言は拒否する", () => {
    const { registry } = setup();
    expect(() => registry.register(page("both", { action: "x" }))).toThrow();
    const { page: _page, ...none } = page("none");
    expect(() => registry.register(none)).toThrow();
    expect(registry.list()).toHaveLength(0);
  });
});

describe("コアのタブ", () => {
  it("new・open・save・saveAs は実行項目、import・export はページを持つ", () => {
    const { registry } = setup();
    registerCoreBackstage(registry);
    expect(
      Object.fromEntries(
        registry
          .list()
          .map((e) => [e.page.id, e.page.action ?? typeof e.page.page]),
      ),
    ).toEqual({
      new: "core.project.new",
      open: "core.project.open",
      save: "core.project.save",
      saveAs: "core.project.saveAs",
      import: "function",
      export: "function",
    });
  });

  it("new・open・save・saveAs(0〜3)・import(10)・export(20) を、この並びで登録する", () => {
    const { registry } = setup();
    registerCoreBackstage(registry);
    expect(registry.list().map((e) => [e.page.id, e.page.order])).toEqual([
      ["new", 0],
      ["open", 1],
      ["save", 2],
      ["saveAs", 3],
      ["import", 10],
      ["export", 20],
    ]);
  });

  it("import・export は、プロジェクトを開いているときだけ有効。new・open はいつでも、save・saveAs・import・export は、プロジェクトを開いているときだけ", () => {
    const { registry, ctx } = setup();
    registerCoreBackstage(registry);
    const enabled = () =>
      Object.fromEntries(registry.list().map((e) => [e.page.id, e.enabled]));
    expect(enabled()).toEqual({
      new: true,
      open: true,
      save: false,
      saveAs: false,
      import: false,
      export: false,
    });
    ctx.set("projectOpen", true);
    expect(enabled()).toEqual({
      new: true,
      open: true,
      save: true,
      saveAs: true,
      import: true,
      export: true,
    });
  });

  it("2 回呼んでも重複しない", () => {
    const { registry } = setup();
    registerCoreBackstage(registry);
    registerCoreBackstage(registry);
    expect(registry.list()).toHaveLength(6);
  });

  it("コアのタブの後ろへ、別のタブを足せる", () => {
    const { registry } = setup();
    registerCoreBackstage(registry);
    registry.register(page("theme", { order: 30 }));
    expect(registry.list().map((e) => e.page.id)).toEqual([
      "new",
      "open",
      "save",
      "saveAs",
      "import",
      "export",
      "theme",
    ]);
  });
});
