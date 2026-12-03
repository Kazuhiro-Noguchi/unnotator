// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { TransferRun } from "../transfer/runner";
import RunView from "./RunView";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

function setup() {
  let run: TransferRun | null = null;
  const listeners = new Set<() => void>();
  const cancel = vi.fn(async () => {});
  const runner = {
    current: () => run,
    isActive: () =>
      run !== null &&
      ["preparing", "running", "finalizing", "cancelling"].includes(run.phase),
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    cancel,
  };
  dispose = render(() => <RunView runner={runner} />, document.body);
  return {
    cancel,
    set(over: Partial<TransferRun> | null) {
      run =
        over === null
          ? null
          : ({
              id: "r1",
              kind: "export",
              porter: "a/b",
              request: { porter: { title: "CSV" } },
              phase: "running",
              fraction: null,
              message: undefined,
              startedAt: 0,
              ...over,
            } as TransferRun);
      for (const l of [...listeners]) l();
    },
  };
}

const q = <T extends Element = HTMLElement>(s: string) =>
  document.querySelector<T>(s);

describe("RunView", () => {
  it("実行中でなければ何も出さない", () => {
    const s = setup();
    expect(q(".transfer-progress")).toBeNull();
    s.set({ phase: "done" });
    expect(q(".transfer-progress")).toBeNull();
  });

  it("形式名・メッセージ・進捗（割合 / 不定）・[キャンセル] を出す", () => {
    const s = setup();
    s.set({ fraction: null, message: "reading" });
    expect(q(".transfer-progress-title")?.textContent).toBe("CSV");
    expect(q(".transfer-progress-message")?.textContent).toBe("reading");
    expect(q("progress")?.hasAttribute("value")).toBe(false);
    s.set({ fraction: 0, message: "reading" });
    expect(q("progress")?.getAttribute("value")).toBe("0");
    s.set({ fraction: 0.5 });
    expect(q("progress")?.getAttribute("value")).toBe("0.5");
    q<HTMLButtonElement>(".transfer-cancel")?.click();
    expect(s.cancel).toHaveBeenCalledTimes(1);
  });

  it("キャンセル中は、押せず、「キャンセル中…」と理由を出す", () => {
    const s = setup();
    s.set({ phase: "cancelling" });
    const button = q<HTMLButtonElement>(".transfer-cancel");
    expect(button?.disabled).toBe(true);
    expect(button?.textContent).toBe(t("transfer.cancelling"));
    expect(button?.title).toBe(t("transfer.cancelling"));
  });

  it("拡張機能の文字は、テキストとしてだけ出す", () => {
    const s = setup();
    s.set({ message: "<img src=x onerror=alert(1)>" });
    expect(q(".transfer-progress-message img")).toBeNull();
    expect(q(".transfer-progress-message")?.textContent).toContain("<img");
  });
});
