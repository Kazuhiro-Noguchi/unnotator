// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../i18n";
import { declareCoreCommands } from "../commands/core-commands";
import { backstage, commands, ctx, setRecentProjects } from "../services";
import { backstageOpen, setBackstageOpen } from "../ui-state";
import Backstage from "./Backstage";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  ctx.set("projectOpen", false);
  setBackstageOpen(false);
});

function mount() {
  const onClose = vi.fn();
  dispose = render(() => <Backstage onClose={onClose} />, document.body);
  return { onClose };
}

const actions = () => [
  ...document.querySelectorAll<HTMLButtonElement>(".backstage-action"),
];

describe("Backstage（部品。2 列）", () => {
  it("左の列は実行項目（新規・開く・保存・名前をつけて保存）だけ。プロジェクトが無いと、保存・名前をつけて保存は押せない（理由は出さない）", () => {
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
    expect(document.querySelector('[role="tab"]')).toBeNull();
    expect(document.querySelector(".backstage-empty")).toBeNull();
    expect(document.querySelector(".backstage-reason")).toBeNull();
    // 取り込み・書き出しは、Backstage には無い（リボンのダイアログ）。
    expect(backstage.get("import")).toBeUndefined();
    expect(backstage.get("export")).toBeUndefined();
  });

  it("プロジェクトを開くと、すべての実行項目が押せる", () => {
    mount();
    ctx.set("projectOpen", true);
    expect(actions().every((b) => !b.disabled)).toBe(true);
  });

  it("Esc で閉じる", () => {
    const { onClose } = mount();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(onClose).toHaveBeenCalled();
  });

  it("戻る（閉じるボタン）で閉じる", () => {
    const { onClose } = mount();
    document.querySelector<HTMLButtonElement>(".dialog-header button")?.click();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("登録した page 型の項目は、右の列に出す（最近のプロジェクトも常に出す）。外すと消える", () => {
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
      expect(
        document.querySelector(".backstage-pages .t-theme-body"),
      ).not.toBeNull();
      expect(document.querySelector(".backstage-recent")).not.toBeNull();
    } finally {
      handle.dispose();
    }
    expect(document.querySelector(".t-theme-body")).toBeNull();
  });

  it("when が偽の page 型の項目は、右の列に出さない", () => {
    const handle = backstage.register({
      id: "t-needs",
      title: { ja: "試験", en: "Test" },
      icon: "$(file)",
      order: 30,
      when: "projectOpen",
      page: () => <p class="t-needs-body">body</p>,
      source: "test",
    });
    try {
      mount();
      expect(document.querySelector(".t-needs-body")).toBeNull();
      ctx.set("projectOpen", true);
      expect(document.querySelector(".t-needs-body")).not.toBeNull();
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

  it("右の列に、最近のプロジェクトを常に出す。押すと開いて閉じる", () => {
    setRecentProjects(["/a/one", "/b/two"]);
    ctx.set("projectOpen", true);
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
