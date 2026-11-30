import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePort, type OutputLine } from "../extensions/port";
import {
  createOutputStore,
  FULL_LOG_BYTES,
  MAX_LINES,
  OUTPUT_COALESCE_MS,
  type OutputPort,
  type OutputSubscribe,
  outputSubscriber,
} from "./output";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function line(at: number, text: string, level = "info"): OutputLine {
  return { at_ms: at, level, text };
}

function setup(over: Parameters<typeof createFakePort>[0] = {}) {
  const fake = createFakePort(over);
  const handlers = new Set<(e: unknown) => void>();
  const subscribe: OutputSubscribe = (handler) => {
    handlers.add(handler);
    return () => void handlers.delete(handler);
  };
  const port: OutputPort = fake.port;
  const store = createOutputStore({ port, subscribeOutput: subscribe });
  const emitOutput = (payload: unknown) => {
    for (const h of [...handlers]) h(payload);
  };
  const names = () => fake.calls.map((c) => c.name);
  return { fake, store, emitOutput, names };
}

describe("OutputStore: 拡張機能のログ", () => {
  it("選ぶまでは何も読まない", () => {
    const s = setup();
    expect(s.store.extId()).toBeNull();
    expect(s.store.lines()).toEqual([]);
    expect(s.names()).not.toContain("outputTail");
  });

  it("選ぶと、末尾 1000 行を読み、行にする（HTML はそのまま文字）", async () => {
    const s = setup({
      outputTail: async () => [
        line(1, "<b>x</b>"),
        line(2, '<img src=x onerror="alert(1)">', "error"),
      ],
    });
    await s.store.select("a.ext");
    expect(s.fake.calls.find((c) => c.name === "outputTail")?.args).toEqual([
      "a.ext",
      MAX_LINES,
    ]);
    expect(s.store.lines().map((l) => [l.level, l.text])).toEqual([
      ["info", "<b>x</b>"],
      ["error", '<img src=x onerror="alert(1)">'],
    ]);
  });

  it("制御文字・双方向制御文字は除く", async () => {
    const s = setup({
      outputTail: async () => [line(1, "a‮b\u0007c")],
    });
    await s.store.select("a.ext");
    expect(s.store.lines()[0]?.text).toBe("abc");
  });

  it("[消去] は表示だけ。バッファは消さず、そのあとの行だけを出す", async () => {
    let buffer = [line(1, "one"), line(2, "two")];
    const s = setup({ outputTail: async () => buffer });
    await s.store.select("a.ext");
    s.store.clear();
    expect(s.store.lines()).toEqual([]);
    buffer = [...buffer, line(3, "three")];
    await s.store.refresh();
    expect(s.store.lines().map((l) => l.text)).toEqual(["three"]);
    expect(s.names()).not.toContain("pythonSetPolicy");
  });

  it("同じ時刻の行が続いても、消去の前の分は戻らない", async () => {
    let buffer = [line(5, "a"), line(5, "b")];
    const s = setup({ outputTail: async () => buffer });
    await s.store.select("a.ext");
    s.store.clear();
    buffer = [...buffer, line(5, "c")];
    await s.store.refresh();
    expect(s.store.lines().map((l) => l.text)).toEqual(["c"]);
  });

  it("[全文を読み込む] は、行数の上限なしで読む", async () => {
    const s = setup({ outputTail: async () => [line(1, "x")] });
    await s.store.select("a.ext");
    await s.store.loadAll();
    const calls = s.fake.calls.filter((c) => c.name === "outputTail");
    expect(calls.at(-1)?.args).toEqual(["a.ext", null]);
    expect(s.store.full()).toBe(true);
  });

  it("出力のイベントは 100 ms にまとめて、選んだ拡張機能のときだけ読み直す", async () => {
    const s = setup({ outputTail: async () => [] });
    await s.store.select("a.ext");
    const before = s.names().filter((n) => n === "outputTail").length;
    s.emitOutput({ ext_id: "other.ext" });
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS * 2);
    expect(s.names().filter((n) => n === "outputTail").length).toBe(before);
    s.emitOutput({ ext_id: "a.ext" });
    s.emitOutput({ ext_id: "a.ext" });
    s.emitOutput({ ext_id: "a.ext" });
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS - 1);
    expect(s.names().filter((n) => n === "outputTail").length).toBe(before);
    await vi.advanceTimersByTimeAsync(2);
    expect(s.names().filter((n) => n === "outputTail").length).toBe(before + 1);
  });

  it("読み込みに失敗したら、エラーを持ち、行は前のまま", async () => {
    let fail = false;
    const s = setup({
      outputTail: async () => {
        if (fail) throw new Error("boom");
        return [line(1, "keep")];
      },
    });
    await s.store.select("a.ext");
    fail = true;
    await s.store.refresh();
    expect(s.store.error()).toBe("boom");
    expect(s.store.lines().map((l) => l.text)).toEqual(["keep"]);
  });

  it("dispose のあとは読み直さない", async () => {
    const s = setup({ outputTail: async () => [] });
    await s.store.select("a.ext");
    s.store.dispose();
    const before = s.names().length;
    s.emitOutput({ ext_id: "a.ext" });
    await vi.advanceTimersByTimeAsync(500);
    expect(s.names().length).toBe(before);
  });
});

describe("OutputStore: Python の標準エラー", () => {
  it("種別を切り替えると、pythonLogTail を読み、行に分ける（末尾 1000 行）", async () => {
    const text = Array.from({ length: 1200 }, (_, i) => `l${i}`).join("\n");
    const s = setup({ pythonLogTail: async () => `${text}\n` });
    await s.store.select("a.ext");
    await s.store.setKind("python");
    const call = s.fake.calls.find((c) => c.name === "pythonLogTail");
    expect(call?.args).toEqual(["a.ext", null]);
    const lines = s.store.lines();
    expect(lines).toHaveLength(MAX_LINES);
    expect(lines[0]?.text).toBe("l200");
    expect(lines.at(-1)?.text).toBe("l1199");
  });

  it("<b> も文字のまま", async () => {
    const s = setup({ pythonLogTail: async () => "<b>x</b>\n" });
    await s.store.select("a.ext");
    await s.store.setKind("python");
    expect(s.store.lines().map((l) => l.text)).toEqual(["<b>x</b>"]);
  });

  it("[全文を読み込む] は、max_bytes を上げて読む", async () => {
    const s = setup({ pythonLogTail: async () => "x\n" });
    await s.store.select("a.ext");
    await s.store.setKind("python");
    await s.store.loadAll();
    const calls = s.fake.calls.filter((c) => c.name === "pythonLogTail");
    expect(calls.at(-1)?.args).toEqual(["a.ext", FULL_LOG_BYTES]);
    expect(FULL_LOG_BYTES).toBeGreaterThan(64 * 1024);
  });

  it("PythonStateEvent で（選んだ拡張機能のとき）読み直す。出力のイベントでは読まない", async () => {
    const s = setup({ pythonLogTail: async () => "x\n" });
    await s.store.select("a.ext");
    await s.store.setKind("python");
    const count = () => s.names().filter((n) => n === "pythonLogTail").length;
    const before = count();
    s.emitOutput({ ext_id: "a.ext" });
    await vi.advanceTimersByTimeAsync(300);
    expect(count()).toBe(before);
    s.fake.emit("pythonState", { ext_id: "other.ext" } as never);
    await vi.advanceTimersByTimeAsync(300);
    expect(count()).toBe(before);
    s.fake.emit("pythonState", { ext_id: "a.ext" } as never);
    s.fake.emit("pythonState", { ext_id: "a.ext" } as never);
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS + 1);
    expect(count()).toBe(before + 1);
  });

  it("[消去] のあと、増えた分だけを出す", async () => {
    let log = "one\ntwo\n";
    const s = setup({ pythonLogTail: async () => log });
    await s.store.select("a.ext");
    await s.store.setKind("python");
    s.store.clear();
    expect(s.store.lines()).toEqual([]);
    log = "one\ntwo\nthree\n";
    await s.store.refresh();
    expect(s.store.lines().map((l) => l.text)).toEqual(["three"]);
  });

  it("種別を変えると、消去の記憶は捨てる", async () => {
    const s = setup({
      outputTail: async () => [line(1, "ext")],
      pythonLogTail: async () => "py\n",
    });
    await s.store.select("a.ext");
    s.store.clear();
    await s.store.setKind("python");
    expect(s.store.lines().map((l) => l.text)).toEqual(["py"]);
    await s.store.setKind("extension");
    expect(s.store.lines().map((l) => l.text)).toEqual(["ext"]);
  });
});

describe("outputSubscriber", () => {
  it("port.onOutput のイベントで、自動的に読み直す", async () => {
    let n = 0;
    const fake = createFakePort({
      outputTail: async () => [line(1, `t${++n}`)],
    });
    const subscribe = outputSubscriber(fake.port);
    expect(subscribe).toBeDefined();
    const store = createOutputStore({
      port: fake.port,
      subscribeOutput: subscribe,
    });
    await store.select("a.ext");
    expect(store.lines().map((l) => l.text)).toEqual(["t1"]);
    fake.emit("output", { ext_id: "b.other" });
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS);
    expect(store.lines().map((l) => l.text)).toEqual(["t1"]);
    fake.emit("output", { ext_id: "a.ext" });
    await vi.advanceTimersByTimeAsync(OUTPUT_COALESCE_MS);
    expect(store.lines().map((l) => l.text)).toEqual(["t2"]);
    store.dispose();
  });

  it("購読口が無い port では undefined", () => {
    expect(outputSubscriber({})).toBeUndefined();
  });
});
