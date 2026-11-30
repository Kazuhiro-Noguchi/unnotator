// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, describe, expect, it } from "vitest";
import { t } from "../../i18n";
import { createFakePort, type ExtensionsPort } from "../extensions/port";
import { createTrustStore, type TrustHost } from "../trust/store";
import { AdvancedPage, createAdvancedSections } from "./AdvancedPage";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(over: Partial<ExtensionsPort> = {}) {
  let folders = ["/data/a", "/data/b"];
  const fake = createFakePort({
    trustList: async () => folders,
    trustSet: async (folder, trusted) => {
      if (!trusted) folders = folders.filter((f) => f !== folder);
    },
    trustStatus: async () => ({ trusted: true, installed_count: 2 }),
    ...over,
  });
  const host: TrustHost = {
    setRestricted: (on) =>
      void fake.calls.push({ name: "host.setRestricted", args: [on] }),
    deactivateAll: async () => {},
    trigger: async () => {},
    blockedCounts: () => new Map(),
    onDidChangeBlocked: () => ({ dispose() {} }),
  };
  const store = createTrustStore({ port: fake.port, host });
  const sections = createAdvancedSections();
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(
    () => <AdvancedPage port={fake.port} trust={store} sections={sections} />,
    root,
  );
  return { fake, store, sections, root };
}

const revokeButtons = (root: HTMLElement) =>
  [...root.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === t("settings.advanced.trust.revoke"),
  );

describe("詳細設定ページ: 信頼したフォルダ", () => {
  it("信頼したフォルダの一覧と、それぞれの [取り消し] が出る", async () => {
    const s = setup();
    await flush();
    const items = [...s.root.querySelectorAll(".trusted-folder")];
    expect(
      items.map((i) => i.querySelector(".trusted-folder-path")?.textContent),
    ).toEqual(["/data/a", "/data/b"]);
    expect(revokeButtons(s.root)).toHaveLength(2);
  });

  it("一覧が空なら、空の案内が出る", async () => {
    const s = setup({ trustList: async () => [] });
    await flush();
    expect(s.root.textContent).toContain(t("settings.advanced.trust.empty"));
  });

  it("[取り消し] は trust_set(folder, false) を呼び、一覧から消える", async () => {
    const s = setup();
    await flush();
    revokeButtons(s.root)[0]?.click();
    await flush();
    const call = s.fake.calls.find((c) => c.name === "trustSet");
    expect(call?.args).toEqual(["/data/a", false]);
    expect(
      [...s.root.querySelectorAll(".trusted-folder-path")].map(
        (e) => e.textContent,
      ),
    ).toEqual(["/data/b"]);
  });

  it("開いているプロジェクトを取り消すと、すぐ制限に入る", async () => {
    const s = setup();
    await s.store.beforeOpen("/data/a");
    expect(s.store.state().phase).toBe("trusted");
    // 取り消しのあと、そのフォルダは信頼されていない
    (s.fake.port as ExtensionsPort).trustStatus = async () => ({
      trusted: false,
      installed_count: 2,
    });
    await flush();
    revokeButtons(s.root)[0]?.click();
    await flush();
    expect(s.store.state().phase).toBe("chosen");
    expect(
      s.fake.calls.some(
        (c) => c.name === "host.setRestricted" && c.args[0] === true,
      ),
    ).toBe(true);
  });

  it("取り消しに失敗したら、一覧はそのまま。失敗を知らせる", async () => {
    const s = setup({
      trustSet: async () => {
        throw new Error("io");
      },
    });
    await flush();
    revokeButtons(s.root)[0]?.click();
    await flush();
    expect(s.root.querySelector('[role="alert"]')).not.toBeNull();
    expect(s.root.querySelectorAll(".trusted-folder")).toHaveLength(2);
  });

  it("一覧を読めなかったら、失敗を知らせる", async () => {
    const s = setup({
      trustList: async () => {
        throw new Error("io");
      },
    });
    await flush();
    expect(s.root.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe("詳細設定ページ: 節を足せる構造", () => {
  it("あとから足した節（開発者モードなど）が、order の順で出る", async () => {
    const s = setup();
    await flush();
    s.sections.add({
      id: "devmode",
      order: 10,
      render: () => <section data-section="devmode">dev</section>,
    });
    await flush();
    const ids = [...s.root.querySelectorAll("[data-section]")].map((e) =>
      e.getAttribute("data-section"),
    );
    expect(ids).toEqual(["devmode", "trust"]);
  });
});
