// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { createFakePort, type ExtensionsPort } from "../extensions/port";
import { createTrustStore } from "../trust/store";
import { AdvancedPage, createAdvancedSections } from "./AdvancedPage";
import { createDevModeSection, type DevModePort } from "./DevModeSection";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(
  options: {
    enabled?: boolean;
    folders?: string[];
    withFolderOps?: boolean;
    pick?: () => Promise<string | null>;
    over?: Partial<ExtensionsPort>;
  } = {},
) {
  let state = {
    enabled: options.enabled ?? false,
    folders: options.folders ?? ["/dev/a"],
  };
  const fake = createFakePort({
    devModeGet: async () => ({ ...state }),
    devModeSet: async (enabled: boolean) => {
      state = { ...state, enabled };
    },
    trustList: async () => [],
    ...options.over,
  });
  const folderCalls: { name: string; path: string }[] = [];
  const port: DevModePort = {
    devModeGet: fake.port.devModeGet,
    devModeSet: fake.port.devModeSet,
    ...(options.withFolderOps === false
      ? {}
      : {
          devModeAddFolder: async (path: string) => {
            folderCalls.push({ name: "add", path });
            state = { ...state, folders: [...state.folders, path] };
          },
          devModeRemoveFolder: async (path: string) => {
            folderCalls.push({ name: "remove", path });
            state = {
              ...state,
              folders: state.folders.filter((f) => f !== path),
            };
          },
        }),
  };
  const sections = createAdvancedSections();
  sections.add(
    createDevModeSection({
      port,
      pickFolder: options.pick ?? (async () => "/dev/picked"),
    }),
  );
  const trust = createTrustStore({
    port: fake.port,
    host: {
      setRestricted: () => {},
      deactivateAll: async () => {},
      trigger: async () => {},
      blockedCounts: () => new Map(),
      onDidChangeBlocked: () => ({ dispose() {} }),
    },
  });
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(
    () => <AdvancedPage port={fake.port} trust={trust} sections={sections} />,
    root,
  );
  return { fake, root, folderCalls, state: () => state };
}

const sw = (root: HTMLElement) =>
  root.querySelector(".devmode-switch") as HTMLInputElement;
const folderPaths = (root: HTMLElement) =>
  [...root.querySelectorAll(".devmode-folder-path")].map((e) => e.textContent);
const button = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;

describe("開発者モードの節", () => {
  it("既定はオフ。説明に、制限は緩まないと書いてある", async () => {
    const s = setup();
    await flush();
    expect(sw(s.root).checked).toBe(false);
    expect(s.root.textContent).toContain(t("settings.advanced.devMode.help"));
    expect(t("settings.advanced.devMode.help")).toMatch(/緩まない|not relaxed/);
  });

  it("信頼したフォルダの節より上に出る", async () => {
    const s = setup();
    await flush();
    const ids = [...s.root.querySelectorAll("[data-section]")].map((e) =>
      e.getAttribute("data-section"),
    );
    expect(ids).toEqual(["devmode", "trust"]);
  });

  it("オフの間は、開発用フォルダの一覧・追加・削除・自動再読込が出ない", async () => {
    const s = setup({ folders: ["/dev/a"] });
    await flush();
    expect(s.root.querySelector(".devmode-folders")).toBeNull();
    expect(folderPaths(s.root)).toEqual([]);
    expect(button(s.root, t("settings.advanced.devMode.add"))).toBeUndefined();
    expect(
      button(s.root, t("settings.advanced.devMode.remove")),
    ).toBeUndefined();
    expect(s.root.textContent).not.toMatch(/自動再読込|auto-?reload/i);
  });

  it("スイッチで devmode_set を呼ぶ。オンにすると、フォルダの一覧が出る", async () => {
    const s = setup();
    await flush();
    sw(s.root).click();
    await flush();
    const call = s.fake.calls.find((c) => c.name === "devModeSet");
    expect(call?.args).toEqual([true]);
    expect(sw(s.root).checked).toBe(true);
    expect(folderPaths(s.root)).toEqual(["/dev/a"]);
    // 切るとまた隠れる
    sw(s.root).click();
    await flush();
    expect(
      s.fake.calls.filter((c) => c.name === "devModeSet").at(-1)?.args,
    ).toEqual([false]);
    expect(s.root.querySelector(".devmode-folders")).toBeNull();
  });

  it("もともとオンなら、一覧が出る", async () => {
    const s = setup({ enabled: true, folders: ["/dev/a", "/dev/b"] });
    await flush();
    expect(sw(s.root).checked).toBe(true);
    expect(folderPaths(s.root)).toEqual(["/dev/a", "/dev/b"]);
  });

  it("フォルダの追加・削除", async () => {
    const s = setup({ enabled: true });
    await flush();
    button(s.root, t("settings.advanced.devMode.add"))?.click();
    await flush();
    expect(s.folderCalls).toEqual([{ name: "add", path: "/dev/picked" }]);
    expect(folderPaths(s.root)).toEqual(["/dev/a", "/dev/picked"]);
    button(s.root, t("settings.advanced.devMode.remove"))?.click();
    await flush();
    expect(s.folderCalls.at(-1)).toEqual({ name: "remove", path: "/dev/a" });
    expect(folderPaths(s.root)).toEqual(["/dev/picked"]);
  });

  it("フォルダ選択を取り消したら、何も追加しない", async () => {
    const s = setup({ enabled: true, pick: async () => null });
    await flush();
    button(s.root, t("settings.advanced.devMode.add"))?.click();
    await flush();
    expect(s.folderCalls).toEqual([]);
  });

  it("port にフォルダの追加・削除が無ければ、一覧は読むだけ（操作は出さない）", async () => {
    const s = setup({ enabled: true, withFolderOps: false });
    await flush();
    expect(folderPaths(s.root)).toEqual(["/dev/a"]);
    expect(button(s.root, t("settings.advanced.devMode.add"))).toBeUndefined();
    expect(
      button(s.root, t("settings.advanced.devMode.remove")),
    ).toBeUndefined();
  });

  it("切り替えに失敗したら、スイッチを戻して知らせる", async () => {
    const s = setup({
      over: {
        devModeSet: async () => {
          throw new Error("io");
        },
      },
    });
    await flush();
    sw(s.root).click();
    await flush();
    expect(sw(s.root).checked).toBe(false);
    expect(s.root.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("読み込みに失敗したら、知らせる", async () => {
    const s = setup({
      over: {
        devModeGet: async () => {
          throw new Error("io");
        },
      },
    });
    await flush();
    expect(s.root.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("オンにしても、権限の確認・同意の経路を呼ばない（FR-025）", async () => {
    const s = setup();
    await flush();
    sw(s.root).click();
    await flush();
    const names = new Set(s.fake.calls.map((c) => c.name));
    for (const forbidden of ["consent", "revoke", "permissions"]) {
      expect(names.has(forbidden)).toBe(false);
    }
  });

  it("権限の画面・同意の部品は、開発者モードを参照しない（取り方が変わらない）", () => {
    const files = [
      "../extensions/PermissionsPanel.tsx",
      "../extensions/PermissionRow.tsx",
      "../overlays/ConsentDialog.tsx",
      "../overlays/consent.ts",
    ];
    for (const file of files) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(source, file).not.toMatch(/devMode|devmode/);
    }
    void vi;
  });
});
