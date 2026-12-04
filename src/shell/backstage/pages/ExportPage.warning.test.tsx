// @vitest-environment happy-dom
// 書き出しのタブの警告の試験（T065。contracts/ui-behavior.md の 2 の 4・5、FR-035〜FR-037、US5）。
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../../i18n";
import type { PorterEntry } from "../../transfer/porters";
import type { PreflightState, TypeWarning } from "../../transfer/preflight";
import type { RunReport } from "../../transfer/runner";
import ExportPage, { type ExportPageDeps } from "./ExportPage";

const rectOnly: PorterEntry = {
  key: "com.example.a/rect",
  kind: "export",
  extId: "com.example.a",
  extName: "Alpha",
  title: "RectOnly",
  fileExtensions: [".json"],
  output: "file",
  target: "annotations",
  annotationTypes: ["rect"],
  includesRelations: false,
  includesGroups: false,
  optionsSchema: null,
  usable: { ok: true },
};
const everything: PorterEntry = {
  ...rectOnly,
  key: "com.example.b/all",
  title: "Everything",
};
delete everything.annotationTypes;

const done: RunReport = { outcome: "done", count: 1, skipped: [] };

let dispose: (() => void) | undefined;
beforeEach(() => setLanguage("ja"));
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

function setup(
  initial: PreflightState,
  checked: TypeWarning[] | Error,
  confirm: (message: string) => Promise<boolean> = async () => true,
) {
  let state = initial;
  const listeners = new Set<() => void>();
  const preflight = {
    state: () => state,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    update: vi.fn(),
    clear: vi.fn(),
    check: vi.fn(async () => {
      if (checked instanceof Error) throw checked;
      return checked;
    }),
  };
  const startExport = vi.fn(async () => done);
  const deps: ExportPageDeps = {
    porters: {
      entries: () => [rectOnly, everything],
      subscribe: () => () => {},
    },
    runner: {
      startExport,
      cancel: vi.fn(async () => {}),
      current: () => null,
      isActive: () => false,
      subscribe: () => () => {},
    },
    selectedAssetIds: () => [],
    labels: () => [],
    pickLocation: vi.fn(async () => null),
    confirm: vi.fn(confirm),
    openExtensions: vi.fn(),
    onReport: vi.fn(),
    preflight,
  };
  dispose = render(() => <ExportPage deps={deps} />, document.body);
  return {
    deps,
    preflight,
    startExport,
    setState(next: PreflightState) {
      state = next;
      for (const l of listeners) l();
    },
  };
}

const q = <T extends Element = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector);
const all = <T extends Element = HTMLElement>(selector: string) => [
  ...document.querySelectorAll<T>(selector),
];
const tick = () => new Promise((r) => setTimeout(r, 0));
function choose(index: number, location = "/out/a.json") {
  all(".transfer-porter")[index]?.click();
  const input = q<HTMLInputElement>(".transfer-location");
  if (input) {
    input.value = location;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
}
const run = () => q<HTMLButtonElement>(".transfer-run");

describe("警告の帯", () => {
  it("対応しない種別があれば、種別ごとの件数を出す", () => {
    const t = setup(
      {
        status: "ready",
        warnings: [
          { type: "polygon", count: 3 },
          { type: "ghost", count: 2 },
        ],
      },
      [],
    );
    choose(0);
    const band = q(".transfer-warning");
    expect(band).not.toBeNull();
    expect(q(".transfer-settings")?.contains(band as Node)).toBe(true);
    expect(band?.textContent).toContain("polygon");
    expect(band?.textContent).toContain("3");
    expect(band?.textContent).toContain("ghost");
    expect(band?.textContent).toContain("2");
    expect(band?.getAttribute("role")).toBe("status");
    expect(t.preflight.update).toHaveBeenCalledWith(
      { assets: "all", labelIds: null },
      ["rect"],
    );
  });

  it("警告が無ければ帯を出さない", () => {
    setup({ status: "ready", warnings: [] }, []);
    choose(0);
    expect(q(".transfer-warning")).toBeNull();
  });

  it("数えている間は「確認中…」を出し、実行はできる", () => {
    setup({ status: "counting" }, []);
    choose(0);
    expect(q(".transfer-warning-counting")?.textContent).toContain("確認中");
    expect(run()?.disabled).toBe(false);
  });

  it("対象が変わると、更新を依頼する（ラベルの選択）", () => {
    const t = setup({ status: "idle" }, []);
    choose(0);
    t.preflight.update.mockClear();
    q<HTMLInputElement>('input[name="transfer-assets"][value="done"]')?.click();
    expect(t.preflight.update).toHaveBeenCalledWith(
      { assets: "done", labelIds: null },
      ["rect"],
    );
  });

  it("宣言を省略した形式は、宣言なしで更新を依頼する（警告は出ない）", () => {
    const t = setup({ status: "ready", warnings: [] }, []);
    choose(1);
    expect(t.preflight.update).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
    );
  });

  it("拡張機能由来の種別名は HTML として解釈しない", () => {
    setup(
      {
        status: "ready",
        warnings: [{ type: "<img src=x onerror=alert(1)>", count: 1 }],
      },
      [],
    );
    choose(0);
    expect(q(".transfer-warning img")).toBeNull();
    expect(q(".transfer-warning")?.textContent).toContain("<img");
  });
});

describe("実行前の確認（US5 のシナリオ 1）", () => {
  const warnings: TypeWarning[] = [{ type: "polygon", count: 3 }];

  it("警告があれば、確認を出す。続行すると実行する", async () => {
    const t = setup({ status: "ready", warnings }, warnings);
    choose(0);
    run()?.click();
    await tick();
    expect(t.deps.confirm).toHaveBeenCalledTimes(1);
    const message = vi.mocked(t.deps.confirm).mock.calls[0]?.[0] ?? "";
    expect(message).toContain("polygon");
    expect(message).toContain("3");
    expect(t.startExport).toHaveBeenCalledTimes(1);
  });

  it("やめると、実行せず、報告もしない（プロジェクトも出力先も変わらない）", async () => {
    const t = setup({ status: "ready", warnings }, warnings, async () => false);
    choose(0);
    run()?.click();
    await tick();
    expect(t.deps.confirm).toHaveBeenCalledTimes(1);
    expect(t.startExport).not.toHaveBeenCalled();
    expect(t.deps.onReport).not.toHaveBeenCalled();
    expect(q(".transfer-result")).toBeNull();
    expect(run()?.disabled).toBe(false);
  });

  it("確認は、帯の状態ではなく、実行の時点で数え直した結果で出す（数え中でも漏れない）", async () => {
    const t = setup({ status: "counting" }, warnings);
    choose(0);
    run()?.click();
    await tick();
    expect(t.preflight.check).toHaveBeenCalledWith(
      { assets: "all", labelIds: null },
      ["rect"],
    );
    expect(t.deps.confirm).toHaveBeenCalledTimes(1);
  });

  it("警告が無ければ、確認なしで実行する", async () => {
    const t = setup({ status: "ready", warnings: [] }, []);
    choose(0);
    run()?.click();
    await tick();
    expect(t.deps.confirm).not.toHaveBeenCalled();
    expect(t.startExport).toHaveBeenCalledTimes(1);
  });

  it("宣言を省略した形式は、確認なしで実行する（FR-037）", async () => {
    const t = setup({ status: "ready", warnings: [] }, []);
    choose(1);
    run()?.click();
    await tick();
    expect(t.deps.confirm).not.toHaveBeenCalled();
    expect(t.startExport).toHaveBeenCalledTimes(1);
  });

  it("数えるのに失敗したら、確認できなかったと伝えて、続行かやめるかを聞く", async () => {
    const t = setup({ status: "idle" }, new Error("boom"), async () => false);
    choose(0);
    run()?.click();
    await tick();
    expect(t.deps.confirm).toHaveBeenCalledTimes(1);
    expect(vi.mocked(t.deps.confirm).mock.calls[0]?.[0]).toMatch(/確認でき/);
    expect(t.startExport).not.toHaveBeenCalled();
  });
});
