// 前回の値の保存の試験（T049。`ui.porterOptions`。data-model.md の SavedPorterOptions、FR-018）。
import { describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../i18n";
import { analyzeSchema, type OptionField } from "./options-form/schema";
import {
  createSavedOptions,
  MAX_PORTERS,
  MAX_SAVED_BYTES,
} from "./saved-options";

setLanguage("ja");

function fields(properties: Record<string, unknown>): OptionField[] {
  const r = analyzeSchema({ type: "object", properties });
  if (!r.ok) throw new Error("unsupported");
  return r.fields;
}

function setup(initial: unknown = {}) {
  const store: Record<string, unknown> = { "ui.porterOptions": initial };
  const writes: unknown[] = [];
  const notify = vi.fn();
  const saved = createSavedOptions({
    settings: {
      readUserLayer: async () => structuredClone(store),
      write: async (key, value) => {
        store[key] = structuredClone(value);
        writes.push(value);
      },
    },
    notify,
  });
  return { saved, store, writes, notify };
}

describe("読み込み", () => {
  const f = fields({
    n: { type: "integer", minimum: 1, default: 5 },
    s: { type: "string", enum: ["a", "b"], default: "a" },
  });

  it("保存が無ければ既定値（通知しない）", async () => {
    const { saved, notify } = setup();
    expect(await saved.load("x/y", f)).toEqual({ n: 5, s: "a" });
    expect(notify).not.toHaveBeenCalled();
  });

  it("前回の値を初期値にする", async () => {
    const { saved, notify } = setup({ "x/y": { n: 2, s: "b" } });
    expect(await saved.load("x/y", f)).toEqual({ n: 2, s: "b" });
    expect(notify).not.toHaveBeenCalled();
  });

  it("合わない項目だけ既定値に戻し、info で知らせる", async () => {
    const { saved, notify } = setup({ "x/y": { n: 0, s: "b" } });
    expect(await saved.load("x/y", f)).toEqual({ n: 5, s: "b" });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0]).toBe("info");
    expect(notify.mock.calls[0]?.[1]).toContain("既定値");
  });

  it("別の porter の値は読まない。壊れた設定の全体でも落ちない", async () => {
    const { saved } = setup({ "other/z": { n: 1 } });
    expect(await saved.load("x/y", f)).toEqual({ n: 5, s: "a" });
    const broken = setup("not an object");
    expect(await broken.saved.load("x/y", f)).toEqual({ n: 5, s: "a" });
    const arr = setup({ "x/y": [1, 2] });
    expect(await arr.saved.load("x/y", f)).toEqual({ n: 5, s: "a" });
  });

  it("読み込みの失敗は投げず、既定値", async () => {
    const saved = createSavedOptions({
      settings: {
        readUserLayer: async () => {
          throw new Error("io");
        },
        write: async () => {},
      },
      notify: vi.fn(),
    });
    expect(await saved.load("x/y", f)).toEqual({ n: 5, s: "a" });
  });
});

describe("保存", () => {
  it("user 層の ui.porterOptions へ、porter のキーで書く。ほかの porter は残す", async () => {
    const { saved, store } = setup({ "a/b": { k: 1 } });
    await saved.save("x/y", { n: 2 });
    expect(store["ui.porterOptions"]).toEqual({
      "a/b": { k: 1 },
      "x/y": { n: 2 },
    });
  });

  it("同じ porter を保存し直すと、最近の側（後ろ）へ移る", async () => {
    const { saved, store } = setup({ "a/b": { k: 1 }, "c/d": { k: 2 } });
    await saved.save("a/b", { k: 3 });
    expect(Object.keys(store["ui.porterOptions"] as object)).toEqual([
      "c/d",
      "a/b",
    ]);
  });

  it("porter は 500 件まで。古いものから捨てる", async () => {
    const initial = Object.fromEntries(
      Array.from({ length: MAX_PORTERS }, (_, i) => [`e/p${i}`, { i }]),
    );
    const { saved, store } = setup(initial);
    await saved.save("new/one", { z: 1 });
    const keys = Object.keys(store["ui.porterOptions"] as object);
    expect(keys).toHaveLength(MAX_PORTERS);
    expect(keys[0]).toBe("e/p1");
    expect(keys.at(-1)).toBe("new/one");
  });

  it("全体が 1 MiB を超えるときは、古いものから捨てる。1 件で超えるなら保存しない", async () => {
    const chunk = "a".repeat(300_000);
    const { saved, store, writes } = setup({
      "o/1": { s: chunk },
      "o/2": { s: chunk },
      "o/3": { s: chunk },
    });
    await saved.save("o/4", { s: chunk });
    const after = store["ui.porterOptions"] as Record<string, unknown>;
    expect(JSON.stringify(after).length).toBeLessThanOrEqual(MAX_SAVED_BYTES);
    expect(Object.keys(after).at(-1)).toBe("o/4");
    expect(after["o/1"]).toBeUndefined();

    const before = writes.length;
    await saved.save("o/5", { s: "a".repeat(MAX_SAVED_BYTES) });
    expect(writes.length).toBe(before);
  });

  it("書き込みの失敗は投げない（実行を止めない）", async () => {
    const saved = createSavedOptions({
      settings: {
        readUserLayer: async () => ({}),
        write: async () => {
          throw new Error("io");
        },
      },
      notify: vi.fn(),
    });
    await expect(saved.save("x/y", { n: 1 })).resolves.toBeUndefined();
  });

  it("続けて保存しても、互いを失わない（順番に書く）", async () => {
    const { saved, store } = setup();
    await Promise.all([
      saved.save("a/1", { k: 1 }),
      saved.save("a/2", { k: 2 }),
    ]);
    expect(Object.keys(store["ui.porterOptions"] as object)).toEqual([
      "a/1",
      "a/2",
    ]);
  });
});
