// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../i18n";
import { declareCoreCommands } from "../commands/core-commands";
import { backstage, commands, ctx, setRecentProjects } from "../services";
import { backstageOpen, setBackstageOpen, setBackstagePage } from "../ui-state";
import Backstage from "./Backstage";
import { provideExportPage, provideImportPage } from "./index";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  ctx.set("projectOpen", false);
  setBackstagePage("");
  setBackstageOpen(false);
});

function mount() {
  const onClose = vi.fn();
  dispose = render(() => <Backstage onClose={onClose} />, document.body);
  return { onClose };
}

const tabs = () => [
  ...document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
];
const actions = () => [
  ...document.querySelectorAll<HTMLButtonElement>(".backstage-action"),
];

describe("Backstage（部品）", () => {
  it("左の列は、実行項目（新規・開く・保存・名前をつけて保存）とタブ（取り込み・書き出し）。プロジェクトが無いと、保存・名前をつけて保存・取り込み・書き出しは押せない（理由は出さない）", () => {
    mount();
    expect(actions().map((b) => b.textContent?.trim())).toEqual([
      "New",
      "Open",
      "Save",
      "Save as",
    ]);
    expect(actions().map((b) => b.disabled)).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(tabs().map((b) => b.disabled)).toEqual([true, true]);
    // 選べるタブが無いので、中央は空の状態。
    expect(tabs().some((b) => b.getAttribute("aria-selected") === "true")).toBe(
      false,
    );
    expect(document.querySelector(".backstage-empty")).not.toBeNull();
    expect(document.querySelector(".backstage-reason")).toBeNull();
  });

  it("プロジェクトを開くと押せるようになる。未選択なら、選べる最初のタブ（取り込み）が選ばれ、押すと中身が切り替わる", () => {
    mount();
    ctx.set("projectOpen", true);
    expect(actions().every((b) => !b.disabled)).toBe(true);
    expect(tabs().every((b) => !b.disabled)).toBe(true);
    expect(tabs()[0]?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".backstage-empty")).toBeNull();
    tabs()[1]?.click();
    expect(tabs()[1]?.getAttribute("aria-selected")).toBe("true");
    expect(tabs()[0]?.getAttribute("aria-selected")).toBe("false");
    expect(document.querySelector(".backstage-guide")).not.toBeNull();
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

  it("選んだタブが押せない状態なら、選べる最初のタブ（無ければ空の状態）を出す", () => {
    setBackstagePage("export");
    mount();
    expect(document.querySelector(".backstage-empty")).not.toBeNull();
    ctx.set("projectOpen", true);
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
    const [imp, exp] = tabs();
    expect(imp?.disabled).toBe(true);
    expect(exp?.disabled).toBe(true);
    expect(imp?.title).toBe("");
    expect(exp?.title).toBe("");
    // どのタブも、理由の文は出さない（グレーアウトだけ）。
    expect(
      document.querySelectorAll(".backstage-tabs .backstage-reason"),
    ).toHaveLength(0);
    imp?.click();
    expect(imp?.getAttribute("aria-selected")).toBe("false");
    expect(document.querySelector(".backstage-empty")).not.toBeNull();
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
        "取り込み",
        "テーマ",
        "書き出し",
      ]);
      tabs()[1]?.click();
      expect(document.querySelector(".t-theme-body")).not.toBeNull();
    } finally {
      handle.dispose();
    }
    expect(tabs().map((b) => b.textContent?.trim())).toEqual([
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

describe("Backstage の実行項目（新規・開く・保存・名前をつけて保存）と最近のプロジェクト", () => {
  afterEach(() => {
    setLanguage("en");
    vi.restoreAllMocks();
    setRecentProjects([]);
  });
  beforeEach(() => setLanguage("ja"));

  it.each([
    [0, "core.project.new"],
    [1, "core.project.open"],
    [2, "core.project.save"],
    [3, "core.project.saveAs"],
  ])(
    "実行項目 %i は、押すとコマンドを実行して Backstage を閉じる（ページは持たない）",
    (index, id) => {
      ctx.set("projectOpen", true);
      setBackstageOpen(true);
      const execute = vi
        .spyOn(commands, "execute")
        .mockResolvedValue({ ok: true, value: undefined });
      mount();
      actions()[index]?.click();
      expect(execute).toHaveBeenCalledWith(id);
      expect(backstageOpen()).toBe(false);
      expect(
        backstage.get(["new", "open", "save", "saveAs"][index] as string)?.page,
      ).toBeUndefined();
    },
  );

  it("保存・名前をつけて保存は、プロジェクトが無いと押せず、押しても実行しない。理由は出さない", () => {
    const execute = vi
      .spyOn(commands, "execute")
      .mockResolvedValue({ ok: true, value: undefined });
    mount();
    for (const index of [2, 3]) {
      expect(actions()[index]?.disabled).toBe(true);
      expect(actions()[index]?.title).toBe("");
      actions()[index]?.click();
    }
    expect(execute).not.toHaveBeenCalled();
    expect(document.querySelector(".backstage-reason")).toBeNull();
  });

  it("右の列に、最近のプロジェクトを常に出す（どのタブでも）。押すと開いて閉じる", () => {
    setRecentProjects(["/a/one", "/b/two"]);
    ctx.set("projectOpen", true);
    setBackstagePage("export");
    setBackstageOpen(true);
    const execute = vi
      .spyOn(commands, "execute")
      .mockResolvedValue({ ok: true, value: undefined });
    mount();
    const recent = [
      ...document.querySelectorAll<HTMLButtonElement>(
        ".backstage-recent .backstage-entry",
      ),
    ];
    expect(recent.map((b) => b.title)).toEqual(["/a/one", "/b/two"]);
    recent[1]?.click();
    expect(execute).toHaveBeenCalledWith("core.project.openRecent", "/b/two");
    expect(backstageOpen()).toBe(false);
  });

  it("最近のプロジェクトが無いときは、その旨を出す。左の列にも中央にも、最近の一覧は重複して出さない", () => {
    mount();
    expect(document.querySelectorAll(".backstage-recent")).toHaveLength(1);
    expect(document.querySelector(".backstage-recent")?.textContent).toContain(
      "最近使ったプロジェクトはありません",
    );
  });
});
