// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, describe, expect, it } from "vitest";
import { t } from "../../i18n";
import { createFakePort } from "../extensions/port";
import { createTrustStore, type TrustHost } from "./store";
import { TrustDialog } from "./TrustDialog";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

const host: TrustHost = {
  setRestricted: () => {},
  deactivateAll: async () => {},
  trigger: async () => {},
  blockedCounts: () => new Map(),
  onDidChangeBlocked: () => ({ dispose() {} }),
};

async function setup(installed = 2) {
  const fake = createFakePort({
    trustStatus: async () => ({ trusted: false, installed_count: installed }),
  });
  const store = createTrustStore({ port: fake.port, host });
  await store.beforeOpen("/data/my-project");
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <TrustDialog store={store} />, root);
  return { fake, store };
}

const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );

describe("TrustDialog（信頼の選択）", () => {
  it("聞くとき、フォルダ名と、止める内容の文言が出る", async () => {
    await setup();
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("my-project");
    expect(dialog?.textContent).toContain(t("trust.dialog.body"));
  });

  it("導入ゼロ（聞かない）では出ない", async () => {
    await setup(0);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("既定のフォーカスは、[制限モードで開く]", async () => {
    await setup();
    await flush();
    const restricted = button(t("trust.dialog.restricted"));
    expect(restricted).toBeDefined();
    expect(document.activeElement).toBe(restricted);
  });

  it("[制限モードで開く] は、制限のまま閉じる（chosen）", async () => {
    const s = await setup();
    button(t("trust.dialog.restricted"))?.click();
    await flush();
    expect(s.store.state().phase).toBe("chosen");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("Esc は、[制限モードで開く] と同じ", async () => {
    const s = await setup();
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await flush();
    expect(s.store.state().phase).toBe("chosen");
  });

  it("閉じる（×）も、[制限モードで開く] と同じ", async () => {
    const s = await setup();
    (
      document.querySelector(
        `button[aria-label="${t("dialog.close")}"]`,
      ) as HTMLButtonElement
    ).click();
    await flush();
    expect(s.store.state().phase).toBe("chosen");
  });

  it("[信頼する] は、記録を書いて trusted になり、閉じる", async () => {
    const s = await setup();
    button(t("trust.dialog.trust"))?.click();
    await flush();
    expect(s.fake.calls.find((c) => c.name === "trustSet")?.args).toEqual([
      "/data/my-project",
      true,
    ]);
    expect(s.store.state().phase).toBe("trusted");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
