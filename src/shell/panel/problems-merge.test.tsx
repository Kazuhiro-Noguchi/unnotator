// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { ExtensionEntryDto, ProblemDto } from "../../ipc";
import { ExtensionsView } from "../extensions/ExtensionsView";
import { createFakePort } from "../extensions/port";
import { createExtensionSelection } from "../extensions/selection";
import { createExtensionStore, type ExtensionRow } from "../extensions/store";
import { registerCoreViews } from "../layout/core-views";
import { createViewRegistry } from "../layout/views";
import { createProblems } from "../problems";
import { createStatusStore } from "../status/store";
import { makeProblemSink } from "../testing/fakes";
import { createContext } from "../when/context";
import {
  createShellProblemGroups,
  groupRegistryProblems,
  groupShellProblems,
} from "./problems-merge";
import { registerPanelViews } from "./register";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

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
    permissions: [],
    ...over,
  };
}

function entry(
  id: string,
  problems: { kind: string; message: string }[] = [],
): ExtensionEntryDto {
  return {
    id,
    version: "1.0.0",
    origin: "installed",
    status: "enabled",
    installed_versions: ["1.0.0"],
    problems: problems.map((p) => ({
      extension_id: id,
      version: "1.0.0",
      pointer: "",
      detail: null,
      ...p,
    })),
    porters: [],
    declared_permissions: [],
  } as ExtensionEntryDto;
}

function py(extId: string, code: string): ProblemDto {
  return {
    extension_id: extId,
    version: null,
    kind: "pythonWorker",
    pointer: "python",
    message: code,
    detail: "{}",
  } as ProblemDto;
}

describe("groupRegistryProblems", () => {
  it("依存の不足・版の不一致・マニフェストの不正を、種類ごとの説明にする", () => {
    const groups = groupRegistryProblems([
      row("b.ext", {
        problems: [
          { kind: "manifestSchema", message: "bad <b>x</b>" },
          { kind: "dependencyVersion", message: "needs >=2" },
        ],
      }),
      row("a.ext", { problems: [{ kind: "missingDependency", message: "m" }] }),
      row("ok.ext"),
    ]);
    expect(groups.map((g) => g.extId)).toEqual(["a.ext", "b.ext"]);
    const a = groups[0]?.items[0];
    expect(a).toMatchObject({
      source: "registry",
      extId: "a.ext",
      titleKey: "problems.registry.missingDependency.title",
      actions: ["openExtension"],
    });
    const b = groups[1]?.items;
    expect(b?.map((i) => i.titleKey)).toEqual([
      "problems.registry.manifestInvalid.title",
      "problems.registry.versionMismatch.title",
    ]);
    // 登録簿の文は、詳細に、そのままの文字で入る。
    expect(b?.[0]?.detail).toBe("bad <b>x</b>");
  });
});

describe("groupShellProblems", () => {
  it("有効化の失敗・拒否・無効化・無応答を、拡張機能（source）ごとにまとめる。ログ・警告は問題にしない", () => {
    const store = createProblems(() => 1);
    store.report({
      code: "extension.failure",
      source: "x.ext",
      message: "boom",
    });
    store.report({
      code: "extension.rejected",
      source: "x.ext",
      message: "no",
    });
    store.report({ code: "extension.log", source: "x.ext", message: "log" });
    store.report({ code: "extension.warning", source: "y.ext", message: "w" });
    store.report({ code: "extension.disabled", source: "y.ext", message: "d" });
    store.report({
      code: "settings.invalid",
      source: "settings",
      message: "s",
    });
    const groups = groupShellProblems(store.list());
    expect(groups.map((g) => [g.extId, g.items.map((i) => i.code)])).toEqual([
      ["x.ext", ["extension.failure", "extension.rejected"]],
      ["y.ext", ["extension.disabled"]],
    ]);
    expect(groups[0]?.items[0]).toMatchObject({
      source: "shell",
      titleKey: "problems.shell.failure.title",
      detail: "boom",
    });
    expect(groups[0]?.items[0]?.actions).toEqual([
      "openExtension",
      "openOutput",
    ]);
  });

  it("文は浄化して詳細に入れる", () => {
    const groups = groupShellProblems([
      {
        code: "extension.failure",
        source: "x.ext",
        message: "a‮b\u0007",
        at: 1,
        count: 1,
      },
    ]);
    expect(groups[0]?.items[0]?.detail).toBe("ab");
  });
});

describe("createShellProblemGroups", () => {
  it("シェルの問題の変化に追従する", () => {
    const store = createProblems(() => 1);
    const shell = createShellProblemGroups(store);
    expect(shell.groups()).toEqual([]);
    store.report({
      code: "extension.failure",
      source: "x.ext",
      message: "boom",
    });
    expect(shell.groups().map((g) => g.extId)).toEqual(["x.ext"]);
    store.clear();
    expect(shell.groups()).toEqual([]);
    shell.dispose();
  });
});

async function setup(options: {
  entries: ExtensionEntryDto[];
  problems?: ProblemDto[];
  shell?: ReturnType<typeof createProblems>;
  onOpenExtension?: (id: string) => void;
}) {
  const ctx = createContext();
  const { sink } = makeProblemSink();
  const views = createViewRegistry(ctx, sink);
  registerCoreViews(views, { createNew: vi.fn(), openFolder: vi.fn() });
  const fake = createFakePort({
    list: async () => options.entries,
    problems: async () => options.problems ?? [],
    permissions: async () => ({ declared: [], granted: [] }) as never,
  });
  const extensions = createExtensionStore({ port: fake.port });
  await extensions.refresh();
  const reg = registerPanelViews({
    views,
    port: fake.port,
    extensions,
    status: createStatusStore(),
    ctx,
    shellProblems: options.shell,
    onOpenExtension: options.onOpenExtension,
  });
  const view = views.get("problems");
  if (!view) throw new Error("problems view is not registered");
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => view.render(), root);
  await flush();
  return { fake, root, reg, extensions };
}

const groupIds = (root: HTMLElement) =>
  [...root.querySelectorAll(".problem-group")].map((g) =>
    g.getAttribute("data-ext-id"),
  );

describe("問題ビュー: 出どころの統合", () => {
  it("登録簿・シェル・Python の問題が、拡張機能ごとに 1 つのグループにまとまる", async () => {
    const shell = createProblems(() => 1);
    shell.report({
      code: "extension.failure",
      source: "a.ext",
      message: "boom",
    });
    const s = await setup({
      entries: [
        entry("a.ext", [{ kind: "missingDependency", message: "dep" }]),
        entry("b.ext", [{ kind: "dependencyVersion", message: "ver" }]),
      ],
      problems: [py("a.ext", "crashed")],
      shell,
    });
    expect(groupIds(s.root)).toEqual(["a.ext", "b.ext"]);
    const a = s.root.querySelector('.problem-group[data-ext-id="a.ext"]');
    const sources = [...(a?.querySelectorAll(".problem-row") ?? [])].map((r) =>
      r.getAttribute("data-source"),
    );
    expect(sources.sort()).toEqual(["python", "registry", "shell"]);
    expect(a?.querySelector(".problem-group-count")?.textContent).toBe(
      t("problems.count").replace("{count}", "3"),
    );
  });

  it("シェルの問題が増えると、行が増える", async () => {
    const shell = createProblems(() => 1);
    const s = await setup({ entries: [entry("a.ext")], shell });
    expect(groupIds(s.root)).toEqual([]);
    shell.report({
      code: "extension.rejected",
      source: "a.ext",
      message: "no",
    });
    await flush();
    expect(groupIds(s.root)).toEqual(["a.ext"]);
  });

  it("名前（<b>）は文字のまま出る", async () => {
    const e = entry("a.ext", [{ kind: "manifestSchema", message: "<b>x</b>" }]);
    (e as { display_name?: string }).display_name = "<i>Name</i>";
    const s = await setup({ entries: [e] });
    expect(s.root.querySelector(".problem-group-name")?.textContent).toBe(
      "<i>Name</i>",
    );
    expect(s.root.querySelector(".problem-group i")).toBeNull();
    expect(s.root.querySelector(".problem-group b")).toBeNull();
  });

  it("[拡張機能を開く] で、その拡張機能の ID を渡す", async () => {
    const onOpenExtension = vi.fn();
    const s = await setup({
      entries: [entry("a.ext", [{ kind: "missingDependency", message: "m" }])],
      onOpenExtension,
    });
    const open = [...s.root.querySelectorAll("button")].find(
      (b) => b.textContent === t("problems.action.openExtension"),
    );
    open?.click();
    expect(onOpenExtension).toHaveBeenCalledWith("a.ext");
  });

  it("onOpenExtension が無ければ、そのボタンは出さない", async () => {
    const s = await setup({
      entries: [entry("a.ext", [{ kind: "missingDependency", message: "m" }])],
    });
    expect(
      [...s.root.querySelectorAll("button")].some(
        (b) => b.textContent === t("problems.action.openExtension"),
      ),
    ).toBe(false);
  });
});

describe("問題の行からサイドバーの拡張機能へ（FR-023）", () => {
  it("選ぶと、該当の行が選ばれ、詳細が開く", async () => {
    const fake = createFakePort({
      list: async () => [entry("a.ext"), entry("b.ext")],
      permissions: async () => ({ declared: [], granted: [] }) as never,
    });
    const store = createExtensionStore({ port: fake.port });
    await store.refresh();
    const selection = createExtensionSelection();
    const root = document.createElement("div");
    document.body.append(root);
    dispose = render(
      () => (
        <ExtensionsView
          store={store}
          onInstall={() => {}}
          port={fake.port}
          selection={selection}
        />
      ),
      root,
    );
    await flush();
    const rowOf = (id: string) =>
      root.querySelector(`.extension-row[data-extension-id="${id}"]`);
    expect(rowOf("b.ext")?.getAttribute("aria-current")).toBeNull();
    selection.select("b.ext");
    await flush();
    expect(rowOf("b.ext")?.getAttribute("aria-current")).toBe("true");
    expect(rowOf("a.ext")?.getAttribute("aria-current")).toBeNull();
    expect(document.querySelector(".extension-detail")).not.toBeNull();
    expect(document.querySelector(".extension-detail h3")?.textContent).toBe(
      "b.ext",
    );
  });

  it("閉じたあとに、同じ拡張機能をもう一度選ぶと、また開く", async () => {
    const fake = createFakePort({
      list: async () => [entry("a.ext")],
      permissions: async () => ({ declared: [], granted: [] }) as never,
    });
    const store = createExtensionStore({ port: fake.port });
    await store.refresh();
    const selection = createExtensionSelection();
    const root = document.createElement("div");
    document.body.append(root);
    dispose = render(
      () => (
        <ExtensionsView
          store={store}
          onInstall={() => {}}
          port={fake.port}
          selection={selection}
        />
      ),
      root,
    );
    await flush();
    selection.select("a.ext");
    await flush();
    const close = document.querySelector(
      ".overlay .icon-button",
    ) as HTMLButtonElement;
    close.click();
    await flush();
    expect(document.querySelector(".extension-detail")).toBeNull();
    selection.select("a.ext");
    await flush();
    expect(document.querySelector(".extension-detail")).not.toBeNull();
  });
});
