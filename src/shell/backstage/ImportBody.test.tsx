// @vitest-environment happy-dom
// インポートのダイアログの中身: 「アセットの追加」（既定）と「アノテーションのインポート」を切り替える。
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../i18n";
import { importPageBody, provideAssetAddPage, provideImportPage } from ".";

let dispose: (() => void) | undefined;
beforeEach(() => setLanguage("ja"));
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  provideAssetAddPage(null);
  provideImportPage(null);
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const q = (selector: string) => document.querySelector<HTMLElement>(selector);

describe("インポートのダイアログの中身", () => {
  it("既定は「アセットの追加」。切り替えると、アノテーションのインポートの案内（部品が無いとき）を出す", async () => {
    provideAssetAddPage({
      port: {
        plan: vi.fn(),
        run: vi.fn(),
        cancel: vi.fn(),
        onProgress: () => () => {},
      },
      pickFiles: async () => null,
      pickFolder: async () => null,
      onDone: vi.fn(),
    });
    dispose = render(() => importPageBody(), document.body);
    expect(q(".asset-add")).not.toBeNull();
    const tabs = [
      ...document.querySelectorAll<HTMLElement>(".import-kind-tab"),
    ];
    expect(tabs).toHaveLength(3);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    tabs[2]?.click();
    await tick();
    expect(q(".asset-add")).toBeNull();
    expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
    // 変換して追加（部品が無いときは案内だけ）
    tabs[1]?.click();
    await tick();
    expect(q(".asset-add")).toBeNull();
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
  });

  it("アセットの追加の部品が渡される前は、案内だけ", () => {
    dispose = render(() => importPageBody(), document.body);
    expect(q(".asset-add")).toBeNull();
  });
});
