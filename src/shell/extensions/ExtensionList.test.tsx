// @vitest-environment happy-dom
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage, t } from "../../i18n";
import type { ExtensionEntryDto } from "../../ipc";
import { ExtensionList } from "./ExtensionList";
import { createFakePort, type ExtensionsPort, type FakePort } from "./port";
import { type ExtensionRow, toRow } from "./store";

let dispose: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.useRealTimers();
  setLanguage("ja");
});

const tick = async () => {
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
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

const pythonPermission = [{ permission: "python.spawn", risk: "code" }];

function mount(
  entries: ExtensionEntryDto[],
  portOver: Partial<ExtensionsPort> = {},
) {
  const fake = createFakePort(portOver);
  const notify = vi.fn();
  const onChanged = vi.fn();
  const [rows, setRows] = createSignal<ExtensionRow[]>(entries.map(toRow));
  dispose = render(
    () => (
      <ExtensionList
        rows={rows}
        port={fake.port}
        blocked={() => false}
        notify={notify}
        onChanged={onChanged}
      />
    ),
    document.body,
  );
  return { fake, notify, onChanged, setRows };
}

const row = (id: string) =>
  document.querySelector<HTMLElement>(`[data-extension-id="${id}"]`);
// 有効 / 無効のスイッチは、詳細ダイアログの右上にある（一覧の行には無い）。
const switchOf = (_id: string) =>
  document.querySelector<HTMLInputElement>("input.extension-switch");
const ids = () =>
  [...document.querySelectorAll<HTMLElement>(".extension-row")].map(
    (el) => el.dataset.extensionId,
  );
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const envCheck = () =>
  document.querySelector<HTMLInputElement>("input.delete-env");
const callsOf = (fake: FakePort, name: string) =>
  fake.calls.filter((c) => c.name === name);

async function toggle(id: string) {
  if (!switchOf(id)) await openDetail(id);
  switchOf(id)?.click();
  await tick();
}

// [削除] は、詳細ダイアログの右上にある（一覧の行には無い）。
const deleteButton = () =>
  document.querySelector<HTMLButtonElement>("button.extension-delete");
const openDetail = async (id: string) => {
  row(id)
    ?.querySelector<HTMLButtonElement>("button.extension-row-button")
    ?.click();
  await tick();
};
const openDelete = async (id: string) => {
  await openDetail(id);
  deleteButton()?.click();
  await tick();
};

describe("一覧: 行の表示", () => {
  it("行には、版ではなく発行元（制作者）を出す", () => {
    mount([entry({ publisher: "Acme Inc." })]);
    const r = row("acme.tool");
    expect(r?.querySelector(".extension-publisher")?.textContent).toBe(
      "Acme Inc.",
    );
    expect(r?.querySelector(".extension-version")).toBeNull();
    expect(r?.textContent).not.toContain("1.2.3");
  });

  it("発行元が書かれていない行には「発行元の記載なし」を出す", () => {
    mount([entry({ publisher: null })]);
    expect(
      row("acme.tool")?.querySelector(".extension-publisher")?.textContent,
    ).toBe(t("extensions.list.publisherNone"));
  });

  it("詳細ダイアログは、タイトルのすぐ下に「発行元 | バージョン」を出し、アイコンは 64px", async () => {
    mount([entry({ display_name: "Acme Tool", publisher: "Acme Inc." })]);
    await openDetail("acme.tool");
    const meta = document.querySelector(".extension-detail-meta");
    expect(
      [...(meta?.children ?? [])].map((el) => el.textContent?.trim()),
    ).toEqual(["Acme Inc.", "|", "1.2.3"]);
    const title = document.querySelector(".extension-detail-titles");
    expect(title?.firstElementChild?.tagName).toBe("H3");
    expect(title?.lastElementChild).toBe(meta);
    expect(
      document.querySelector<HTMLElement>(
        ".extension-detail-head .extension-icon",
      )?.style.width,
    ).toBe("64px");
  });

  it("アイコンが無い行には、既定のブロックの絵（$(extension)）を出す", () => {
    mount([entry()]);
    const icon = row("acme.tool")?.querySelector(".extension-icon");
    expect(icon?.querySelector("svg")).not.toBeNull();
    expect(icon?.querySelector("img")).toBeNull();
  });

  it("マニフェストの icon があれば、その画像を <img> で読む（スクリプトは動かない）", () => {
    mount([entry({ icon: "assets/icon.svg" })]);
    const img = row("acme.tool")?.querySelector<HTMLImageElement>(
      ".extension-icon img",
    );
    expect(img?.getAttribute("src")).toMatch(
      /^(unno:\/\/localhost|http:\/\/unno\.localhost)\/ext\/acme\.tool\/assets\/icon\.svg$/,
    );
    expect(row("acme.tool")?.querySelector(".extension-icon svg")).toBeNull();
  });

  it("画像が読めなければ、既定のブロックの絵に戻る", async () => {
    mount([entry({ icon: "assets/icon.svg" })]);
    const img = row("acme.tool")?.querySelector<HTMLImageElement>(
      ".extension-icon img",
    );
    img?.dispatchEvent(new Event("error"));
    await tick();
    expect(row("acme.tool")?.querySelector(".extension-icon img")).toBeNull();
    expect(
      row("acme.tool")?.querySelector(".extension-icon svg"),
    ).not.toBeNull();
  });

  it("[詳細] のボタンは無く、行をクリックすると詳細のダイアログが開く", async () => {
    mount([entry({ display_name: "Acme Tool" })]);
    expect(row("acme.tool")?.textContent).not.toContain("詳細");
    expect(dialog()).toBeNull();
    row("acme.tool")
      ?.querySelector<HTMLButtonElement>("button.extension-row-button")
      ?.click();
    await tick();
    expect(dialog()?.textContent).toContain("Acme Tool");
    expect(dialog()?.getAttribute("aria-label")).toBe(
      t("extensions.detail.title"),
    );
  });
});

describe("一覧: 有効 / 無効のスイッチ（詳細ダイアログの右上）", () => {
  it("有効な行のスイッチは入っていて、押すと setEnabled(id, false) を呼ぶ", async () => {
    const s = mount([entry()]);
    expect(
      row("acme.tool")?.querySelector("input.extension-switch"),
    ).toBeNull();
    await openDetail("acme.tool");
    expect(switchOf("acme.tool")?.checked).toBe(true);
    expect(switchOf("acme.tool")?.getAttribute("role")).toBe("switch");
    expect(switchOf("acme.tool")?.getAttribute("aria-label")).toBeTruthy();
    await toggle("acme.tool");
    expect(callsOf(s.fake, "setEnabled")[0]?.args).toEqual([
      "acme.tool",
      false,
    ]);
    expect(s.onChanged).toHaveBeenCalled();
  });

  it("無効な行のスイッチは切れていて、押すと setEnabled(id, true) を呼ぶ", async () => {
    const s = mount([
      entry({ status: "disabled", disabled_reason: "user_disabled" }),
    ]);
    await openDetail("acme.tool");
    expect(switchOf("acme.tool")?.checked).toBe(false);
    expect(switchOf("acme.tool")?.disabled).toBe(false);
    await toggle("acme.tool");
    expect(callsOf(s.fake, "setEnabled")[0]?.args).toEqual(["acme.tool", true]);
  });

  it("Python を使う拡張機能を無効にして環境を消せなかったら、通知する", async () => {
    const s = mount([entry({ declared_permissions: pythonPermission })], {
      setEnabled: async () => ({ envRemoved: false }),
    });
    await toggle("acme.tool");
    expect(s.notify).toHaveBeenCalledWith(
      "warn",
      t("extensions.list.envNotRemoved"),
    );
    expect(t("extensions.list.envNotRemoved")).toBe("環境を消せませんでした");
  });

  it("環境を消せたとき・Python を使わないとき・有効にしたときは、通知しない", async () => {
    const removed = mount([entry({ declared_permissions: pythonPermission })], {
      setEnabled: async () => ({ envRemoved: true }),
    });
    await toggle("acme.tool");
    expect(removed.notify).not.toHaveBeenCalled();
    dispose?.();
    document.body.innerHTML = "";

    const plain = mount([entry()], {
      setEnabled: async () => ({ envRemoved: false }),
    });
    await toggle("acme.tool");
    expect(plain.notify).not.toHaveBeenCalled();
    dispose?.();
    document.body.innerHTML = "";

    const enabling = mount(
      [entry({ status: "disabled", declared_permissions: pythonPermission })],
      { setEnabled: async () => ({ envRemoved: false }) },
    );
    await toggle("acme.tool");
    expect(enabling.notify).not.toHaveBeenCalled();
  });

  it("setEnabled が失敗したら、エラーを通知する", async () => {
    const s = mount([entry()], {
      setEnabled: async () => {
        throw new Error("boom");
      },
    });
    await toggle("acme.tool");
    expect(s.notify).toHaveBeenCalledWith(
      "error",
      t("extensions.list.toggleFailed"),
    );
  });

  it("処理中は、同じ行のスイッチを押せず、二重に呼ばない", async () => {
    let release: (() => void) | undefined;
    const s = mount([entry()], {
      setEnabled: () =>
        new Promise<{ envRemoved: boolean }>((resolve) => {
          release = () => resolve({ envRemoved: false });
        }),
    });
    await openDetail("acme.tool");
    switchOf("acme.tool")?.click();
    await tick();
    expect(switchOf("acme.tool")?.disabled).toBe(true);
    switchOf("acme.tool")?.click();
    await tick();
    expect(callsOf(s.fake, "setEnabled")).toHaveLength(1);
    release?.();
    await tick();
    expect(switchOf("acme.tool")?.disabled).toBe(false);
  });
});

describe("一覧: 有効にできない理由（FR-011）", () => {
  it.each([
    [
      "missingDependency",
      "MissingDependency",
      "extensions.reason.missingDependency",
    ],
    [
      "versionMismatch",
      "DependencyVersion",
      "extensions.reason.versionMismatch",
    ],
  ] as const)(
    "%s の行は、理由を出し、有効にするスイッチが押せない",
    async (_name, kind, key) => {
      const s = mount([
        entry({
          status: "disabled",
          disabled_reason: "dependency_disabled",
          problems: [
            {
              extension_id: "acme.tool",
              version: "1.2.3",
              kind,
              pointer: "/dependencies/0",
              message: "base.lib が見つかりません",
              detail: null,
            },
          ],
        }),
      ]);
      const reason = row("acme.tool")?.querySelector(".extension-reason");
      expect(reason?.textContent).toContain(t(key));
      expect(reason?.textContent).toContain("base.lib が見つかりません");
      await openDetail("acme.tool");
      expect(switchOf("acme.tool")?.disabled).toBe(true);
      switchOf("acme.tool")?.click();
      await tick();
      expect(callsOf(s.fake, "setEnabled")).toHaveLength(0);
    },
  );

  it("問題の無い行には、理由を出さない", () => {
    mount([entry()]);
    expect(row("acme.tool")?.querySelector(".extension-reason")).toBeNull();
  });

  it("問題の文の HTML・制御文字は、文字として出す", () => {
    mount([
      entry({
        status: "disabled",
        problems: [
          {
            extension_id: "acme.tool",
            version: null,
            kind: "MissingDependency",
            pointer: "",
            message: `<img src=x onerror=alert(1)>\u0000‮`,
            detail: null,
          },
        ],
      }),
    ]);
    const reason = row("acme.tool")?.querySelector(".extension-reason");
    expect(reason?.querySelector("img")).toBeNull();
    expect(reason?.textContent).toContain("<img");
    expect(reason?.textContent).not.toContain("\u0000");
  });
});

describe("一覧: 削除の確認", () => {
  const confirmButton = () =>
    document.querySelector<HTMLButtonElement>("button.delete-confirm");
  const cancelButton = () =>
    document.querySelector<HTMLButtonElement>("button.delete-cancel");

  it("詳細の [削除] を押すと確認が出て、押すまで remove は呼ばれない。プロジェクトのデータは消えないと文で示す", async () => {
    const s = mount([entry({ display_name: "Acme Tool" })]);
    expect(dialog()).toBeNull();
    await openDelete("acme.tool");
    expect(dialog()?.textContent).toContain("Acme Tool");
    expect(dialog()?.textContent).toContain(t("extensions.delete.projectData"));
    expect(t("extensions.delete.projectData", "ja")).toContain(
      "プロジェクトのデータは消えません",
    );
    expect(t("extensions.delete.projectData", "en")).toMatch(/project data/i);
    expect(callsOf(s.fake, "remove")).toHaveLength(0);
  });

  it("Python を使う拡張機能には「Python の環境も削除する」があり、既定オンで、選べる", async () => {
    const s = mount([entry({ declared_permissions: pythonPermission })]);
    await openDelete("acme.tool");
    expect(t("extensions.delete.pythonEnv", "ja")).toBe(
      "Python の環境も削除する",
    );
    expect(dialog()?.textContent).toContain(t("extensions.delete.pythonEnv"));
    expect(envCheck()?.checked).toBe(true);
    expect(envCheck()?.disabled).toBe(false);
    envCheck()?.click();
    await tick();
    expect(envCheck()?.checked).toBe(false);
    confirmButton()?.click();
    await tick();
    expect(callsOf(s.fake, "remove")[0]?.args).toEqual([
      "acme.tool",
      "1.2.3",
      false,
    ]);
    expect(dialog()).toBeNull();
    expect(s.onChanged).toHaveBeenCalled();
  });

  it("環境の項目を触らなければ、removePythonEnv = true で remove を呼ぶ", async () => {
    const s = mount([entry({ declared_permissions: pythonPermission })]);
    await openDelete("acme.tool");
    confirmButton()?.click();
    await tick();
    expect(callsOf(s.fake, "remove")[0]?.args).toEqual([
      "acme.tool",
      "1.2.3",
      true,
    ]);
  });

  it("Python を使わない拡張機能には、環境の項目を出さず、removePythonEnv は偽", async () => {
    const s = mount([entry()]);
    await openDelete("acme.tool");
    expect(envCheck()).toBeNull();
    expect(dialog()?.textContent).not.toMatch(/Python|uv/);
    confirmButton()?.click();
    await tick();
    expect(callsOf(s.fake, "remove")[0]?.args).toEqual([
      "acme.tool",
      "1.2.3",
      false,
    ]);
  });

  it("[キャンセル]・Esc は、何も削除しない", async () => {
    const s = mount([entry()]);
    await openDelete("acme.tool");
    cancelButton()?.click();
    await tick();
    expect(dialog()).toBeNull();
    await openDelete("acme.tool");
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await tick();
    expect(dialog()).toBeNull();
    expect(callsOf(s.fake, "remove")).toHaveLength(0);
  });

  it("remove が失敗したら、エラーを通知する", async () => {
    const s = mount([entry()], {
      remove: async () => {
        throw new Error("boom");
      },
    });
    await openDelete("acme.tool");
    confirmButton()?.click();
    await tick();
    expect(s.notify).toHaveBeenCalledWith(
      "error",
      t("extensions.list.removeFailed"),
    );
  });

  it("開発用（origin が dev）の拡張機能には、詳細にも [削除] を出さない", async () => {
    mount([entry({ origin: "dev" })]);
    await openDetail("acme.tool");
    expect(deleteButton()).toBeNull();
  });
});

describe("一覧: 検索（名前・ID・発行元。100 ms のデバウンス）", () => {
  const entries = () => [
    entry({ id: "a.alpha", display_name: "Alpha Tool", publisher: "Acme" }),
    entry({ id: "b.beta", display_name: "Beta", publisher: "Globex" }),
    entry({ id: "c.gamma", display_name: "Gamma", publisher: null }),
  ];
  const search = () =>
    document.querySelector<HTMLInputElement>("input.extension-search");
  function type(value: string) {
    const input = search();
    if (!input) throw new Error("検索欄が無い");
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  it("入力から 100 ms たつまでは絞り込まず、たつと絞り込む", async () => {
    mount(entries());
    expect(ids()).toEqual(["a.alpha", "b.beta", "c.gamma"]);
    type("beta");
    await vi.advanceTimersByTimeAsync(99);
    expect(ids()).toEqual(["a.alpha", "b.beta", "c.gamma"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ids()).toEqual(["b.beta"]);
  });

  it("続けて入力すると、最後の入力から 100 ms で 1 回だけ絞り込む", async () => {
    mount(entries());
    type("g");
    await vi.advanceTimersByTimeAsync(60);
    type("glob");
    await vi.advanceTimersByTimeAsync(60);
    expect(ids()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(40);
    expect(ids()).toEqual(["b.beta"]);
  });

  it("名前・ID・発行元のどれでも、大文字小文字を区別せずに絞り込む", async () => {
    mount(entries());
    for (const [query, expected] of [
      ["ALPHA", ["a.alpha"]],
      ["c.gam", ["c.gamma"]],
      ["acme", ["a.alpha"]],
      ["tool", ["a.alpha"]],
    ] as const) {
      type(query);
      await vi.advanceTimersByTimeAsync(100);
      expect(ids()).toEqual(expected);
    }
  });

  it("空にすると全部に戻る。前後の空白は無視する。該当なしは案内を出す", async () => {
    mount(entries());
    type("  beta ");
    await vi.advanceTimersByTimeAsync(100);
    expect(ids()).toEqual(["b.beta"]);
    type("zzz");
    await vi.advanceTimersByTimeAsync(100);
    expect(ids()).toEqual([]);
    expect(document.body.textContent).toContain(t("extensions.search.none"));
    type("");
    await vi.advanceTimersByTimeAsync(100);
    expect(ids()).toHaveLength(3);
    expect(document.body.textContent).not.toContain(
      t("extensions.search.none"),
    );
  });

  it("絞り込み中に一覧が更新されても、絞り込みは保たれる", async () => {
    const s = mount(entries());
    type("beta");
    await vi.advanceTimersByTimeAsync(100);
    s.setRows(entries().map(toRow));
    await tick();
    expect(ids()).toEqual(["b.beta"]);
  });

  it("検索欄にはラベルがある（日英）", () => {
    mount(entries());
    expect(search()?.getAttribute("aria-label")).toBe(
      t("extensions.search.label"),
    );
  });
});

describe("一覧: Python を使わない利用者に、Python・uv の表示を出さない", () => {
  it("Python を使う拡張機能が 1 つも無いとき、一覧・行・削除の確認のどこにも出ない（日英）", async () => {
    mount([
      entry({ id: "a.one", publisher: "Acme" }),
      entry({
        id: "b.two",
        status: "disabled",
        problems: [
          {
            extension_id: "b.two",
            version: null,
            kind: "MissingDependency",
            pointer: "",
            message: "足りない",
            detail: null,
          },
        ],
      }),
    ]);
    for (const language of ["ja", "en"] as const) {
      setLanguage(language);
      await tick();
      expect(document.body.textContent).not.toMatch(/python|\buv\b/i);
    }
    await openDelete("a.one");
    expect(document.body.textContent).not.toMatch(/python|\buv\b/i);
  });
});
