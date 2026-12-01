// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, describe, expect, it } from "vitest";
import { format, t } from "../../i18n";
import { ExtensionsView } from "../extensions/ExtensionsView";
import { createFakePort } from "../extensions/port";
import { createExtensionStore } from "../extensions/store";
import { createStatusStore } from "../status/store";
import { RestrictedBanner } from "./RestrictedBanner";
import { bindTrustStatus } from "./status";
import { createTrustStore, type TrustHost } from "./store";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(status = { trusted: false, installed_count: 2 }) {
  let counts = new Map<string, number>();
  const listeners = new Set<() => void>();
  const host: TrustHost = {
    setRestricted: () => {},
    deactivateAll: async () => {},
    trigger: async () => {},
    blockedCounts: () => counts,
    onDidChangeBlocked: (l) => {
      listeners.add(l);
      return { dispose: () => void listeners.delete(l) };
    },
  };
  const fake = createFakePort({ trustStatus: async () => status });
  const store = createTrustStore({ port: fake.port, host });
  return {
    fake,
    store,
    setCounts(next: Map<string, number>) {
      counts = next;
      for (const l of [...listeners]) l();
    },
  };
}

function mount(ui: () => import("solid-js").JSX.Element) {
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(ui, root);
  return root;
}

describe("RestrictedBanner（サイドバーの帯）", () => {
  it("制限中だけ出る。固定の文言と [このプロジェクトを信頼する]", async () => {
    const s = setup();
    const root = mount(() => <RestrictedBanner store={s.store} />);
    expect(root.querySelector(".restricted-banner")).toBeNull();
    await s.store.beforeOpen("/p");
    await flush();
    const banner = root.querySelector(".restricted-banner");
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain(t("trust.banner.text"));
    expect(
      [...root.querySelectorAll("button")].map((b) => b.textContent?.trim()),
    ).toContain(t("trust.banner.trust"));
  });

  it("導入ゼロ・信頼済みでは出ない", async () => {
    const a = setup({ trusted: false, installed_count: 0 });
    const root = mount(() => <RestrictedBanner store={a.store} />);
    await a.store.beforeOpen("/p");
    await flush();
    expect(root.querySelector(".restricted-banner")).toBeNull();
  });

  it("[このプロジェクトを信頼する] で、信頼に移り、帯が消える", async () => {
    const s = setup();
    const root = mount(() => <RestrictedBanner store={s.store} />);
    await s.store.beforeOpen("/p");
    await flush();
    (
      root.querySelector(".restricted-banner button") as HTMLButtonElement
    ).click();
    await flush();
    expect(s.store.state().phase).toBe("trusted");
    expect(root.querySelector(".restricted-banner")).toBeNull();
  });

  it("止めた起動の件数が出る（0 のときは出さない）", async () => {
    const s = setup();
    const root = mount(() => <RestrictedBanner store={s.store} />);
    await s.store.beforeOpen("/p");
    await flush();
    expect(root.querySelector(".restricted-blocked")).toBeNull();
    s.setCounts(
      new Map([
        ["acme.a", 2],
        ["acme.b", 1],
      ]),
    );
    await flush();
    expect(root.querySelector(".restricted-blocked")?.textContent).toBe(
      format(t("trust.banner.blocked"), { count: 3 }),
    );
  });

  it("文言は固定: 拡張機能の入力（名前など）が帯に入らない", async () => {
    const s = setup();
    const root = mount(() => <RestrictedBanner store={s.store} />);
    await s.store.beforeOpen("/p");
    s.setCounts(new Map([["<b>evil</b>", 1]]));
    await flush();
    const banner = root.querySelector(".restricted-banner");
    expect(banner?.innerHTML).not.toContain("evil");
    expect(banner?.querySelector("b")).toBeNull();
  });
});

describe("サイドバーの行（止めた起動）", () => {
  it("止めた拡張機能の行に、「制限モードのため起動していません」が出る", async () => {
    const s = setup();
    const entry = {
      id: "acme.a",
      version: "1.0.0",
      origin: "installed",
      status: "enabled",
      installed_versions: ["1.0.0"],
      problems: [],
      declared_permissions: [],
    };
    const fake = createFakePort({ list: async () => [entry as never] });
    const extStore = createExtensionStore({ port: fake.port });
    await extStore.refresh();
    const root = mount(() => (
      <ExtensionsView store={extStore} onInstall={() => {}} trust={s.store} />
    ));
    await s.store.beforeOpen("/p");
    s.setCounts(new Map([["acme.a", 1]]));
    await flush();
    const row = root.querySelector('[data-extension-id="acme.a"]');
    expect(row?.textContent).toContain(t("trust.row.blocked"));
    expect(root.querySelector(".restricted-banner")).not.toBeNull();
  });
});

describe("ステータスバーの「制限モード」の印", () => {
  it("制限中だけ出て、クリックのコマンドは選択を開く", async () => {
    const s = setup();
    const status = createStatusStore();
    const off = bindTrustStatus({ store: s.store, status });
    expect(status.items("left").concat(status.items("right"))).toHaveLength(0);
    await s.store.beforeOpen("/p");
    const items = status.items("left").concat(status.items("right"));
    expect(items).toHaveLength(1);
    expect(items[0]?.text).toContain(t("trust.status.restricted"));
    expect(items[0]?.command).toBe("core.trust.choose");
    await s.store.trust();
    expect(status.items("left").concat(status.items("right"))).toHaveLength(0);
    off();
  });
});
