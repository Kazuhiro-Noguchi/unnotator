// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../i18n";
import { backstage, ctx } from "../services";
import { setBackstagePage } from "../ui-state";
import Backstage from "./Backstage";
import { provideExportPage, provideImportPage } from "./index";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  ctx.set("projectOpen", false);
  setBackstagePage("home");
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
  it("タブが order 順に並び、プロジェクトが無いと import・export は押せない（理由つき）", () => {
    mount();
    expect(tabs().map((b) => b.disabled)).toEqual([false, true, true]);
    expect(tabs()[0]?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".backstage-reason")?.textContent).toMatch(
      /プロジェクト|project/,
    );
  });

  it("プロジェクトを開くとタブが押せるようになり、押すと中身が切り替わる", () => {
    mount();
    ctx.set("projectOpen", true);
    expect(tabs().map((b) => b.disabled)).toEqual([false, false, false]);
    tabs()[1]?.click();
    expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".backstage-guide")).not.toBeNull();
    expect(document.querySelector(".backstage-home")).toBeNull();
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

  it("開いたタブが押せない状態なら、ホームを出す", () => {
    setBackstagePage("export");
    mount();
    expect(tabs()[0]?.getAttribute("aria-selected")).toBe("true");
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

  it("プロジェクトが無いとき、取り込み・書き出しは、それぞれ理由つきで押せない（FR-004）", () => {
    mount();
    const [, imp, exp] = tabs();
    expect(imp?.disabled).toBe(true);
    expect(exp?.disabled).toBe(true);
    expect(imp?.title).toMatch(/プロジェクト/);
    expect(exp?.title).toMatch(/プロジェクト/);
    expect(document.querySelectorAll(".backstage-reason")).toHaveLength(2);
    imp?.click();
    expect(tabs()[0]?.getAttribute("aria-selected")).toBe("true");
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
        "ホーム",
        "取り込み",
        "テーマ",
        "書き出し",
      ]);
      tabs()[2]?.click();
      expect(document.querySelector(".t-theme-body")).not.toBeNull();
    } finally {
      handle.dispose();
    }
    expect(tabs().map((b) => b.textContent?.trim())).toEqual([
      "ホーム",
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
