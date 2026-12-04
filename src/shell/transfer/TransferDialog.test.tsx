// @vitest-environment happy-dom
// 取り込み・書き出しのダイアログの試験（リボンの「インポート」「エクスポート」から開く）。
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../i18n";
import { provideExportPage, provideImportPage } from "../backstage";
import { ctx } from "../services";
import {
  closeTransferDialog,
  openTransferDialog,
  transferDialog,
} from "../ui-state";
import TransferDialog from "./TransferDialog";

let dispose: (() => void) | undefined;
beforeEach(() => setLanguage("ja"));
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  setLanguage("en");
  provideExportPage(null);
  provideImportPage(null);
  closeTransferDialog();
  ctx.set("projectOpen", false);
});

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

function mount(kind: "import" | "export") {
  const onClose = vi.fn();
  dispose = render(
    () => <TransferDialog kind={kind} onClose={onClose} />,
    document.body,
  );
  // インポートは、既定が「アセットの追加」。これらの試験はアノテーションのインポート側を見る。
  if (kind === "import") {
    document.querySelectorAll<HTMLElement>(".import-kind-tab")[2]?.click();
  }
  return { onClose };
}

describe("TransferDialog", () => {
  it("openTransferDialog / closeTransferDialog が種別の状態を切り替える", () => {
    expect(transferDialog()).toBeNull();
    openTransferDialog("export");
    expect(transferDialog()).toBe("export");
    closeTransferDialog();
    expect(transferDialog()).toBeNull();
  });

  it.each([
    ["import", "インポート"],
    ["export", "エクスポート"],
  ] as const)(
    "%s は、見出しつきのダイアログに、渡された部品のページを出す",
    (kind, title) => {
      provideEmpty();
      mount(kind);
      expect(
        document.querySelector('[role="dialog"]')?.getAttribute("aria-label"),
      ).toBe(title);
      expect(
        document.querySelector(".transfer-page, .transfer-empty"),
      ).not.toBeNull();
    },
  );

  it("部品を渡す前は、案内だけを出す", () => {
    mount("export");
    expect(document.querySelector(".backstage-guide")).not.toBeNull();
    expect(document.querySelector(".transfer-page")).toBeNull();
  });

  it.each(["import", "export"] as const)(
    "形式が 0 件のとき、%s は案内と拡張機能への導線を出す（FR-007）",
    (kind) => {
      const openExtensions = provideEmpty();
      mount(kind);
      expect(document.querySelector(".transfer-empty")).not.toBeNull();
      document
        .querySelector<HTMLButtonElement>(".transfer-open-extensions")
        ?.click();
      expect(openExtensions).toHaveBeenCalledTimes(1);
    },
  );

  it("形式があれば、左に一覧（タイトルだけ）、右に設定の 2 列で、最初の形式を選んで出す", () => {
    provideExportPage({
      porters: {
        entries: () => [
          {
            key: "com.example.a/out",
            kind: "export",
            extId: "com.example.a",
            extName: "Alpha",
            title: "CSV",
            fileExtensions: [".csv"],
            output: "file",
            includesRelations: false,
            includesGroups: false,
            optionsSchema: null,
            usable: { ok: true },
          } as never,
        ],
        subscribe: () => () => {},
      },
      runner,
      selectedAssetIds: () => [],
      labels: () => [],
      pickLocation: vi.fn(),
      confirm: vi.fn(),
      openExtensions: vi.fn(),
      onReport: vi.fn(),
    });
    mount("export");
    const row = document.querySelector(".transfer-list .transfer-porter");
    expect(row?.textContent).toBe("CSV");
    expect(
      row?.getAttribute("aria-selected") === "true" ||
        row?.getAttribute("aria-current") === "true",
    ).toBe(true);
    expect(
      document.querySelector(".transfer-settings .transfer-common"),
    ).not.toBeNull();
    expect(document.querySelector(".transfer-empty")).toBeNull();
  });

  it("Esc と閉じるボタンで閉じる", () => {
    provideEmpty();
    const { onClose } = mount("import");
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    document.querySelector<HTMLButtonElement>(".dialog-header button")?.click();
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("実行中は、開き直すと実行中の表示（RunView）が見える。閉じても実行は止めない", () => {
    let active = true;
    const listeners = new Set<() => void>();
    const running = {
      ...runner,
      current: () =>
        active
          ? ({
              phase: "running",
              fraction: 0.5,
              message: "",
              request: { porter: { title: "CSV" } },
            } as never)
          : null,
      isActive: () => active,
      subscribe: (l: () => void) => {
        listeners.add(l);
        return () => void listeners.delete(l);
      },
    };
    provideExportPage({
      porters: {
        entries: () => [
          {
            key: "com.example.a/out",
            kind: "export",
            extId: "com.example.a",
            extName: "Alpha",
            title: "CSV",
            fileExtensions: [".csv"],
            output: "file",
            includesRelations: false,
            includesGroups: false,
            optionsSchema: null,
            usable: { ok: true },
          } as never,
        ],
        subscribe: () => () => {},
      },
      runner: running,
      selectedAssetIds: () => [],
      labels: () => [],
      pickLocation: vi.fn(),
      confirm: vi.fn(),
      openExtensions: vi.fn(),
      onReport: vi.fn(),
    });
    mount("export");
    expect(document.querySelector(".transfer-progress")).not.toBeNull();
    dispose?.();
    document.body.innerHTML = "";
    expect(running.cancel).not.toHaveBeenCalled();
    mount("export");
    expect(document.querySelector(".transfer-progress")).not.toBeNull();
    active = false;
  });
});
