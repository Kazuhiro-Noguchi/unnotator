// @vitest-environment happy-dom
// アセットの追加（本体の機能）の画面の試験: 選ぶ → 下見の件数 → 同名の扱い → 上書きの警告と確認 → 実行 → 結果。
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../../i18n";
import type {
  AssetAddDone,
  AssetAddPlan,
  AssetAddPort,
} from "../../transfer/port";
import AssetAddPage, { type AssetAddDeps } from "./AssetAddPage";

let dispose: (() => void) | undefined;
beforeEach(() => setLanguage("ja"));
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

const plan = (patch: Partial<AssetAddPlan> = {}): AssetAddPlan => ({
  files: 12,
  bytes: 3_000,
  new: 7,
  existing: 3,
  conflicts: 2,
  impact: [
    {
      asset_id: "a1",
      rel_path: "x/a.png",
      annotations: 5,
      relations: 2,
      groups: 1,
    },
    {
      asset_id: "a2",
      rel_path: "x/b.png",
      annotations: 4,
      relations: 0,
      groups: 3,
    },
  ],
  rejected: [],
  links_ignored: 0,
  ...patch,
});

const done = (patch: Partial<AssetAddDone> = {}): AssetAddDone => ({
  added: 7,
  existing: 3,
  renamed: 2,
  skipped: 0,
  overwritten: 0,
  rejected: [],
  links_ignored: 0,
  scan: null,
  ...patch,
});

function setup(
  options: {
    plan?: AssetAddPlan | Promise<AssetAddPlan>;
    run?: Promise<AssetAddDone>;
    files?: string[] | null;
    folder?: string | null;
  } = {},
) {
  const port: AssetAddPort = {
    plan: vi.fn(async () => options.plan ?? plan()),
    run: vi.fn(async () => options.run ?? done()),
    cancel: vi.fn(async () => {}),
    onProgress: vi.fn(() => () => {}),
  };
  const deps: AssetAddDeps = {
    port,
    pickFiles: vi.fn(async () =>
      options.files === undefined ? ["/in/a.png", "/in/b.png"] : options.files,
    ),
    pickFolder: vi.fn(async () =>
      options.folder === undefined ? "/in/set" : options.folder,
    ),
    onDone: vi.fn(),
  };
  dispose = render(() => <AssetAddPage deps={deps} />, document.body);
  return { port, deps };
}

const q = <T extends Element = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector);
const tick = () => new Promise((r) => setTimeout(r, 0));
const click = async (selector: string) => {
  q<HTMLElement>(selector)?.click();
  await tick();
};
const runButton = () => q<HTMLButtonElement>(".asset-add-run");

describe("選ぶ", () => {
  it("最初は何も選んでおらず、実行できない", () => {
    setup();
    expect(runButton()?.disabled).toBe(true);
    expect(q(".asset-add-summary")).toBeNull();
  });

  it("ファイルを選ぶと、その場で下見（件数）を出す。追加先は空（フォルダ直下）", async () => {
    const { port } = setup();
    await click(".asset-add-pick-files");
    expect(port.plan).toHaveBeenCalledWith(["/in/a.png", "/in/b.png"], "");
    const text = q(".asset-add-summary")?.textContent ?? "";
    for (const n of ["12", "7", "3", "2"]) expect(text).toContain(n);
  });

  it("フォルダを選んでも下見を出す", async () => {
    const { port } = setup();
    await click(".asset-add-pick-folder");
    expect(port.plan).toHaveBeenCalledWith(["/in/set"], "");
  });

  it("選ぶのをやめたら、何もしない", async () => {
    const { port } = setup({ files: null });
    await click(".asset-add-pick-files");
    expect(port.plan).not.toHaveBeenCalled();
  });

  it("追加先を変えると、下見をやり直す", async () => {
    const { port } = setup();
    await click(".asset-add-pick-files");
    const dest = q<HTMLInputElement>(".asset-add-dest");
    if (dest === null) throw new Error("追加先の入力が無い");
    dest.value = "photos/2026";
    dest.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect(port.plan).toHaveBeenLastCalledWith(
      ["/in/a.png", "/in/b.png"],
      "photos/2026",
    );
  });

  it("下見が失敗したら、理由を出して実行できない", async () => {
    const { port } = setup();
    vi.mocked(port.plan).mockRejectedValueOnce({
      code: "path_rejected",
      message: JSON.stringify({
        message: "bad",
        reason: "path_rejected:parent_dir",
      }),
    });
    await click(".asset-add-pick-files");
    expect(q(".asset-add-error")).not.toBeNull();
    expect(runButton()?.disabled).toBe(true);
  });

  it("コピーしないもの（名前の問題・リンク）を一覧にする", async () => {
    setup({
      plan: plan({
        rejected: [{ path: "x/a?b.png", reason: "invalid_char" }],
        links_ignored: 4,
      }),
    });
    await click(".asset-add-pick-files");
    expect(q(".asset-add-rejected")?.textContent).toContain("x/a?b.png");
    expect(q(".asset-add-summary")?.textContent).toContain("4");
  });
});

describe("同じ名前で中身が違うとき", () => {
  it("既定は別名で追加。同名が無ければ、選択肢を出さない", async () => {
    setup({ plan: plan({ conflicts: 0, impact: [] }) });
    await click(".asset-add-pick-files");
    expect(q(".asset-add-conflict")).toBeNull();

    dispose?.();
    document.body.innerHTML = "";
    setup();
    await click(".asset-add-pick-files");
    const checked = q<HTMLInputElement>(
      'input[name="asset-add-conflict"]:checked',
    );
    expect(checked?.value).toBe("rename");
  });

  it("別名で追加のまま実行すると、確認なしで実行する", async () => {
    const { port } = setup();
    await click(".asset-add-pick-files");
    expect(runButton()?.disabled).toBe(false);
    await click(".asset-add-run");
    expect(port.run).toHaveBeenCalledWith(
      ["/in/a.png", "/in/b.png"],
      "",
      "rename",
      false,
    );
  });

  it("上書きを選ぶと、既存のアノテーション・関係・グループの件数を警告し、確認するまで実行できない", async () => {
    const { port } = setup();
    await click(".asset-add-pick-files");
    expect(q(".asset-add-overwrite-warning")).toBeNull();
    q<HTMLInputElement>(
      'input[name="asset-add-conflict"][value="overwrite"]',
    )?.click();
    await tick();
    const warning = q(".asset-add-overwrite-warning")?.textContent ?? "";
    // アノテーション 5+4=9、関係 2+0=2、グループ 1+3=4
    for (const n of ["9", "2", "4"]) expect(warning).toContain(n);
    expect(runButton()?.disabled).toBe(true);

    q<HTMLInputElement>(".asset-add-overwrite-confirm")?.click();
    await tick();
    expect(runButton()?.disabled).toBe(false);
    await click(".asset-add-run");
    expect(port.run).toHaveBeenCalledWith(
      ["/in/a.png", "/in/b.png"],
      "",
      "overwrite",
      true,
    );
  });

  it("上書きから別の扱いに戻すと、確認はやり直し", async () => {
    setup();
    await click(".asset-add-pick-files");
    q<HTMLInputElement>(
      'input[name="asset-add-conflict"][value="overwrite"]',
    )?.click();
    await tick();
    q<HTMLInputElement>(".asset-add-overwrite-confirm")?.click();
    await tick();
    q<HTMLInputElement>(
      'input[name="asset-add-conflict"][value="skip"]',
    )?.click();
    await tick();
    q<HTMLInputElement>(
      'input[name="asset-add-conflict"][value="overwrite"]',
    )?.click();
    await tick();
    expect(q<HTMLInputElement>(".asset-add-overwrite-confirm")?.checked).toBe(
      false,
    );
    expect(runButton()?.disabled).toBe(true);
  });

  it("上書きの影響が 0 件でも、上書きは確認を求める（元に戻せないため）", async () => {
    setup({ plan: plan({ impact: [] }) });
    await click(".asset-add-pick-files");
    q<HTMLInputElement>(
      'input[name="asset-add-conflict"][value="overwrite"]',
    )?.click();
    await tick();
    expect(runButton()?.disabled).toBe(true);
  });
});

describe("追加先を変えて衝突が無くなったとき", () => {
  it("前に上書きを選んでいても、衝突が 0 件なら確認を求めず、別名の扱いで実行する", async () => {
    const { port } = setup();
    await click(".asset-add-pick-files");
    q<HTMLInputElement>(
      'input[name="asset-add-conflict"][value="overwrite"]',
    )?.click();
    await tick();
    expect(runButton()?.disabled).toBe(true);

    vi.mocked(port.plan).mockResolvedValueOnce(
      plan({ conflicts: 0, impact: [] }),
    );
    const dest = q<HTMLInputElement>(".asset-add-dest");
    if (dest === null) throw new Error("追加先の入力が無い");
    dest.value = "docs";
    dest.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect(runButton()?.disabled).toBe(false);
    await click(".asset-add-run");
    expect(port.run).toHaveBeenCalledWith(
      ["/in/a.png", "/in/b.png"],
      "docs",
      "rename",
      false,
    );
  });
});

describe("追加先を入力した直後に実行する", () => {
  // 入力欄の change は、実行ボタンを押した瞬間（フォーカスが外れたとき）に起きる。
  // その再計算でボタンが一瞬でも無効になると、押した操作（click）が失われる。
  const typeDestAndHold = async (port: AssetAddPort) => {
    let release: (value: AssetAddPlan) => void = () => {};
    vi.mocked(port.plan).mockImplementationOnce(
      () =>
        new Promise<AssetAddPlan>((resolve) => {
          release = resolve;
        }),
    );
    const dest = q<HTMLInputElement>(".asset-add-dest");
    if (dest === null) throw new Error("追加先の入力が無い");
    dest.value = "docs";
    dest.dispatchEvent(new Event("change", { bubbles: true }));
    return release;
  };

  it("下見の再計算中でも、実行のボタンは無効にならない", async () => {
    const { port } = setup({ plan: plan({ conflicts: 0 }) });
    await click(".asset-add-pick-files");
    const release = await typeDestAndHold(port);
    expect(runButton()?.disabled).toBe(false);
    release(plan({ conflicts: 0 }));
    await tick();
  });

  it("再計算中に実行を押すと、再計算の結果を待ってから、新しい追加先で実行する", async () => {
    const { port } = setup({ plan: plan({ conflicts: 0 }) });
    await click(".asset-add-pick-files");
    const release = await typeDestAndHold(port);
    runButton()?.click();
    await tick();
    expect(port.run).not.toHaveBeenCalled();
    release(plan({ conflicts: 0 }));
    await tick();
    expect(port.run).toHaveBeenCalledTimes(1);
    expect(vi.mocked(port.run).mock.calls[0]?.[1]).toBe("docs");
  });

  it("再計算の結果、同名で中身が違うものが出たら、実行せずに選択肢を見せる", async () => {
    const { port } = setup({ plan: plan({ conflicts: 0 }) });
    await click(".asset-add-pick-files");
    const release = await typeDestAndHold(port);
    runButton()?.click();
    await tick();
    release(plan({ conflicts: 2 }));
    await tick();
    expect(port.run).not.toHaveBeenCalled();
    expect(q(".asset-add-conflict")).not.toBeNull();
  });
});

describe("実行と結果", () => {
  it("結果の件数を出し、通知する。続けて選び直せる", async () => {
    const { deps } = setup({
      run: Promise.resolve(
        done({
          overwritten: 1,
          rejected: [{ path: "p", reason: "invalid_char" }],
        }),
      ),
    });
    await click(".asset-add-pick-files");
    await click(".asset-add-run");
    const text = q(".asset-add-result")?.textContent ?? "";
    for (const n of ["7", "3", "2", "1"]) expect(text).toContain(n);
    expect(deps.onDone).toHaveBeenCalledTimes(1);
    expect(q(".asset-add-pick-files")).not.toBeNull();
  });

  it("実行中は進捗を出し、選び直しと実行を止め、中止できる", async () => {
    let finish: (value: AssetAddDone) => void = () => {};
    const pending = new Promise<AssetAddDone>((resolve) => {
      finish = resolve;
    });
    const { port } = setup({ run: pending });
    await click(".asset-add-pick-files");
    await click(".asset-add-run");
    const handler = vi.mocked(port.onProgress).mock.calls[0]?.[0];
    handler?.({ filesDone: 5, bytesDone: 10, current: "x/y.png" });
    await tick();
    expect(q(".asset-add-progress")?.textContent).toContain("x/y.png");
    expect(runButton()?.disabled).toBe(true);
    expect(q<HTMLButtonElement>(".asset-add-pick-files")?.disabled).toBe(true);
    await click(".asset-add-cancel");
    expect(port.cancel).toHaveBeenCalledTimes(1);
    finish(done());
    await tick();
  });

  it("実行が失敗したら、理由を出す", async () => {
    const { port } = setup();
    vi.mocked(port.run).mockRejectedValueOnce({
      code: "size_limit",
      message: JSON.stringify({ message: "too big", reason: "size_limit" }),
    });
    await click(".asset-add-pick-files");
    await click(".asset-add-run");
    expect(q(".asset-add-error")).not.toBeNull();
  });
});
