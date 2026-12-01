import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePort, type OutputLine } from "../extensions/port";
import type { LogLevel } from "../log-level";
import {
  APP_LOG_ID,
  createOutputStore,
  inScope,
  MAX_LINES,
  OUTPUT_COALESCE_MS,
  type OutputSubscribe,
  outputSubscriber,
  SCOPE_ALL,
  SCOPE_APP,
  SCOPE_EXTENSIONS,
} from "./output";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const ext = (at: number, text: string, level = "info"): OutputLine => ({
  at_ms: at,
  level,
  text,
  source: "extension",
});
const py = (at: number, text: string, level = "info"): OutputLine => ({
  at_ms: at,
  level,
  text,
  source: "python",
});
const app = (at: number, text: string, level = "info"): OutputLine => ({
  at_ms: at,
  level,
  text,
  source: "app",
});

type Logs = Record<string, OutputLine[]>;

function setup(
  logs: Logs,
  extra: {
    level?: () => LogLevel;
    ids?: () => string[];
  } = {},
) {
  const fake = createFakePort({
    outputTail: async (id: string, max: number | null) => {
      const all = logs[id] ?? [];
      return max === null ? all : all.slice(-max);
    },
  });
  const handlers = new Set<(e: unknown) => void>();
  const subscribe: OutputSubscribe = (handler) => {
    handlers.add(handler);
    return () => void handlers.delete(handler);
  };
  const store = createOutputStore({
    port: fake.port,
    subscribeOutput: subscribe,
    ids:
      extra.ids ?? (() => Object.keys(logs).filter((id) => id !== APP_LOG_ID)),
    ...(extra.level ? { level: extra.level } : {}),
  });
  const emit = (payload: unknown) => {
    for (const h of [...handlers]) h(payload);
  };
  const texts = () => store.lines().map((l) => l.text);
  const reads = () => fake.calls.filter((c) => c.name === "outputTail");
  return { fake, store, emit, texts, reads };
}

// 仕様（contracts/ui-behavior.md の 5）:
// すべての行は、同じ形（発生元・レベル・時刻・本文）で、時刻順に 1 つにまとまる。
// 絞り込みは、発生元の範囲・レベルの下限・文字列の検索の 3 つだけ。
const sample = (): Logs => ({
  "a.ext": [
    ext(10, "a-log"),
    py(30, "a-python-stderr"),
    app(40, "activated in 12 ms", "debug"),
  ],
  "b.ext": [ext(20, "b-log"), ext(50, "b-warn", "warn")],
  [APP_LOG_ID]: [
    app(5, "[unnotator_lib] boot"),
    app(60, "[unnotator_lib] ready"),
  ],
});

describe("OutputStore: 発生元の範囲", () => {
  it("すべて: 全拡張機能・Python・アプリ本体の行が、時刻順に 1 つにまとまる", async () => {
    const s = setup(sample());
    await s.store.refresh();
    expect(s.texts()).toEqual([
      "[unnotator_lib] boot",
      "a-log",
      "b-log",
      "a-python-stderr",
      "activated in 12 ms",
      "b-warn",
      "[unnotator_lib] ready",
    ]);
  });

  it("すべての行が、発生元（app / extension / python）と、行の拡張機能の ID を持つ", async () => {
    const s = setup(sample());
    await s.store.refresh();
    const byText = Object.fromEntries(
      s.store.lines().map((l) => [l.text, [l.origin, l.extId]]),
    );
    expect(byText["a-log"]).toEqual(["extension", "a.ext"]);
    expect(byText["a-python-stderr"]).toEqual(["python", "a.ext"]);
    // 拡張機能についての計測は、アプリ本体が出し、その拡張機能の ID を持つ
    expect(byText["activated in 12 ms"]).toEqual(["app", "a.ext"]);
    // アプリ自身のログは、`@app`
    expect(byText["[unnotator_lib] boot"]).toEqual(["app", APP_LOG_ID]);
  });

  it("アプリ本体: アプリ自身のログと、拡張機能についての計測（発生元が app のものすべて）", async () => {
    const s = setup(sample());
    await s.store.setScope(SCOPE_APP);
    expect(s.texts()).toEqual([
      "[unnotator_lib] boot",
      "activated in 12 ms",
      "[unnotator_lib] ready",
    ]);
  });

  it("すべての拡張機能: 拡張機能と Python の行だけ（アプリ本体は含まない）", async () => {
    const s = setup(sample());
    await s.store.setScope(SCOPE_EXTENSIONS);
    expect(s.texts()).toEqual(["a-log", "b-log", "a-python-stderr", "b-warn"]);
  });

  it("個別の拡張機能: その拡張機能のログ・Python のログ・その拡張機能についてのアプリ本体の計測", async () => {
    const s = setup(sample());
    await s.store.setScope("a.ext");
    expect(s.texts()).toEqual([
      "a-log",
      "a-python-stderr",
      "activated in 12 ms",
    ]);
    await s.store.setScope("b.ext");
    expect(s.texts()).toEqual(["b-log", "b-warn"]);
  });

  it("inScope は、範囲ごとの規則を 1 か所で決める", () => {
    const line = (origin: "app" | "extension" | "python", extId: string) => ({
      origin,
      extId,
    });
    expect(inScope(SCOPE_ALL, line("app", APP_LOG_ID))).toBe(true);
    expect(inScope(SCOPE_APP, line("app", "a.ext"))).toBe(true);
    expect(inScope(SCOPE_APP, line("extension", "a.ext"))).toBe(false);
    expect(inScope(SCOPE_EXTENSIONS, line("python", "a.ext"))).toBe(true);
    expect(inScope(SCOPE_EXTENSIONS, line("app", "a.ext"))).toBe(false);
    expect(inScope("a.ext", line("app", "a.ext"))).toBe(true);
    expect(inScope("a.ext", line("app", "b.ext"))).toBe(false);
    expect(inScope("a.ext", line("app", APP_LOG_ID))).toBe(false);
  });
});

describe("OutputStore: レベルの下限", () => {
  it("下限より低い行は出さない。下限を変えると、読み直さずに、すぐ反映される", async () => {
    let level: LogLevel = "info";
    const s = setup(sample(), { level: () => level });
    await s.store.refresh();
    expect(s.texts()).not.toContain("activated in 12 ms");
    expect(s.texts()).toContain("b-warn");
    level = "warn";
    expect(s.texts()).toEqual(["b-warn"]);
    level = "debug";
    expect(s.texts()).toContain("activated in 12 ms");
  });
});

describe("OutputStore: 文字列の検索", () => {
  it("本文に含まれる行だけを出す。大文字小文字を区別せず、前後の空白は無視する。空なら絞らない", async () => {
    const s = setup(sample());
    await s.store.refresh();
    const reads = s.reads().length;
    s.store.setQuery("  B-WARN ");
    expect(s.texts()).toEqual(["b-warn"]);
    s.store.setQuery("python");
    expect(s.texts()).toEqual(["a-python-stderr"]);
    s.store.setQuery("");
    expect(s.texts()).toHaveLength(7);
    expect(s.reads().length).toBe(reads); // 読み直さない
  });

  it("範囲・レベル・検索は、重ねて効く", async () => {
    const s = setup(sample(), { level: () => "debug" });
    await s.store.setScope("a.ext");
    s.store.setQuery("12 ms");
    expect(s.texts()).toEqual(["activated in 12 ms"]);
    s.store.setQuery("b-");
    expect(s.texts()).toEqual([]);
  });
});

describe("OutputStore: 読み込み・更新・消去", () => {
  it("読み込みの失敗は error に入り、成功すると消える", async () => {
    let fail = true;
    const fake = createFakePort({
      outputTail: async () => {
        if (fail) throw new Error("boom");
        return [ext(1, "x")];
      },
    });
    const store = createOutputStore({ port: fake.port, ids: () => ["a.ext"] });
    await store.refresh();
    expect(store.error()).toBe("boom");
    fail = false;
    await store.refresh();
    expect(store.error()).toBeNull();
  });

  it("本文は浄化される（制御文字を除く）", async () => {
    const dirty = `a${String.fromCharCode(0)}b${String.fromCharCode(0x202e)}c`;
    const s = setup({ "a.ext": [ext(1, dirty)] });
    await s.store.refresh();
    const text = s.texts()[0] ?? "";
    expect(text).toContain("a");
    expect(text.includes(String.fromCharCode(0))).toBe(false);
    expect(text.includes(String.fromCharCode(0x202e))).toBe(false);
  });

  it("末尾 MAX_LINES 行だけを見せ、[全文を読み込む] で全部を読む", async () => {
    const many = Array.from({ length: MAX_LINES + 50 }, (_, i) =>
      ext(i + 1, `l${i}`),
    );
    const s = setup({ "a.ext": many });
    await s.store.refresh();
    expect(s.store.lines()).toHaveLength(MAX_LINES);
    expect(s.reads().at(-1)?.args[1]).toBe(MAX_LINES);
    await s.store.loadAll();
    expect(s.store.full()).toBe(true);
    expect(s.store.lines()).toHaveLength(MAX_LINES + 50);
    expect(s.reads().at(-1)?.args[1]).toBeNull();
  });

  it("範囲を変えると、全文の状態は戻る", async () => {
    const s = setup(sample());
    await s.store.loadAll();
    await s.store.setScope("a.ext");
    expect(s.store.full()).toBe(false);
  });

  it("[消去] は、見えている行だけを消す。あとから増えた行は出る（バッファは消さない）", async () => {
    const logs = sample();
    const s = setup(logs);
    await s.store.refresh();
    s.store.clear();
    expect(s.texts()).toEqual([]);
    logs["a.ext"] = [...(logs["a.ext"] ?? []), ext(100, "new")];
    await s.store.refresh();
    expect(s.texts()).toEqual(["new"]);
  });

  it("同じ時刻の行は、拡張機能ごとの件数で数えて消す", async () => {
    const logs: Logs = { "a.ext": [ext(5, "a1")], "b.ext": [ext(5, "b1")] };
    const s = setup(logs);
    await s.store.refresh();
    s.store.clear();
    logs["a.ext"] = [ext(5, "a1"), ext(5, "a2")];
    await s.store.refresh();
    expect(s.texts()).toEqual(["a2"]);
  });

  it("select は、その拡張機能に範囲を変える（問題の [出力を開く]）", async () => {
    const s = setup(sample());
    await s.store.select("b.ext");
    expect(s.store.scope()).toBe("b.ext");
    expect(s.texts()).toEqual(["b-log", "b-warn"]);
  });
});

describe("OutputStore: 出力のイベント", () => {
  it("すべて: どの拡張機能の通知でも、100 ms にまとめて 1 回読み直す", async () => {
    const s = setup(sample());
    await s.store.refresh();
    const before = s.reads().length;
    s.emit({ ext_id: "a.ext" });
    s.emit({ ext_id: "b.ext" });
    s.emit({ ext_id: APP_LOG_ID });
    expect(s.reads().length).toBe(before);
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS + 1);
    expect(s.reads().length).toBe(before + 3); // 3 つのバッファを 1 回ずつ
  });

  it("個別の拡張機能: その拡張機能と、アプリ本体（計測）の通知だけで読み直す", async () => {
    const s = setup(sample());
    await s.store.setScope("a.ext");
    const before = s.reads().length;
    s.emit({ ext_id: "b.ext" });
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS + 1);
    expect(s.reads().length).toBe(before);
    s.emit({ ext_id: "a.ext" });
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS + 1);
    expect(s.reads().length).toBe(before + 1);
  });

  it("dispose のあとは、通知で読まない", async () => {
    const s = setup(sample());
    await s.store.refresh();
    s.store.dispose();
    const before = s.reads().length;
    s.emit({ ext_id: "a.ext" });
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS + 1);
    expect(s.reads().length).toBe(before);
  });

  it("outputSubscriber は、port.onOutput があれば結ぶ。無ければ undefined", () => {
    expect(outputSubscriber({})).toBeUndefined();
    const off = vi.fn();
    const sub = outputSubscriber({ onOutput: () => off });
    expect(sub?.(() => {})).toBe(off);
  });
});
