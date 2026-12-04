// @vitest-environment happy-dom
// 取り込みのタブの画面の試験（T035。contracts/ui-behavior.md の 3・5、FR-006・FR-012・FR-030）。
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../../i18n";
import type { PorterEntry } from "../../transfer/porters";
import type {
  ImportRunRequest,
  RunReport,
  TransferRun,
} from "../../transfer/runner";
import ImportPage, { type ImportPageDeps } from "./ImportPage";

const csv: PorterEntry = {
  key: "com.example.a/csv",
  kind: "import",
  extId: "com.example.a",
  extName: "Alpha",
  title: "CSV",
  fileExtensions: [".csv", ".tsv"],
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
const exporter: PorterEntry = {
  ...csv,
  key: "com.example.a/out",
  kind: "export",
  title: "Exporter",
};
const blocked: PorterEntry = {
  ...csv,
  key: "com.example.c/x",
  extId: "com.example.c",
  extName: "Gamma",
  title: "Blocked",
  usable: { ok: false, reason: "fs.import is not granted" },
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
  overrides: Partial<ImportPageDeps> = {},
  report: RunReport | Promise<RunReport> = done,
  target?: "annotations" | "assets",
) {
  let active = false;
  let run: TransferRun | null = null;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const l of listeners) l();
  };
  const startImport = vi.fn(async (_request: ImportRunRequest) => {
    active = true;
    notify();
    const result = await report;
    active = false;
    notify();
    return result;
  });
  const cancel = vi.fn(async () => {});
  const deps: ImportPageDeps = {
    porters: { entries: () => entries, subscribe: () => () => {} },
    runner: {
      startImport,
      cancel,
      current: () => run,
      isActive: () => active,
      subscribe: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    },
    pickLocation: vi.fn(async () => "/in/data.csv"),
    openExtensions: vi.fn(),
    onReport: vi.fn(),
    ...overrides,
  };
  dispose = render(
    () => <ImportPage deps={deps} target={target} />,
    document.body,
  );
  return {
    deps,
    startImport,
    cancel,
    setRun(next: TransferRun | null) {
      run = next;
      notify();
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

describe("形式の一覧（FR-006）", () => {
  it("インポーターを、タイトルだけで出す（説明・拡張機能名は一覧に出さない）。エクスポーターは出さない", () => {
    setup([csv, folder, exporter]);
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
    expect(settings?.querySelector(".transfer-location")).not.toBeNull();
    expect(list?.querySelector(".transfer-location, .transfer-run")).toBeNull();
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
    expect(location()).not.toBeNull();
  });

  it("先頭が使えない形式なら、使える最初の形式を選ぶ", () => {
    setup([blocked, csv]);
    const rows = all(".transfer-porter");
    expect(isSelected(rows[0])).toBe(false);
    expect(isSelected(rows[1])).toBe(true);
  });

  it("押した行が選択状態になり、見出しに拡張機能名を出す", () => {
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
    const titles = () => all(".transfer-porter").map((r) => r.textContent);
    expect(titles()).toEqual(["CSV", "Folder"]);
    type(filter as HTMLInputElement, "fol");
    expect(titles()).toEqual(["Folder"]);
    type(filter as HTMLInputElement, "ALPHA");
    expect(titles()).toEqual(["CSV"]);
    type(filter as HTMLInputElement, ".csv");
    expect(titles()).toEqual(["CSV"]);
    type(filter as HTMLInputElement, "");
    expect(titles()).toEqual(["CSV", "Folder"]);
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
      "fs.import is not granted",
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
    const t = setup([exporter]);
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

describe("入力元の指定", () => {
  it("自動で選ばれた形式の、入力元と注意書きが出る", () => {
    setup([csv]);
    expect(location()).not.toBeNull();
    expect(q(".transfer-notice")?.textContent).toMatch(/編集できません/);
    expect(q(".transfer-notice")?.textContent).toMatch(/元に戻す/);
  });

  it("ファイル形式は、拡張子の候補を示し、参照でファイルを選ぶ", async () => {
    const t = setup([csv]);
    all(".transfer-porter")[0]?.click();
    expect(q(".transfer-extensions")?.textContent).toContain(".csv");
    expect(q(".transfer-extensions")?.textContent).toContain(".tsv");
    q<HTMLButtonElement>(".transfer-browse")?.click();
    await tick();
    expect(t.deps.pickLocation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "file", extensions: [".csv", ".tsv"] }),
    );
    expect(location()?.value).toBe("/in/data.csv");
  });

  it("フォルダ形式は、フォルダを選ぶ", async () => {
    const t = setup([folder]);
    all(".transfer-porter")[0]?.click();
    expect(q(".transfer-extensions")).toBeNull();
    q<HTMLButtonElement>(".transfer-browse")?.click();
    await tick();
    expect(t.deps.pickLocation).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "folder" }),
    );
  });

  it("ダイアログをキャンセルしても、入力済みの入力元は変わらない", async () => {
    setup([csv], { pickLocation: vi.fn(async () => null) });
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/keep.csv");
    q<HTMLButtonElement>(".transfer-browse")?.click();
    await tick();
    expect(location()?.value).toBe("/keep.csv");
  });
});

describe("実行ボタン（FR-012）", () => {
  it("入力元が空なら無効で、理由を title と近くの文に出す", () => {
    setup([csv]);
    all(".transfer-porter")[0]?.click();
    expect(run()?.disabled).toBe(true);
    expect(run()?.title).not.toBe("");
    expect(q(".transfer-run-reason")?.textContent).not.toBe("");
    type(location() as HTMLInputElement, "/in/a.csv");
    expect(run()?.disabled).toBe(false);
    expect(q(".transfer-run-reason")).toBeNull();
  });

  it("使える形式が無ければ、実行ボタンは出ない", () => {
    setup([blocked]);
    expect(run()).toBeNull();
  });

  it("押すと runner に、形式・入力元・設定を渡す。空の設定は {}", async () => {
    const t = setup([csv]);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "  /in/a.csv ");
    run()?.click();
    await tick();
    expect(t.startImport).toHaveBeenCalledTimes(1);
    expect(t.startImport).toHaveBeenCalledWith({
      porter: {
        key: csv.key,
        extId: csv.extId,
        title: "CSV",
        input: "file",
        target: "annotations",
      },
      location: "/in/a.csv",
      options: {},
    });
  });

  it("実行中は別の実行を始められない（理由は、実行中のジョブがあること）。キャンセルできる", async () => {
    let finish: (r: RunReport) => void = () => {};
    const pending = new Promise<RunReport>((r) => {
      finish = r;
    });
    const t = setup([csv], {}, pending);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/in/a.csv");
    run()?.click();
    await tick();
    t.setRun({
      id: "run-1",
      kind: "import",
      porter: "com.example.a/csv",
      request: {
        porter: {
          key: "com.example.a/csv",
          extId: "com.example.a",
          title: "CSV",
          input: "file",
        },
        location: "/in/a.csv",
        options: {},
      },
      phase: "running",
      fraction: null,
      message: undefined,
      startedAt: 0,
    });
    expect(run()?.disabled).toBe(true);
    expect(q(".transfer-run-reason")?.textContent).toMatch(/実行中/);
    expect(q(".transfer-progress")).not.toBeNull();
    q<HTMLButtonElement>(".transfer-cancel")?.click();
    expect(t.cancel).toHaveBeenCalledTimes(1);
    finish(done);
    await tick();
    t.setRun(null);
    expect(run()?.disabled).toBe(false);
    expect(q(".transfer-progress")).toBeNull();
    expect(q(".transfer-cancel")).toBeNull();
  });
});

describe("結果（FR-025・FR-030）", () => {
  it("完了: 件数とスキップを出し、元に戻す案内を添える。結果は onReport へも", async () => {
    const t = setup([csv]);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/in/a.csv");
    run()?.click();
    await tick();
    const result = q(".transfer-result");
    expect(result?.classList.contains("done")).toBe(true);
    expect(result?.textContent).toContain("7");
    expect(result?.textContent).toContain("unsupported");
    expect(q(".transfer-undo-hint")?.textContent).toMatch(/元に戻す/);
    expect(t.deps.onReport).toHaveBeenCalledWith(
      done,
      expect.objectContaining({ kind: "import", porterTitle: "CSV" }),
    );
  });

  it("失敗: 理由と「プロジェクトは変わっていません」を出す。元に戻す案内は出さない", async () => {
    const failed: RunReport = {
      outcome: "failed",
      count: 0,
      skipped: [],
      failure: { code: "extension_failed", message: "parse error" },
    };
    setup([csv], {}, failed);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/in/a.csv");
    run()?.click();
    await tick();
    const result = q(".transfer-result");
    expect(result?.classList.contains("failed")).toBe(true);
    expect(result?.textContent).toContain("parse error");
    expect(result?.textContent).toMatch(/変わっていません/);
    expect(q(".transfer-undo-hint")).toBeNull();
  });

  it("キャンセル: 変わっていないことを出す", async () => {
    setup([csv], {}, { outcome: "cancelled", count: 0, skipped: [] });
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/in/a.csv");
    run()?.click();
    await tick();
    expect(q(".transfer-result")?.textContent).toMatch(/変わっていません/);
    expect(q(".transfer-undo-hint")).toBeNull();
  });

  it("runner が投げても（busy 以外）、失敗として報告する", async () => {
    const t = setup([csv]);
    t.startImport.mockRejectedValueOnce(new Error("boom"));
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/in/a.csv");
    run()?.click();
    await tick();
    expect(q(".transfer-result.failed")?.textContent).toContain("boom");
    expect(t.deps.onReport).toHaveBeenCalledTimes(1);
  });

  it("別の形式を選ぶと、前の結果は消える", async () => {
    setup([csv, folder]);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/in/a.csv");
    run()?.click();
    await tick();
    expect(q(".transfer-result")).not.toBeNull();
    all(".transfer-porter")[1]?.click();
    expect(q(".transfer-result")).toBeNull();
  });
});

describe("形式ごとの設定（US3。FR-016〜FR-018）", () => {
  const schema = {
    type: "object",
    properties: { sep: { type: "string", default: ",", maxLength: 1 } },
  };

  it("optionsSchema が無い形式は、欄を出さない", () => {
    setup([csv]);
    all(".transfer-porter")[0]?.click();
    expect(q(".options-form")).toBeNull();
  });

  it("あれば、フォームを出し、実行で、検査を通した値を渡す", async () => {
    const t = setup([{ ...csv, optionsSchema: schema }]);
    all(".transfer-porter")[0]?.click();
    expect(all(".options-field")).toHaveLength(1);
    type(location() as HTMLInputElement, "/in/a.csv");
    run()?.click();
    await tick();
    expect(t.startImport.mock.calls[0]?.[0].options).toEqual({ sep: "," });
  });

  it("誤りがあれば実行できない", async () => {
    const t = setup([{ ...csv, optionsSchema: schema }]);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/in/a.csv");
    type(q<HTMLInputElement>(".options-field input") as HTMLInputElement, "ab");
    expect(run()?.disabled).toBe(true);
    run()?.click();
    await tick();
    expect(t.startImport).not.toHaveBeenCalled();
  });

  it("描けない形式は、項目名つきの案内を出し、実行できない", async () => {
    const t = setup([
      {
        ...csv,
        optionsSchema: { type: "object", properties: { m: { $ref: "#" } } },
      },
    ]);
    all(".transfer-porter")[0]?.click();
    type(location() as HTMLInputElement, "/in/a.csv");
    expect(q(".options-unsupported")?.textContent).toContain("m");
    expect(run()?.disabled).toBe(true);
    run()?.click();
    await tick();
    expect(t.startImport).not.toHaveBeenCalled();
  });

  it("前回の値を入れ、実行すると覚える", async () => {
    const savedOptions = {
      load: vi.fn(async () => ({ sep: ";" })),
      save: vi.fn(async () => {}),
    };
    const t = setup([{ ...csv, optionsSchema: schema }], { savedOptions });
    all(".transfer-porter")[0]?.click();
    await tick();
    type(location() as HTMLInputElement, "/in/a.csv");
    run()?.click();
    await tick();
    expect(t.startImport.mock.calls[0]?.[0].options).toEqual({ sep: ";" });
    expect(savedOptions.save).toHaveBeenCalledWith(csv.key, { sep: ";" });
  });
});

// ---- 拡張機能が変換して追加する（kind: "assets"） ----

const convert: PorterEntry = {
  ...folder,
  key: "com.example.d/convert",
  extId: "com.example.d",
  extName: "Delta",
  title: "Convert",
  target: "assets",
};

describe("変換して追加（target: assets）", () => {
  it("この種類では、アセットの porter だけを一覧にする。アノテーションの porter は出さない", () => {
    setup([csv, convert], {}, done, "assets");
    const rows = all(".transfer-porter");
    expect(rows.map((r) => r.textContent)).toEqual(["Convert"]);
  });

  it("アノテーションの種類では、アセットの porter を出さない", () => {
    setup([csv, convert], {}, done, "annotations");
    expect(all(".transfer-porter").map((r) => r.textContent)).toEqual(["CSV"]);
  });

  it("追加先（既定は空）と、同名の扱い（別名 / 追加しない。上書きは無い）を出す", () => {
    setup([convert], {}, done, "assets");
    expect(q<HTMLInputElement>(".import-assets-dest")?.value).toBe("");
    const options = all<HTMLInputElement>(
      'input[name="import-assets-conflict"]',
    ).map((i) => i.value);
    expect(options).toEqual(["rename", "skip"]);
    expect(
      q<HTMLInputElement>('input[name="import-assets-conflict"]:checked')
        ?.value,
    ).toBe("rename");
  });

  it("実行すると、target と追加先・同名の扱いを付けて渡す", async () => {
    const { startImport } = setup([convert], {}, done, "assets");
    type(location() as HTMLInputElement, "/in/raw");
    type(
      q<HTMLInputElement>(".import-assets-dest") as HTMLInputElement,
      "photos",
    );
    q<HTMLInputElement>(
      'input[name="import-assets-conflict"][value="skip"]',
    )?.click();
    run()?.click();
    await tick();
    expect(startImport).toHaveBeenCalledWith(
      expect.objectContaining({
        porter: expect.objectContaining({
          key: "com.example.d/convert",
          target: "assets",
        }),
        location: "/in/raw",
        assets: { dest: "photos", conflict: "skip" },
      }),
    );
  });

  it("アノテーションの取り込みの注意（編集できない・元に戻せる）は出さず、追加は元に戻せないと出す", () => {
    setup([convert], {}, done, "assets");
    const text = q(".transfer-settings")?.textContent ?? "";
    expect(text).toContain("元に戻す");
    expect(q(".transfer-undo-hint")).toBeNull();
  });

  it("結果に、追加の件数を出す", async () => {
    setup(
      [convert],
      {},
      {
        ...done,
        assets: {
          added: 5,
          existing: 1,
          renamed: 2,
          skipped: 0,
          overwritten: 0,
          rejected: [],
          links_ignored: 0,
          scan: null,
        },
      },
      "assets",
    );
    type(location() as HTMLInputElement, "/in/raw");
    run()?.click();
    await tick();
    const text = q(".transfer-result")?.textContent ?? "";
    for (const n of ["5", "1", "2"]) expect(text).toContain(n);
  });

  it("porter が無いときは、案内を出す", () => {
    setup([csv], {}, done, "assets");
    expect(q(".transfer-empty")?.textContent).toContain("変換");
  });
});
