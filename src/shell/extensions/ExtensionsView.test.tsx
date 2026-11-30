// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { ExtensionEntryDto } from "../../ipc";
import { createCommandRegistry } from "../commands/registry";
import { registerCoreViews } from "../layout/core-views";
import { createViewRegistry } from "../layout/views";
import { coreRibbon } from "../ribbon/core-ribbon";
import { createRibbonModel } from "../ribbon/model";
import { makeProblemSink } from "../testing/fakes";
import { createContext } from "../when/context";
import { createFakePort } from "./port";
import { registerExtensionsView } from "./register";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function entry(over: Partial<ExtensionEntryDto> = {}): ExtensionEntryDto {
  return {
    id: "acme.tool",
    version: "1.2.3",
    origin: "installed",
    status: "enabled",
    installed_versions: ["1.2.3"],
    problems: [],
    declared_permissions: [],
    ...over,
  } as ExtensionEntryDto;
}

function setup(list: ExtensionEntryDto[] = []) {
  const ctx = createContext();
  const { sink } = makeProblemSink();
  const views = createViewRegistry(ctx, sink);
  registerCoreViews(views, { createNew: vi.fn(), openFolder: vi.fn() });
  const fake = createFakePort({ list: async () => list });
  const onInstall = vi.fn();
  const root = document.createElement("div");
  document.body.append(root);
  const mount = () => {
    const view = views.get("extensions");
    if (!view) throw new Error("extensions view is not registered");
    dispose = render(() => view.render(), root);
  };
  return { ctx, sink, views, fake, onInstall, root, mount };
}

describe("サイドバー「拡張機能」の骨格", () => {
  it("register すると、空の状態の案内が中身に差し替わる", async () => {
    const s = setup([entry()]);
    s.mount();
    expect(s.root.textContent).toContain(t("empty.extensions"));
    dispose?.();
    s.root.innerHTML = "";

    const reg = registerExtensionsView({
      views: s.views,
      port: s.fake.port,
      onInstall: s.onInstall,
    });
    s.mount();
    await flush();
    expect(s.root.textContent).not.toContain(t("empty.extensions"));
    expect(s.root.querySelector(".extensions-view")).not.toBeNull();
    reg.dispose();
  });

  it("導入ゼロなら、空の状態の案内と [導入…] が出て、押すと onInstall が呼ばれる", async () => {
    const s = setup([]);
    const reg = registerExtensionsView({
      views: s.views,
      port: s.fake.port,
      onInstall: s.onInstall,
    });
    s.mount();
    await flush();
    expect(s.root.textContent).toContain(t("extensions.empty"));
    const buttons = [
      ...s.root.querySelectorAll<HTMLButtonElement>(".extensions-empty button"),
    ];
    expect(buttons.map((b) => b.textContent)).toEqual([
      t("extensions.install"),
    ]);
    buttons[0]?.click();
    expect(s.onInstall).toHaveBeenCalledTimes(1);
    reg.dispose();
  });

  it("行は、名前・発行元・状態の印だけを出す（版は詳細に出す）", async () => {
    const s = setup([
      entry({
        display_name: "Acme Tool",
        publisher: "Acme Inc.",
        description: "ひみつの説明",
      }),
      entry({ id: "b.c", version: "2.0.0", status: "disabled" }),
    ]);
    const reg = registerExtensionsView({
      views: s.views,
      port: s.fake.port,
      onInstall: s.onInstall,
    });
    s.mount();
    await flush();
    const rows = [...s.root.querySelectorAll<HTMLElement>(".extension-row")];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("Acme Tool");
    expect(rows[0]?.textContent).not.toContain("1.2.3");
    expect(rows[0]?.textContent).toContain("Acme Inc.");
    expect(rows[0]?.textContent).toContain(t("extensions.status.enabled"));
    expect(rows[0]?.textContent).not.toContain("ひみつの説明");
    expect(rows[1]?.textContent).toContain(t("extensions.status.disabled"));
    // ツールバーにも [導入…] がある
    expect(
      s.root.querySelector<HTMLButtonElement>(".extensions-toolbar button")
        ?.textContent,
    ).toBe(t("extensions.install"));
    reg.dispose();
  });

  it("名前に含まれる HTML は、文字のまま出る", async () => {
    const s = setup([entry({ display_name: "<b>x</b>" })]);
    const reg = registerExtensionsView({
      views: s.views,
      port: s.fake.port,
      onInstall: s.onInstall,
    });
    s.mount();
    await flush();
    expect(s.root.querySelector(".extension-row b")).toBeNull();
    expect(s.root.querySelector(".extension-row")?.textContent).toContain(
      "<b>x</b>",
    );
    reg.dispose();
  });

  it("dispose すると、コアの空の状態に戻る", () => {
    const s = setup();
    const reg = registerExtensionsView({
      views: s.views,
      port: s.fake.port,
      onInstall: s.onInstall,
    });
    reg.dispose();
    s.mount();
    expect(s.root.textContent).toContain(t("empty.extensions"));
  });

  it("リボンには何も足さない（タブ・コマンドが増えない）", () => {
    const s = setup();
    const commands = createCommandRegistry({
      ctx: s.ctx,
      report: s.sink,
      notify: vi.fn(),
    });
    const ribbon = createRibbonModel({
      core: coreRibbon(),
      ctx: s.ctx,
      commands,
      report: s.sink,
    });
    const before = JSON.stringify(ribbon.tabs());
    const commandCount = commands.list().length;
    const reg = registerExtensionsView({
      views: s.views,
      port: s.fake.port,
      onInstall: s.onInstall,
    });
    expect(JSON.stringify(ribbon.tabs())).toBe(before);
    expect(commands.list()).toHaveLength(commandCount);
    reg.dispose();
  });
});
