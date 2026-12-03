// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, describe, expect, it } from "vitest";
import { t } from "../../i18n";
import type { ExtensionEntryDto } from "../../ipc";
import {
  createFakePort,
  type ExtensionsPort,
  type OutputLine,
} from "../extensions/port";
import { createExtensionStore } from "../extensions/store";
import { createLogLevelStore } from "../log-level";
import { OutputToolbar, OutputView } from "./OutputView";
import { APP_LOG_ID, createOutputStore, outputSubscriber } from "./output";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

function entry(id: string, name: string): ExtensionEntryDto {
  return {
    id,
    display_name: name,
    version: "1.0.0",
    origin: "installed",
    status: "enabled",
    installed_versions: ["1.0.0"],
    problems: [],
    porters: [],
    declared_permissions: [],
  } as ExtensionEntryDto;
}

async function setup(over: Partial<ExtensionsPort> = {}) {
  const fake = createFakePort({
    list: async () => [entry("a.ext", "Alpha"), entry("b.ext", "Beta")],
    ...over,
  });
  const extensions = createExtensionStore({ port: fake.port });
  await extensions.refresh();
  const logLevel = createLogLevelStore({ initial: "debug" });
  const store = createOutputStore({
    port: fake.port,
    subscribeOutput: outputSubscriber(fake.port),
    coalesceMs: 5,
    ids: () => extensions.rows().map((row) => row.id),
    level: logLevel.level,
  });
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(
    () => (
      <>
        <OutputToolbar store={store} extensions={extensions} />
        <OutputView store={store} extensions={extensions} />
      </>
    ),
    root,
  );
  await flush();
  return {
    fake,
    store,
    logLevel,
    root,
    emit: (p: { ext_id: string }) => fake.emit("output", p),
  };
}

const lines = (root: HTMLElement) =>
  [...root.querySelectorAll(".output-line")].map(
    (l) => l.querySelector(".output-text")?.textContent,
  );
const origins = (root: HTMLElement) =>
  [...root.querySelectorAll(".output-line")].map(
    (l) => l.querySelector(".output-origin")?.textContent,
  );
const button = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll("button")].find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
  ) as HTMLButtonElement | undefined;
const scopeSelect = (root: HTMLElement) =>
  root.querySelector(".output-scope") as HTMLSelectElement;
const search = (root: HTMLElement) =>
  root.querySelector(".output-search") as HTMLInputElement;
const choose = async (el: HTMLSelectElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event("change", { bubbles: true }));
  await flush();
};
const type = async (el: HTMLInputElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await flush();
};

const logs: Record<string, OutputLine[]> = {
  "a.ext": [
    { at_ms: 10, level: "info", text: "a-log", source: "extension" },
    { at_ms: 30, level: "info", text: "a-stderr", source: "python" },
    { at_ms: 40, level: "debug", text: "activated in 12 ms", source: "app" },
  ],
  "b.ext": [{ at_ms: 20, level: "warn", text: "b-warn", source: "extension" }],
  [APP_LOG_ID]: [
    { at_ms: 5, level: "info", text: "[unnotator_lib] boot", source: "app" },
  ],
};

describe("OutputView（仕様: 発生元・レベル・時刻で、1 つにまとまる）", () => {
  const open = () =>
    setup({
      outputTail: async (id: string) => logs[id] ?? [],
    });

  it("操作は、発生元の範囲・レベルの下限・検索・消去（アイコンだけ）だけ", async () => {
    const s = await open();
    expect(scopeSelect(s.root)).not.toBeNull();
    expect(search(s.root)).not.toBeNull();
    expect(button(s.root, "Load all")).toBeUndefined();
    expect(button(s.root, "Clear")?.textContent).toBe("");
    // 以前の「種別」「出どころ」の選択は無い
    expect(s.root.querySelector(".output-kind")).toBeNull();
    expect(s.root.querySelector(".output-source")).toBeNull();
    expect(s.root.querySelectorAll("select")).toHaveLength(1);
  });

  it("初めは「すべて」で、何も選ばなくても、全部の行が時刻順に出る", async () => {
    const s = await open();
    expect(scopeSelect(s.root).value).toBe("all");
    expect(lines(s.root)).toEqual([
      "[unnotator_lib] boot",
      "a-log",
      "b-warn",
      "a-stderr",
      "activated in 12 ms",
    ]);
  });

  it("発生元の選択肢: すべて / アプリ本体 / すべての拡張機能 / 各拡張機能（表示名）", async () => {
    const s = await open();
    expect(
      [...scopeSelect(s.root).options].map((o) => [o.value, o.textContent]),
    ).toEqual([
      ["all", "All"],
      ["app", "App"],
      ["extensions", "All extensions"],
      ["a.ext", "Alpha"],
      ["b.ext", "Beta"],
    ]);
  });

  it("行の発生元の表示: 拡張機能の名前 / 「名前 · Python」/ 「アプリ本体」/ 「アプリ本体 › 名前」", async () => {
    const s = await open();
    expect(origins(s.root)).toEqual([
      "App",
      "Alpha",
      "Beta",
      "Alpha · Python",
      "App › Alpha",
    ]);
  });

  it("個別の拡張機能を選ぶと、その拡張機能のログ・Python・計測が出る", async () => {
    const s = await open();
    await choose(scopeSelect(s.root), "a.ext");
    expect(lines(s.root)).toEqual(["a-log", "a-stderr", "activated in 12 ms"]);
  });

  it("アプリ本体を選ぶと、発生元が app の行だけ", async () => {
    const s = await open();
    await choose(scopeSelect(s.root), "app");
    expect(lines(s.root)).toEqual([
      "[unnotator_lib] boot",
      "activated in 12 ms",
    ]);
  });

  it("設定のログレベルを変えると、すぐ絞られる（パネルには選択を置かない）", async () => {
    const s = await open();
    expect(s.root.querySelector(".output-level-filter")).toBeNull();
    s.logLevel.set("warn");
    await flush();
    expect(lines(s.root)).toEqual(["b-warn"]);
  });

  it("検索で、本文に含まれる行だけに絞れる", async () => {
    const s = await open();
    await type(search(s.root), "stderr");
    expect(lines(s.root)).toEqual(["a-stderr"]);
  });

  it("絞り込みの結果が空のときは、何も出さない（空白）", async () => {
    const s = await open();
    await type(search(s.root), "zzz");
    expect(s.root.querySelector(".output-lines")).toBeNull();
    expect(s.root.querySelector(".panel-empty")).toBeNull();
  });

  it("<b>x</b>・<img onerror> は文字のまま出る（要素にならない）", async () => {
    const s = await setup({
      outputTail: async (id: string) =>
        id === "a.ext"
          ? [
              {
                at_ms: 1,
                level: "info",
                text: "<b>x</b><img src=x onerror=alert(1)>",
                source: "extension",
              },
            ]
          : [],
    });
    expect(s.root.querySelector(".output-text b")).toBeNull();
    expect(s.root.querySelector(".output-text img")).toBeNull();
    expect(lines(s.root)).toEqual(["<b>x</b><img src=x onerror=alert(1)>"]);
  });

  it("出力のイベントで、新しい行が増える", async () => {
    let buffer: OutputLine[] = [
      { at_ms: 1, level: "info", text: "first", source: "extension" },
    ];
    const s = await setup({
      outputTail: async (id: string) => (id === "a.ext" ? buffer : []),
    });
    buffer = [
      ...buffer,
      { at_ms: 2, level: "info", text: "second", source: "extension" },
    ];
    s.emit({ ext_id: "a.ext" });
    await new Promise((r) => setTimeout(r, 30));
    await flush();
    expect(lines(s.root)).toEqual(["first", "second"]);
  });

  it("[消去] で表示が空になり、あとから出た行だけが出る", async () => {
    let buffer: OutputLine[] = [
      { at_ms: 1, level: "info", text: "old", source: "extension" },
    ];
    const s = await setup({
      outputTail: async (id: string) => (id === "a.ext" ? buffer : []),
    });
    button(s.root, "Clear")?.click();
    await flush();
    expect(lines(s.root)).toEqual([]);
    buffer = [
      ...buffer,
      { at_ms: 2, level: "info", text: "new", source: "extension" },
    ];
    s.emit({ ext_id: "a.ext" });
    await new Promise((r) => setTimeout(r, 30));
    await flush();
    expect(lines(s.root)).toEqual(["new"]);
  });

  it("store.select で外から選べる（問題の [出力を開く]）", async () => {
    const s = await open();
    await s.store.select("b.ext");
    await flush();
    expect(scopeSelect(s.root).value).toBe("b.ext");
    expect(lines(s.root)).toEqual(["b-warn"]);
  });
});
