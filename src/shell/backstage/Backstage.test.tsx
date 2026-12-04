// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../i18n";
import { declareCoreCommands } from "../commands/core-commands";
import { backstage, commands, ctx, setRecentProjects } from "../services";
import { setBackstagePage } from "../ui-state";
import Backstage from "./Backstage";
import { provideExportPage, provideImportPage } from "./index";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  ctx.set("projectOpen", false);
  setBackstagePage("open");
});

function mount() {
  const onClose = vi.fn();
  dispose = render(() => <Backstage onClose={onClose} />, document.body);
  return { onClose };
}

const tabs = () => [
  ...document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
];

describe("Backstage（部品）", () => {
  it("タブが order 順に並び、プロジェクトが無いと、保存・名前をつけて保存・import・export は押せない（理由は出さない）", () => {
    mount();
    expect(tabs().map((b) => b.disabled)).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
    ]);
    expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".backstage-reason")).toBeNull();
  });

  it("プロジェクトを開くとタブが押せるようになり、押すと中身が切り替わる", () => {
    mount();
    ctx.set("projectOpen", true);
    expect(tabs().every((b) => !b.disabled)).toBe(true);
    tabs()[4]?.click();
    expect(tabs()[4]?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".backstage-guide")).not.toBeNull();
    expect(document.querySelector(".backstage-open")).toBeNull();
  });

  it("書き出しのタブは、渡された部品で ExportPage を出す（渡す前は案内だけ）", () => {
    ctx.set("projectOpen", true);
    setBackstagePage("export");
    mount();
    expect(document.querySelector(".backstage-guide")).not.toBeNull();
    expect(document.querySelector(".transfer-page")).toBeNull();
    dispose?.();
    document.body.innerHTML = "";
    provideExportPage({
      porters: { entries: () => [], subscribe: () => () => {} },
      runner: {
        startExport: vi.fn(),
        cancel: vi.fn(),
        current: () => null,
        isActive: () => false,
        subscribe: () => () => {},
      },
      selectedAssetIds: () => [],
      labels: () => [],
      pickLocation: vi.fn(),
      confirm: vi.fn(),
      openExtensions: vi.fn(),
      onReport: vi.fn(),
    });
    try {
      mount();
      expect(document.querySelector(".transfer-page")).not.toBeNull();
    } finally {
      provideExportPage(null);
    }
  });

  it("開いたタブが押せない状態なら、「開く」を出す", () => {
    setBackstagePage("export");
    mount();
    expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
  });

  it("Esc で閉じる", () => {
    const { onClose } = mount();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(onClose).toHaveBeenCalled();
  });
});

describe("Backstage（US6。T070）", () => {
  const runner = {
    startExport: vi.fn(),
    startImport: vi.fn(),
    cancel: vi.fn(),
    current: () => null,
    isActive: () => false,
    subscribe: () => () => {},
  };
  const porters = { entries: () => [], subscribe: () => () => {} };

  function provideEmpty() {
    const openExtensions = vi.fn();
    provideExportPage({
      porters,
      runner,
      selectedAssetIds: () => [],
      labels: () => [],
      pickLocation: vi.fn(),
      confirm: vi.fn(),
      openExtensions,
      onReport: vi.fn(),
    });
    provideImportPage({
      porters,
      runner,
      pickLocation: vi.fn(),
      openExtensions,
      onReport: vi.fn(),
    });
    return openExtensions;
  }
  beforeEach(() => setLanguage("ja"));
  afterEach(() => {
    setLanguage("en");
    provideExportPage(null);
    provideImportPage(null);
  });

  it("戻る（閉じるボタン）で閉じる", () => {
    const { onClose } = mount();
    document.querySelector<HTMLButtonElement>(".dialog-header button")?.click();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("プロジェクトが無いとき、取り込み・書き出しは、それぞれグレーアウトで押せない（理由は出さない。FR-004）", () => {
    mount();
    const [, , , , imp, exp] = tabs();
    expect(imp?.disabled).toBe(true);
    expect(exp?.disabled).toBe(true);
    expect(imp?.title).toBe("");
    expect(exp?.title).toBe("");
    // どのタブも、理由の文は出さない（グレーアウトだけ）。
    expect(
      document.querySelectorAll(".backstage-tabs .backstage-reason"),
    ).toHaveLength(0);
    imp?.click();
    expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
  });

  it.each([["import"], ["export"]])(
    "形式が 0 件のとき、%s のタブは案内と拡張機能への導線を出す（FR-007）",
    (page) => {
      const openExtensions = provideEmpty();
      ctx.set("projectOpen", true);
      setBackstagePage(page);
      mount();
      expect(document.querySelector(".transfer-empty")).not.toBeNull();
      document
        .querySelector<HTMLButtonElement>(".transfer-open-extensions")
        ?.click();
      expect(openExtensions).toHaveBeenCalledTimes(1);
    },
  );

  it("試験用のタブを登録すると、コアを変えずに order 順に並び、押すと中身が出る。外すと消える", () => {
    ctx.set("projectOpen", true);
    const handle = backstage.register({
      id: "t-theme",
      title: { ja: "テーマ", en: "Themes" },
      icon: "$(file)",
      order: 15,
      page: () => <p class="t-theme-body">body</p>,
      source: "test",
    });
    try {
      mount();
      expect(tabs().map((b) => b.textContent?.trim())).toEqual([
        "新規",
        "開く",
        "保存",
        "名前をつけて保存",
        "取り込み",
        "テーマ",
        "書き出し",
      ]);
      tabs()[5]?.click();
      expect(document.querySelector(".t-theme-body")).not.toBeNull();
    } finally {
      handle.dispose();
    }
    expect(tabs().map((b) => b.textContent?.trim())).toEqual([
      "新規",
      "開く",
      "保存",
      "名前をつけて保存",
      "取り込み",
      "書き出し",
    ]);
  });

  it("登録したタブの when が偽なら、その理由つきで押せない", () => {
    const handle = backstage.register({
      id: "t-needs",
      title: { ja: "試験", en: "Test" },
      icon: "$(file)",
      order: 30,
      when: "projectOpen",
      reason: { ja: "試験の理由", en: "test reason" },
      page: () => null,
      source: "test",
    });
    try {
      mount();
      const tab = tabs().find((b) => b.textContent?.includes("試験"));
      expect(tab?.disabled).toBe(true);
      expect(tab?.title).toBe("試験の理由");
    } finally {
      handle.dispose();
    }
  });
});

describe("Backstage のプロジェクトのタブ（新規・開く・保存・名前をつけて保存）", () => {
  const provided: { dispose(): void }[] = [];
  beforeEach(() => {
    setLanguage("ja");
    if (commands.get("core.project.new") === undefined) {
      declareCoreCommands(commands);
    }
    // 実装の無いコマンドは「押せない」ので、ボタンが押せるように、空の処理を結ぶ。
    for (const id of [
      "core.project.new",
      "core.project.open",
      "core.project.save",
      "core.project.saveAs",
    ]) {
      provided.push(commands.provide(id, () => {}));
    }
  });
  afterEach(() => {
    setLanguage("en");
    vi.restoreAllMocks();
    for (const handle of provided.splice(0)) handle.dispose();
  });
  const pageButton = () =>
    document.querySelector<HTMLButtonElement>(".backstage-body .button");

  it.each([
    ["new", "core.project.new", "新規"],
    ["save", "core.project.save", "保存"],
    ["saveAs", "core.project.saveAs", "名前をつけて保存"],
  ])(
    "%s のページは、説明とボタンを出し、押すとコマンドを実行する",
    (page, id) => {
      ctx.set("projectOpen", true);
      setBackstagePage(page);
      const execute = vi
        .spyOn(commands, "execute")
        .mockResolvedValue({ ok: true, value: undefined });
      const { onClose } = mount();
      expect(document.querySelector(".backstage-description")).not.toBeNull();
      pageButton()?.click();
      expect(execute).toHaveBeenCalledWith(id);
      expect(onClose).not.toHaveBeenCalled();
    },
  );

  it("保存・名前をつけて保存のボタンは、プロジェクトが無いと押せない（理由は出さない）", () => {
    for (const page of ["save", "saveAs"]) {
      setBackstagePage(page);
      mount();
      // タブが押せないので「開く」が出る。ページを直接描いて確かめる。
      dispose?.();
      document.body.innerHTML = "";
      const entry = backstage.get(page);
      dispose = render(() => entry?.page() ?? null, document.body);
      expect(
        document.querySelector<HTMLButtonElement>(".button")?.disabled,
      ).toBe(true);
      expect(document.querySelector(".backstage-reason")).toBeNull();
      expect(document.querySelector<HTMLButtonElement>(".button")?.title).toBe(
        "",
      );
      dispose();
      dispose = undefined;
      document.body.innerHTML = "";
    }
  });

  it("「開く」のページは、開くボタンと最近のプロジェクトの一覧を出す", () => {
    setRecentProjects(["/a/one", "/b/two"]);
    const execute = vi
      .spyOn(commands, "execute")
      .mockResolvedValue({ ok: true, value: undefined });
    mount();
    pageButton()?.click();
    expect(execute).toHaveBeenCalledWith("core.project.open");
    const recent = [
      ...document.querySelectorAll<HTMLButtonElement>(
        ".backstage-recent .backstage-entry",
      ),
    ];
    expect(recent.map((b) => b.title)).toEqual(["/a/one", "/b/two"]);
    recent[1]?.click();
    expect(execute).toHaveBeenCalledWith("core.project.openRecent", "/b/two");
    setRecentProjects([]);
  });

  it("最近のプロジェクトが無いときは、その旨を出す", () => {
    setRecentProjects([]);
    mount();
    expect(document.querySelector(".backstage-recent")?.textContent).toContain(
      "最近使ったプロジェクトはありません",
    );
  });
});
