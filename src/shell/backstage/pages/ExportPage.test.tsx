// @vitest-environment happy-dom
// 書き出しのタブの画面の試験（T023。contracts/ui-behavior.md の 2・5、FR-006・FR-007・FR-011・FR-012）。
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../../i18n";
import type { PorterEntry } from "../../transfer/porters";
import type {
  ExportRunRequest,
  RunReport,
  TransferRun,
} from "../../transfer/runner";
import ExportPage, { type ExportPageDeps } from "./ExportPage";

const csv: PorterEntry = {
  key: "com.example.a/csv",
  kind: "export",
  extId: "com.example.a",
  extName: "Alpha",
  title: "CSV",
  fileExtensions: [".csv"],
  output: "file",
  target: "annotations",
  includesRelations: false,
  includesGroups: false,
  optionsSchema: null,
  usable: { ok: true },
};
const folder: PorterEntry = {
  ...csv,
  key: "com.example.b/dir",
  extId: "com.example.b",
  extName: "Beta",
  title: "Folder",
  fileExtensions: [],
  output: "folder",
};
const importer: PorterEntry = {
  ...csv,
  key: "com.example.a/in",
  kind: "import",
  title: "Importer",
};
const blocked: PorterEntry = {
  ...csv,
  key: "com.example.c/x",
  extId: "com.example.c",
  extName: "Gamma",
  title: "Blocked",
  usable: { ok: false, reason: "fs.export is not granted" },
};

let dispose: (() => void) | undefined;
beforeEach(() => setLanguage("ja"));
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

const done: RunReport = {
  outcome: "done",
  count: 7,
  skipped: [{ reason: "unsupported", count: 2 }],
};

function setup(
  entries: PorterEntry[],
  overrides: Partial<ExportPageDeps> = {},
  report: RunReport | Promise<RunReport> = done,
) {
  let active = false;
  let run: TransferRun | null = null;
  const listeners = new Set<() => void>();
  const startExport = vi.fn(async (_request: ExportRunRequest) => {
    active = true;
    for (const l of listeners) l();
    const result = await report;
    active = false;
    for (const l of listeners) l();
    return result;
  });
  const deps: ExportPageDeps = {
    porters: { entries: () => entries, subscribe: () => () => {} },
    runner: {
      startExport,
      cancel: vi.fn(async () => {}),
      current: () => run,
      isActive: () => active,
      subscribe: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    },
    selectedAssetIds: () => [],
    labels: () => [
      { id: "l1", name: "Cat" },
      { id: "l2", name: "Dog" },
    ],
    pickLocation: vi.fn(async () => "/out/result.csv"),
    confirm: vi.fn(async () => true),
    openExtensions: vi.fn(),
    onReport: vi.fn(),
    ...overrides,
  };
  dispose = render(() => <ExportPage deps={deps} />, document.body);
  return {
    deps,
    startExport,
    setRun(next: TransferRun | null) {
      run = next;
      for (const l of listeners) l();
    },
  };
}

const q = <T extends Element = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector);
const all = <T extends Element = HTMLElement>(selector: string) => [
  ...document.querySelectorAll<T>(selector),
];
const run = () => q<HTMLButtonElement>(".transfer-run");
const location = () => q<HTMLInputElement>(".transfer-location");
const tick = () => new Promise((r) => setTimeout(r, 0));

/** 選択状態（aria-selected か aria-current）。 */
const isSelected = (el: Element | undefined) =>
  el?.getAttribute("aria-selected") === "true" ||
  ["true", "page"].includes(el?.getAttribute("aria-current") ?? "");

function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("形式の一覧（FR-006・FR-007）", () => {
  it("エクスポーターを、タイトルだけで出す（説明・拡張機能名は一覧に出さない）。インポーターは出さない", () => {
    setup([csv, folder, importer]);
    const rows = all(".transfer-porter");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toBe("CSV");
    expect(rows[1]?.textContent).toBe("Folder");
    expect(q(".transfer-list")?.textContent).not.toContain("Alpha");
    expect(q(".transfer-list")?.textContent).not.toContain("Beta");
  });

  it("左に一覧、右に設定の 2 列。設定は一覧の外にある", () => {
    setup([csv]);
    const list = q(".transfer-list");
    const settings = q(".transfer-settings");
    expect(list).not.toBeNull();
    expect(settings).not.toBeNull();
    expect(list?.contains(settings as Node)).toBe(false);
    expect(list?.querySelectorAll(".transfer-porter")).toHaveLength(1);
    expect(settings?.querySelector(".transfer-common")).not.toBeNull();
    expect(list?.querySelector(".transfer-common, .transfer-run")).toBeNull();
    expect(settings?.querySelector(".transfer-run")).toBeNull();
  });

  it("実行ボタンは、2 列の外の下の帯（フッター）の右端に、常に出る", () => {
    setup([csv]);
    const page = q(".transfer-page");
    const footer = q(".transfer-footer");
    expect(footer).not.toBeNull();
    // ページの直下で、2 列の次（＝一番下）にある。
    expect(footer?.parentElement).toBe(page);
    expect(page?.lastElementChild).toBe(footer);
    expect(footer?.previousElementSibling).toBe(q(".transfer-columns"));
    // 実行ボタンは、フッターの中。設定の列・一覧の中ではない。
    expect(footer?.querySelector(".transfer-run")).not.toBeNull();
    expect(q(".transfer-settings")?.querySelector(".transfer-run")).toBeNull();
  });

  it("開いたとき、選べる最初の形式を自動で選ぶ（右が空にならない）", () => {
    setup([csv, folder]);
    const rows = all(".transfer-porter");
    expect(isSelected(rows[0])).toBe(true);
    expect(isSelected(rows[1])).toBe(false);
    expect(q(".transfer-common")).not.toBeNull();
    expect(run()).not.toBeNull();
  });

  it("先頭が使えない形式なら、使える最初の形式を選ぶ", () => {
    setup([blocked, csv]);
    const rows = all(".transfer-porter");
    expect(isSelected(rows[0])).toBe(false);
    expect(isSelected(rows[1])).toBe(true);
  });

  it("押した行が選択状態になり、設定が差し替わる（出力先の種類が変わる）", () => {
    setup([csv, folder]);
    all(".transfer-porter")[1]?.click();
    const rows = all(".transfer-porter");
    expect(isSelected(rows[0])).toBe(false);
    expect(isSelected(rows[1])).toBe(true);
    expect(q(".transfer-settings")?.textContent).toContain("Beta");
  });

  it("一覧を絞り込める（タイトル・拡張機能名・拡張子。大文字小文字は区別しない）", () => {
    setup([csv, folder]);
    const filter = q<HTMLInputElement>(".transfer-filter");
    expect(filter).not.toBeNull();
    // テーマの色（ダークでも読める）を使う入力欄と同じ見た目。
    expect(filter?.classList.contains("palette-input")).toBe(true);
    expect(q(".transfer-list")?.contains(filter as Node)).toBe(true);
    // 文言は「検索」だけ。細かい条件は詳細検索へ
    expect(filter?.placeholder).toBe("検索");
    const titles = () => all(".transfer-porter").map((r) => r.textContent);
    expect(titles()).toEqual(["CSV", "Folder"]);
    type(filter as HTMLInputElement, "fol");
    expect(titles()).toEqual(["Folder"]);
    type(filter as HTMLInputElement, "ALPHA");
    expect(titles()).toEqual(["CSV"]);
    type(filter as HTMLInputElement, ".csv");
    expect(titles()).toEqual(["CSV"]);
    // 拡張機能の ID でも探せる
    type(filter as HTMLInputElement, "example.b");
    expect(titles()).toEqual(["Folder"]);
    type(filter as HTMLInputElement, "");
    expect(titles()).toEqual(["CSV", "Folder"]);
  });

  it("検索欄の中に、虫眼鏡のマークがある（読み上げの対象にしない）", () => {
    setup([csv, folder]);
    const box = q(".transfer-search");
    const icon = box?.querySelector(".transfer-search-icon svg");
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(box?.contains(q(".transfer-filter") as Node)).toBe(true);
  });

  it("詳細検索は無い（検索欄だけ）", () => {
    setup([csv, folder]);
    expect(q(".transfer-advanced-toggle")).toBeNull();
    expect(q(".transfer-advanced")).toBeNull();
    expect(all(".transfer-list input").length).toBe(1);
  });

  // 候補は、OS 標準の datalist ではなく自前の一覧（テーマの色・ホバーを付けるため）。
  it("入力すると、自前の候補一覧が検索欄の下に出る（datalist は使わない）", () => {
    setup([csv, folder]);
    const filter = q<HTMLInputElement>(".transfer-filter") as HTMLInputElement;
    expect(filter.getAttribute("list")).toBeNull();
    expect(document.querySelector("datalist")).toBeNull();
    expect(q(".transfer-suggest")).toBeNull();
    type(filter, "alp");
    const box = q(".transfer-suggest");
    expect(box).not.toBeNull();
    expect(box?.getAttribute("role")).toBe("listbox");
    expect(q(".transfer-search")?.contains(box as Node)).toBe(true);
    const values = all(".transfer-suggest [role=option]").map(
      (o) => o.textContent,
    );
    // 形式名・拡張機能名・ID・拡張子のうち、入力を含むものを、重複なしで
    expect(values).toContain("Alpha");
    expect(values).not.toContain("Beta");
    type(filter, "example.");
    const ids = all(".transfer-suggest [role=option]").map(
      (o) => o.textContent,
    );
    expect(ids).toEqual(
      expect.arrayContaining(["com.example.a", "com.example.b"]),
    );
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("候補を押すと、検索欄に入って絞り込まれ、一覧は閉じる", () => {
    setup([csv, folder]);
    const filter = q<HTMLInputElement>(".transfer-filter") as HTMLInputElement;
    type(filter, "be");
    const option = all(".transfer-suggest [role=option]").find(
      (o) => o.textContent === "Beta",
    );
    expect(option).toBeDefined();
    option?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    option?.click();
    expect(filter.value).toBe("Beta");
    expect(all(".transfer-porter").map((r) => r.textContent)).toEqual([
      "Folder",
    ]);
    expect(q(".transfer-suggest")).toBeNull();
  });

  it("マウスを乗せた候補が、キーの選択と同じ 1 つの選択になる（強調は 1 か所だけ）", () => {
    setup([csv, folder]);
    const filter = q<HTMLInputElement>(".transfer-filter") as HTMLInputElement;
    const key = (k: string) =>
      filter.dispatchEvent(
        new KeyboardEvent("keydown", { key: k, bubbles: true }),
      );
    type(filter, "example.");
    const options = () => all(".transfer-suggest [role=option]");
    expect(options().length).toBeGreaterThan(1);
    key("ArrowDown");
    expect(options()[0]?.getAttribute("aria-selected")).toBe("true");
    options()[1]?.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true }),
    );
    const selected = options().filter(
      (o) => o.getAttribute("aria-selected") === "true",
    );
    expect(selected).toHaveLength(1);
    expect(selected[0]).toBe(options()[1]);
    // そのまま ↓ なら、マウスの位置から次へ進む
    key("ArrowDown");
    expect(options()[1]?.getAttribute("aria-selected")).not.toBe("true");
  });

  it("キー操作: ↓↑で候補を動かし、Enter で決め、Escape で閉じる", () => {
    setup([csv, folder]);
    const filter = q<HTMLInputElement>(".transfer-filter") as HTMLInputElement;
    const key = (k: string) =>
      filter.dispatchEvent(
        new KeyboardEvent("keydown", { key: k, bubbles: true }),
      );
    type(filter, "a");
    key("ArrowDown");
    const active = q("[role=option][aria-selected=true]");
    expect(active).not.toBeNull();
    const text = active?.textContent;
    key("Enter");
    expect(filter.value).toBe(text);
    expect(q(".transfer-suggest")).toBeNull();
    type(filter, "a");
    expect(q(".transfer-suggest")).not.toBeNull();
    key("Escape");
    expect(q(".transfer-suggest")).toBeNull();
  });

  it("絞り込みで 0 件になったら、一覧は空になり、該当なしを出す。選択と設定は変わらない", () => {
    setup([csv, folder]);
    const filter = q<HTMLInputElement>(".transfer-filter") as HTMLInputElement;
    type(filter, "zzz");
    expect(all(".transfer-porter")).toHaveLength(0);
    expect(q(".transfer-filter-none")).not.toBeNull();
    // 選んでいた形式（CSV）の設定は、右に出たまま。
    expect(q(".transfer-settings")?.textContent).toContain("CSV");
    type(filter, "");
    expect(q(".transfer-filter-none")).toBeNull();
    expect(isSelected(all(".transfer-porter")[0])).toBe(true);
  });

  it("一覧の行は、拡張機能の欄と同じ作り: 区切り線の行にタイトルだけ（カードではない・アイコンなし）", () => {
    setup([csv, folder]);
    const rows = all(".transfer-porter");
    expect(rows.map((r) => r.textContent)).toEqual(["CSV", "Folder"]);
    for (const row of rows) {
      expect(row.closest("li.transfer-row")).not.toBeNull();
      expect(row.querySelector(".extension-icon")).toBeNull();
    }
  });

  it("使えない形式はグレーアウトして押せない。理由の文言は出さない", () => {
    setup([blocked, csv]);
    const row = all(".transfer-porter")[0] as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    expect(row.title).toBe("");
    expect(q(".transfer-list")?.textContent).not.toContain(
      "fs.export is not granted",
    );
    row.click();
    expect(isSelected(row)).toBe(false);
  });

  it("実行中の表示（RunView）は、選択に関係なく、右側に見える", () => {
    const t = setup([blocked]);
    t.setRun({
      phase: "running",
      fraction: 0.5,
      message: undefined,
      request: { porter: { title: "X" } },
    } as never);
    expect(q(".transfer-progress")).not.toBeNull();
    expect(q(".transfer-list")?.contains(q(".transfer-progress"))).toBe(false);
  });

  it("使える形式が 1 つも無いときは、何も選ばない", () => {
    setup([blocked]);
    expect(isSelected(all(".transfer-porter")[0])).toBe(false);
    expect(run()).toBeNull();
  });

  it("0 件のときは案内と、拡張機能への導線を出す", () => {
    const t = setup([importer]);
    expect(q(".transfer-empty")).not.toBeNull();
    q<HTMLButtonElement>(".transfer-open-extensions")?.click();
    expect(t.deps.openExtensions).toHaveBeenCalledTimes(1);
    expect(run()).toBeNull();
  });

  it("拡張機能の文字は HTML として解釈しない", () => {
    setup([
      { ...csv, title: "<img src=x onerror=alert(1)>", extName: "<b>X</b>" },
    ]);
    expect(q(".transfer-porter img")).toBeNull();
    expect(q(".transfer-settings b")).toBeNull();
    expect(q(".transfer-porter")?.textContent).toContain("<img");
    expect(q(".transfer-settings")?.textContent).toContain("<b>X</b>");
  });
});

describe("共通の設定", () => {
  it("自動で選ばれた形式の、対象・ラベル・出力先が出る", () => {
    setup([csv]);
    expect(q(".transfer-common")).not.toBeNull();
    expect(
      all('input[name="transfer-assets"]').map(
        (i) => (i as HTMLInputElement).value,
      ),
    ).toEqual(["all", "done", "selected"]);
    expect(location()).not.toBeNull();
  });

  it("何も選んでいなければ「選択中」は無効。選んでいれば有効", () => {
    setup([csv]);
    all(".transfer-porter")[0]?.click();
    const selected = q<HTMLInputElement>(
      'input[name="transfer-assets"][value="selected"]',
    );
    expect(selected?.disabled).toBe(true);
  });

  it("選択中のアセットがあれば「選択中」を選べ、その ID を対象にする", async () => {
    const t = setup([csv], { selectedAssetIds: () => ["s1", "s2"] });
    all(".transfer-porter")[0]?.click();
    const selected = q<HTMLInputElement>(
      'input[name="transfer-assets"][value="selected"]',
    );
    expect(selected?.disabled).toBe(false);
    selected?.click();
    type(location() as HTMLInputElement, "/out/a.csv");
    run()?.click();
    await tick();
    expect(t.startExport).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { assets: { selected: ["s1", "s2"] }, labelIds: null },
      }),
    );
  });

  it("ラベルは、すべて / 選んだもの。選んだものだけが対象になる", async () => {
    const t = setup([csv]);
    all(".transfer-porter")[0]?.click();
    q<HTMLInputElement>(
      'input[name="transfer-labels"][value="chosen"]',
    )?.click();
    all<HTMLInputElement>(".transfer-label-choice")[1]?.click();
    type(location() as HTMLInputElement, "/out/a.csv");
    run()?.click();
    await tick();
    expect(t.startExport).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { assets: "all", labelIds: ["l2"] },
      }),
    );
  });

  it("出力先は、参照ボタン（OS のダイアログ）でもパス入力でも入れられる。拡張子の候補を渡す", async () => {
    const t = setup([csv]);
    all(".transfer-porter")[0]?.click();
    q<HTMLButtonElement>(".transfer-browse")?.click();
    await tick();
    expect(t.deps.pickLocation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "file", extensions: [".csv"] }),
    );
    expect(location()?.value).toBe("/out/result.csv");
  });

  it("フォルダ形式は、フォルダを選ぶ", async () => {
    const t = setup([folder]);
    all(".transfer-porter")[0]?.click();
    q<HTMLButtonElement>(".transfer-browse")?.click();
    await tick();
    expect(t.deps.pickLocation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "folder" }),
    );
  });

  it("ダイアログをキャンセルしても、入力済みの出力先は変わらない", async () => {
    setup([csv], { pickLocation: vi.fn(async () => null) });
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/keep.csv");
    q<HTMLButtonElement>(".transfer-browse")?.click();
    await tick();
    expect(location()?.value).toBe("/keep.csv");
  });
});

describe("実行ボタン（FR-012）", () => {
  it("出力先が空なら無効で、理由を title と近くの文に出す", () => {
    setup([csv]);
    all(".transfer-porter")[0]?.click();
    expect(run()?.disabled).toBe(true);
    expect(run()?.title).not.toBe("");
    expect(q(".transfer-run-reason")?.textContent).not.toBe("");
    type(location() as HTMLInputElement, "/out/a.csv");
    expect(run()?.disabled).toBe(false);
    expect(q(".transfer-run-reason")).toBeNull();
  });

  it("使える形式が無ければ、実行ボタンは出ない", () => {
    setup([blocked]);
    expect(run()).toBeNull();
  });

  it("押すと runner に、形式・対象・出力先・設定を渡す。空の設定は {}、上書きは未確認", async () => {
    const t = setup([csv]);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/out/a.csv");
    run()?.click();
    await tick();
    expect(t.startExport).toHaveBeenCalledTimes(1);
    expect(t.startExport).toHaveBeenCalledWith({
      porter: {
        key: csv.key,
        extId: csv.extId,
        title: "CSV",
        output: "file",
      },
      scope: { assets: "all", labelIds: null },
      location: "/out/a.csv",
      options: {},
      overwriteConfirmed: false,
    });
  });

  it("実行中は別の実行を始められない（理由は、実行中のジョブがあること）", async () => {
    let finish: (r: RunReport) => void = () => {};
    const pending = new Promise<RunReport>((r) => {
      finish = r;
    });
    const t = setup([csv], {}, pending);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/out/a.csv");
    run()?.click();
    await tick();
    expect(run()?.disabled).toBe(true);
    expect(q(".transfer-run-reason")?.textContent).toMatch(/実行中/);
    finish(done);
    await tick();
    expect(run()?.disabled).toBe(false);
    expect(t.startExport).toHaveBeenCalledTimes(1);
  });
});

describe("上書きの確認（FR-011）", () => {
  const exists: RunReport = {
    outcome: "failed",
    count: 0,
    skipped: [],
    failure: { code: "exists", message: "exists" },
  };

  it("既存のものがあれば確認し、承諾すると上書きの確認済みで実行し直す", async () => {
    const t = setup([csv]);
    t.startExport.mockResolvedValueOnce(exists);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/out/a.csv");
    run()?.click();
    await tick();
    await tick();
    expect(t.deps.confirm).toHaveBeenCalledTimes(1);
    expect(t.startExport).toHaveBeenCalledTimes(2);
    expect(t.startExport.mock.calls[1]?.[0]).toMatchObject({
      overwriteConfirmed: true,
    });
    // 最初の「exists」は失敗として報告しない
    expect(t.deps.onReport).toHaveBeenCalledTimes(1);
    expect(t.deps.onReport).toHaveBeenCalledWith(
      done,
      expect.objectContaining({ kind: "export" }),
    );
  });

  it("断ると、実行し直さず、失敗として報告もしない", async () => {
    const t = setup([csv], { confirm: vi.fn(async () => false) });
    t.startExport.mockResolvedValueOnce(exists);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/out/a.csv");
    run()?.click();
    await tick();
    await tick();
    expect(t.startExport).toHaveBeenCalledTimes(1);
    expect(t.deps.onReport).not.toHaveBeenCalled();
  });
});

describe("結果の表示", () => {
  it("完了すると、書き出した件数とスキップの理由ごとの件数を出す。報告も渡す", async () => {
    const t = setup([csv]);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/out/a.csv");
    run()?.click();
    await tick();
    await tick();
    const text = q(".transfer-result")?.textContent ?? "";
    expect(text).toContain("7");
    expect(text).toContain("unsupported");
    expect(text).toContain("2");
    expect(t.deps.onReport).toHaveBeenCalledWith(
      done,
      expect.objectContaining({ kind: "export", porterTitle: "CSV" }),
    );
  });

  it("失敗すると、理由とプロジェクトが変わっていないことを出す", async () => {
    setup(
      [csv],
      {},
      {
        outcome: "failed",
        count: 0,
        skipped: [],
        failure: { code: "extension_failed", message: "<b>boom</b>" },
      },
    );
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/out/a.csv");
    run()?.click();
    await tick();
    await tick();
    const result = q(".transfer-result");
    expect(result?.textContent).toContain("<b>boom</b>");
    expect(result?.querySelector("b")).toBeNull();
    expect(result?.className).toContain("failed");
  });
});

describe("形式ごとの設定（US3。FR-016〜FR-018）", () => {
  const withSchema = (schema: Record<string, unknown>): PorterEntry => ({
    ...csv,
    optionsSchema: schema,
  });
  const schema = {
    type: "object",
    properties: {
      pretty: { type: "boolean", default: true },
      depth: { type: "integer", minimum: 1, maximum: 3, default: 2 },
    },
  };

  it("optionsSchema が無い形式は、欄を出さない", () => {
    setup([csv]);
    all(".transfer-porter")[0]?.click();
    expect(q(".options-form")).toBeNull();
  });

  it("あれば、既定値入りのフォームを出し、実行で、検査を通した値を渡す", async () => {
    const t = setup([withSchema(schema)]);
    all(".transfer-porter")[0]?.click();
    expect(all(".options-field")).toHaveLength(2);
    type(location() as HTMLInputElement, "/out/a.csv");
    run()?.click();
    await tick();
    expect(t.startExport.mock.calls[0]?.[0].options).toEqual({
      pretty: true,
      depth: 2,
    });
  });

  it("誤りがあれば実行できない。理由を出し、直すと実行できる", async () => {
    const t = setup([withSchema(schema)]);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/out/a.csv");
    const depth = q<HTMLInputElement>('.options-field[data-key="depth"] input');
    type(depth as HTMLInputElement, "9");
    expect(run()?.disabled).toBe(true);
    expect(q(".transfer-run-reason")?.textContent).toContain("設定に誤り");
    run()?.click();
    await tick();
    expect(t.startExport).not.toHaveBeenCalled();
    type(depth as HTMLInputElement, "3");
    expect(run()?.disabled).toBe(false);
    run()?.click();
    await tick();
    expect(t.startExport.mock.calls[0]?.[0].options).toMatchObject({
      depth: 3,
    });
  });

  it("描けない形式は、項目名つきの案内を出し、実行できない（アプリは止まらない）", async () => {
    const t = setup([
      withSchema({ type: "object", properties: { mode: { oneOf: [] } } }),
    ]);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/out/a.csv");
    expect(q(".options-unsupported")?.textContent).toContain("mode");
    expect(run()?.disabled).toBe(true);
    run()?.click();
    await tick();
    expect(t.startExport).not.toHaveBeenCalled();
  });

  it("前回の値を初期値に入れ、実行すると覚える", async () => {
    const savedOptions = {
      load: vi.fn(async () => ({ pretty: false, depth: 3 })),
      save: vi.fn(async () => {}),
    };
    const t = setup([withSchema(schema)], { savedOptions });
    all(".transfer-porter")[0]?.click();
    await tick();
    expect(savedOptions.load).toHaveBeenCalledWith(csv.key, expect.any(Array));
    type(location() as HTMLInputElement, "/out/a.csv");
    run()?.click();
    await tick();
    expect(t.startExport.mock.calls[0]?.[0].options).toEqual({
      pretty: false,
      depth: 3,
    });
    expect(savedOptions.save).toHaveBeenCalledWith(csv.key, {
      pretty: false,
      depth: 3,
    });
  });
});
