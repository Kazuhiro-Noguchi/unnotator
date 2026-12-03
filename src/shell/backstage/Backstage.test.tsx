// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ctx } from "../services";
import { setBackstagePage } from "../ui-state";
import Backstage from "./Backstage";
import { provideExportPage } from "./index";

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
