// @vitest-environment happy-dom
// 推奨の案内は、自動では何もしない（SC-004・FR-013）。導入・有効化・権限の付与は、利用者の操作でだけ起きる。
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { ExtensionCheck, ExtensionEntryDto } from "../../ipc";
import { registerCoreViews } from "../layout/core-views";
import { createViewRegistry } from "../layout/views";
import { makeProblemSink } from "../testing/fakes";
import { createContext } from "../when/context";
import { InstallDialog } from "./InstallDialog";
import { createInstallFlow } from "./install-flow";
import { createFakePort, type ExtensionsPort, type FakePort } from "./port";
import { registerExtensionsView } from "./register";
import { summary } from "./testing";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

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

const RECOMMENDED: ExtensionCheck = {
  missing: [
    { id: "rec.missing", version: "^1.0.0" },
    { id: "rec.off", version: "*" },
  ],
  version_mismatch: [{ id: "rec.old", required: "^2.0.0", installed: "1.0.0" }],
  warnings: [],
};

function setup(
  over: Partial<ExtensionsPort> = {},
  entries: ExtensionEntryDto[] = [
    entry({
      id: "rec.off",
      status: "disabled",
      disabled_reason: "user_disabled",
    }),
    entry({ id: "rec.old" }),
  ],
) {
  const ctx = createContext();
  const { sink } = makeProblemSink();
  const views = createViewRegistry(ctx, sink);
  registerCoreViews(views, { createNew: vi.fn(), openFolder: vi.fn() });
  const fake = createFakePort({
    list: async () => entries,
    checkRecommended: async () => RECOMMENDED,
    ...over,
  });
  const onInstall = vi.fn();
  const notify = vi.fn();
  let folder: string | null = "/p/one";
  const listeners = new Set<() => void>();
  const reg = registerExtensionsView({
    views,
    port: fake.port,
    onInstall,
    notify,
    projectFolder: {
      get: () => folder,
      subscribe: (l) => {
        listeners.add(l);
        return () => void listeners.delete(l);
      },
    },
  });
  const root = document.createElement("div");
  document.body.append(root);
  const view = views.get("extensions");
  if (!view) throw new Error("extensions view is not registered");
  dispose = render(() => view.render(), root);
  return {
    fake,
    reg,
    root,
    onInstall,
    notify,
    setFolder(next: string | null) {
      folder = next;
      for (const l of listeners) l();
    },
  };
}

const names = (fake: FakePort) => fake.calls.map((c) => c.name);
const MUTATING = [
  "install",
  "inspect",
  "setEnabled",
  "consent",
  "revoke",
  "remove",
  "trustSet",
];
const rec = (root: HTMLElement, id: string) =>
  root.querySelector<HTMLElement>(`[data-recommendation-id="${id}"]`);

describe("推奨の案内: 表示", () => {
  it("3 種類の行（未導入・無効・版の不一致）を出す。読み込みと表示で、変更する port の関数は一度も呼ばれない", async () => {
    const s = setup();
    await flush();
    expect(rec(s.root, "rec.missing")?.dataset.kind).toBe("missing");
    expect(rec(s.root, "rec.off")?.dataset.kind).toBe("disabled");
    expect(rec(s.root, "rec.old")?.dataset.kind).toBe("version_mismatch");
    expect(s.root.textContent).toContain(t("extensions.recommendations.title"));
    expect(names(s.fake).filter((n) => MUTATING.includes(n))).toEqual([]);
    expect(s.onInstall).not.toHaveBeenCalled();
    s.reg.dispose();
  });

  it("行ごとに、[導入…]（未導入・版違い）・[有効にする]（無効）・[閉じる] が出る", async () => {
    const s = setup();
    await flush();
    const buttons = (id: string) =>
      [...(rec(s.root, id)?.querySelectorAll("button") ?? [])].map(
        (b) => b.textContent,
      );
    expect(buttons("rec.missing")).toEqual([
      t("extensions.recommendations.install"),
      t("extensions.recommendations.dismiss"),
    ]);
    expect(buttons("rec.off")).toEqual([
      t("extensions.recommendations.enable"),
      t("extensions.recommendations.dismiss"),
    ]);
    expect(buttons("rec.old")).toEqual([
      t("extensions.recommendations.install"),
      t("extensions.recommendations.dismiss"),
    ]);
    s.reg.dispose();
  });

  it("推奨が無いとき（満たされている・extensions.json が無い）は、節を出さない", async () => {
    const s = setup({
      checkRecommended: async () => ({
        missing: [],
        version_mismatch: [],
        warnings: [],
      }),
    });
    await flush();
    expect(s.root.querySelector(".recommendations")).toBeNull();
    s.reg.dispose();
  });

  it("プロジェクトを開いていないときは、推奨を読まず、節を出さない", async () => {
    const s = setup();
    s.setFolder(null);
    await flush();
    expect(s.root.querySelector(".recommendations")).toBeNull();
    s.reg.dispose();
  });

  it("壊れているとき（warnings）は「推奨の一覧を読めませんでした」と出す", async () => {
    const s = setup({
      checkRecommended: async () => ({
        missing: [],
        version_mismatch: [],
        warnings: [{ why: "bad json" }],
      }),
    });
    await flush();
    expect(
      s.root.querySelector(".recommendations-unreadable")?.textContent,
    ).toBe(t("extensions.recommendations.unreadable"));
    expect(t("extensions.recommendations.unreadable", "ja")).toBe(
      "推奨の一覧を読めませんでした",
    );
    expect(s.root.querySelector(".recommendation-row")).toBeNull();
    s.reg.dispose();
  });

  it("プロジェクトの切り替え・拡張機能の変更で読み直す", async () => {
    const s = setup();
    await flush();
    const count = () =>
      s.fake.calls.filter((c) => c.name === "checkRecommended").length;
    const before = count();
    s.setFolder("/p/two");
    await flush();
    expect(count()).toBeGreaterThan(before);
    expect(
      s.fake.calls.filter((c) => c.name === "recommendationsDismissed").at(-1)
        ?.args,
    ).toEqual(["/p/two"]);
    const mid = count();
    s.fake.emit("extensionsChanged", {} as never);
    await new Promise((r) => setTimeout(r, 120));
    await flush();
    expect(count()).toBeGreaterThan(mid);
    s.reg.dispose();
  });

  it("推奨の文字列（ID・範囲）は、文字として出す", async () => {
    const s = setup({
      checkRecommended: async () => ({
        missing: [{ id: `<img src=x onerror=alert(1)>`, version: "<b>1</b>" }],
        version_mismatch: [],
        warnings: [],
      }),
    });
    await flush();
    expect(s.root.querySelector(".recommendations img")).toBeNull();
    expect(s.root.querySelector(".recommendations b")).toBeNull();
    expect(s.root.querySelector(".recommendations")?.textContent).toContain(
      "<img",
    );
    s.reg.dispose();
  });
});

describe("推奨の案内: ボタンは利用者の操作でだけ働き、権限の同意は取らない", () => {
  it("[導入…] は、ファイル選択（onInstall）を開くだけ。port の変更系は呼ばない", async () => {
    const s = setup();
    await flush();
    rec(s.root, "rec.missing")
      ?.querySelector<HTMLButtonElement>("button.recommendation-install")
      ?.click();
    await flush();
    expect(s.onInstall).toHaveBeenCalledTimes(1);
    expect(names(s.fake).filter((n) => MUTATING.includes(n))).toEqual([]);
    s.reg.dispose();
  });

  it("[有効にする] は setEnabled(id, true) だけを呼ぶ。consent も install も呼ばない", async () => {
    const s = setup();
    await flush();
    rec(s.root, "rec.off")
      ?.querySelector<HTMLButtonElement>("button.recommendation-enable")
      ?.click();
    await flush();
    const mutating = s.fake.calls.filter((c) => MUTATING.includes(c.name));
    expect(mutating).toEqual([{ name: "setEnabled", args: ["rec.off", true] }]);
    s.reg.dispose();
  });

  it("[有効にする] が失敗したら、通知する", async () => {
    const s = setup({
      setEnabled: async () => {
        throw new Error("boom");
      },
    });
    await flush();
    rec(s.root, "rec.off")
      ?.querySelector<HTMLButtonElement>("button.recommendation-enable")
      ?.click();
    await flush();
    expect(s.notify).toHaveBeenCalledWith(
      "error",
      t("extensions.list.toggleFailed"),
    );
    s.reg.dispose();
  });

  it("[閉じる] は、その行を外し、閉じた記録だけを書く。「推奨を表示」で戻る", async () => {
    let dismissed: string[] = [];
    const s = setup({
      recommendationsDismissed: async () => dismissed,
      recommendationsDismiss: async (_folder, id, on) => {
        dismissed = on ? [...dismissed, id] : dismissed.filter((d) => d !== id);
      },
    });
    await flush();
    rec(s.root, "rec.missing")
      ?.querySelector<HTMLButtonElement>("button.recommendation-dismiss")
      ?.click();
    await flush();
    expect(rec(s.root, "rec.missing")).toBeNull();
    expect(names(s.fake).filter((n) => MUTATING.includes(n))).toEqual([]);
    const restore = s.root.querySelector<HTMLButtonElement>(
      "button.recommendations-restore",
    );
    expect(restore?.textContent).toContain(
      t("extensions.recommendations.restore"),
    );
    restore?.click();
    await flush();
    expect(rec(s.root, "rec.missing")).not.toBeNull();
    s.reg.dispose();
  });
});

describe("推奨に載っていても、導入の確認は省かれない", () => {
  it("推奨の ID の拡張機能でも、発行元の確認と権限の選択が済むまで install は呼ばれない", async () => {
    const fake = createFakePort({
      checkRecommended: async () => RECOMMENDED,
      inspect: async () =>
        summary({ id: "rec.missing", publisher_known: false }),
      install: async () => ({
        id: "rec.missing",
        version: "1.0.0",
        already_installed: false,
      }),
    });
    const flow = createInstallFlow({
      port: fake.port,
      pick: async () => "/tmp/rec.unnoplugin",
    });
    dispose = render(() => <InstallDialog flow={flow} />, document.body);
    await flow.start();
    await flush();
    const confirm = () =>
      document.querySelector<HTMLButtonElement>("button.install-confirm");
    expect(
      document.querySelector(".publisher-confirm input[type=checkbox]"),
    ).not.toBeNull();
    expect(confirm()?.disabled).toBe(true);
    await flow.confirm();
    expect(names(fake)).not.toContain("install");
    flow.confirmPublisher(true);
    await flow.confirm();
    expect(names(fake)).not.toContain("install");
    flow.decide("project.read", "allow");
    flow.decide("python.spawn", "deny");
    await flush();
    expect(confirm()?.disabled).toBe(false);
    expect(names(fake)).not.toContain("consent");
  });
});
