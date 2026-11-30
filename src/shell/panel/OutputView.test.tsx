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
import { OutputView } from "./OutputView";
import { createOutputStore, outputSubscriber } from "./output";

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
  const store = createOutputStore({
    port: fake.port,
    subscribeOutput: outputSubscriber(fake.port),
    coalesceMs: 5,
  });
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(
    () => <OutputView store={store} extensions={extensions} />,
    root,
  );
  await flush();
  return {
    fake,
    store,
    root,
    emit: (p: { ext_id: string }) => fake.emit("output", p),
  };
}

const lines = (root: HTMLElement) =>
  [...root.querySelectorAll(".output-line")].map(
    (l) => l.querySelector(".output-text")?.textContent,
  );
const button = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent === label) as
    | HTMLButtonElement
    | undefined;
const extSelect = (root: HTMLElement) =>
  root.querySelector(".output-ext") as HTMLSelectElement;
const kindSelect = (root: HTMLElement) =>
  root.querySelector(".output-kind") as HTMLSelectElement;
const choose = async (el: HTMLSelectElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event("change", { bubbles: true }));
  await flush();
};

describe("OutputView", () => {
  it("拡張機能の選択肢は、表示名で並び、選ぶまで行は出ない", async () => {
    const s = await setup();
    const options = [...extSelect(s.root).options].filter((o) => o.value);
    expect(options.map((o) => [o.value, o.textContent])).toEqual([
      ["a.ext", "Alpha"],
      ["b.ext", "Beta"],
    ]);
    expect(lines(s.root)).toEqual([]);
    expect(s.root.textContent).toContain(t("output.pick"));
  });

  it("選ぶと、その拡張機能のログだけが出る（ほかのログと混ぜない）", async () => {
    const logs: Record<string, OutputLine[]> = {
      "a.ext": [{ at_ms: 1, level: "info", text: "from a" }],
      "b.ext": [{ at_ms: 2, level: "warn", text: "from b" }],
    };
    const s = await setup({
      outputTail: async (id: string) => logs[id] ?? [],
    });
    await choose(extSelect(s.root), "a.ext");
    expect(lines(s.root)).toEqual(["from a"]);
    await choose(extSelect(s.root), "b.ext");
    expect(lines(s.root)).toEqual(["from b"]);
  });

  it("<b>x</b>・<img onerror> は文字のまま出る（要素にならない）", async () => {
    const s = await setup({
      outputTail: async () => [
        { at_ms: 1, level: "info", text: "<b>x</b>" },
        { at_ms: 2, level: "error", text: "<img src=x onerror=alert(1)>" },
      ],
    });
    await choose(extSelect(s.root), "a.ext");
    expect(lines(s.root)).toEqual(["<b>x</b>", "<img src=x onerror=alert(1)>"]);
    expect(s.root.querySelector(".output-lines b")).toBeNull();
    expect(s.root.querySelector(".output-lines img")).toBeNull();
  });

  it("種別を Python の標準エラーにすると、pythonLogTail の内容に替わる", async () => {
    const s = await setup({
      outputTail: async () => [{ at_ms: 1, level: "info", text: "ext log" }],
      pythonLogTail: async () => "py <b>err</b>\n",
    });
    await choose(extSelect(s.root), "a.ext");
    await choose(kindSelect(s.root), "python");
    expect(lines(s.root)).toEqual(["py <b>err</b>"]);
    expect(s.root.querySelector(".output-lines b")).toBeNull();
  });

  it("[消去] で表示が空になり、バッファは消えない", async () => {
    const s = await setup({
      outputTail: async () => [{ at_ms: 1, level: "info", text: "one" }],
    });
    await choose(extSelect(s.root), "a.ext");
    button(s.root, t("output.clear"))?.click();
    await flush();
    expect(lines(s.root)).toEqual([]);
    expect(s.fake.calls.some((c) => c.name === "revoke")).toBe(false);
  });

  it("[全文を読み込む] で上限を上げて読み直す", async () => {
    const s = await setup({ pythonLogTail: async () => "x\n" });
    await choose(extSelect(s.root), "a.ext");
    await choose(kindSelect(s.root), "python");
    button(s.root, t("output.loadAll"))?.click();
    await flush();
    const calls = s.fake.calls.filter((c) => c.name === "pythonLogTail");
    expect((calls.at(-1)?.args[1] as number) > 64 * 1024).toBe(true);
  });

  it("拡張機能を選ぶまで、[消去]・[全文を読み込む] は押せない", async () => {
    const s = await setup();
    expect(button(s.root, t("output.clear"))?.disabled).toBe(true);
    expect(button(s.root, t("output.loadAll"))?.disabled).toBe(true);
    await choose(extSelect(s.root), "a.ext");
    expect(button(s.root, t("output.clear"))?.disabled).toBe(false);
  });

  it("出力のイベントで、新しい行が増える", async () => {
    let buffer: OutputLine[] = [{ at_ms: 1, level: "info", text: "first" }];
    const s = await setup({ outputTail: async () => buffer });
    await choose(extSelect(s.root), "a.ext");
    buffer = [...buffer, { at_ms: 2, level: "info", text: "second" }];
    s.emit({ ext_id: "a.ext" });
    await new Promise((r) => setTimeout(r, 30));
    await flush();
    expect(lines(s.root)).toEqual(["first", "second"]);
  });

  it("store.select で外から選べる（問題の [出力を開く]）", async () => {
    const s = await setup({
      outputTail: async () => [{ at_ms: 1, level: "info", text: "hi" }],
    });
    await s.store.select("b.ext");
    await flush();
    expect(extSelect(s.root).value).toBe("b.ext");
    expect(lines(s.root)).toEqual(["hi"]);
  });
});
