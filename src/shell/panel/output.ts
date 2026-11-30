// ボトムパネル「出力」のストア（011 の research.md R8。contracts/ui-behavior.md の 5）。
// 拡張機能ごとに、種別（拡張機能のログ / Python の標準エラー）を選んで読む。ほかのログとは混ぜない。
// 末尾 1000 行。[全文を読み込む] は上限を上げて読み直す。[消去] は表示だけ（バッファ・ファイルは消さない）。
// 出力のイベントと `PythonStateEvent` は、100 ms にまとめて読み直す。
import { type Accessor, createSignal } from "solid-js";
import type { ExtensionsPort, Unlisten } from "../extensions/port";
import { sanitizeText } from "../sanitize-text";

/** 表示する行数の上限。 */
export const MAX_LINES = 1000;
/** 1 行の長さの上限（コードポイント）。Rust のバッファの上限（2000 文字）に合わせる。 */
const LINE_MAX = 2000;
/** [全文を読み込む] で、`python_log_tail` に渡す `max_bytes`（Rust 側の上限は 1 MiB）。 */
export const FULL_LOG_BYTES = 1024 * 1024;
/** 通知を 1 回の読み直しにまとめる待ち時間（ミリ秒）。 */
export const OUTPUT_COALESCE_MS = 100;
/** [消去] のあと、Python のログのどこまでを消したかを探す印の長さ。 */
const MARKER_CHARS = 2000;

export type OutputKind = "extension" | "python";

export type OutputLineView = {
  /** 表示の通し番号（キー用）。 */
  n: number;
  /** 拡張機能のログのときの重大度（浄化済み）。Python の標準エラーは null。 */
  level: string | null;
  /** 浄化済み。 */
  text: string;
};

/** 出力の読み取りに要る port の部分。 */
export type OutputPort = Pick<
  ExtensionsPort,
  "outputTail" | "pythonLogTail" | "onPythonState"
>;

/** 出力の更新の通知の購読口。ペイロードに `ext_id` があれば、その拡張機能のときだけ読み直す。 */
export type OutputSubscribe = (handler: (event: unknown) => void) => Unlisten;

export type OutputStore = {
  extId: Accessor<string | null>;
  kind: Accessor<OutputKind>;
  lines: Accessor<OutputLineView[]>;
  /** 全文を読み込んだ状態か。 */
  full: Accessor<boolean>;
  /** 読み込みの失敗（無ければ null）。 */
  error: Accessor<string | null>;
  select(extId: string): Promise<void>;
  setKind(kind: OutputKind): Promise<void>;
  loadAll(): Promise<void>;
  /** 表示だけ消す。 */
  clear(): void;
  refresh(): Promise<void>;
  dispose(): void;
};

type RawLine = { level: string | null; text: string };

/** イベントのペイロードの `ext_id`（無い・文字でないなら null）。 */
function eventExtId(event: unknown): string | null {
  if (typeof event === "object" && event !== null && "ext_id" in event) {
    const id = (event as { ext_id: unknown }).ext_id;
    return typeof id === "string" ? id : null;
  }
  return null;
}

/**
 * 実際の購読口を取り出す。`port.onOutput` があれば、それ（`ExtensionOutputEvent`）。
 * 無ければ（まだ結ばれていない）undefined。
 */
export function outputSubscriber(port: object): OutputSubscribe | undefined {
  const fn = (port as { onOutput?: unknown }).onOutput;
  if (typeof fn !== "function") return undefined;
  return (handler) => fn.call(port, handler) as Unlisten;
}

export function createOutputStore(options: {
  port: OutputPort;
  subscribeOutput?: OutputSubscribe | undefined;
  coalesceMs?: number;
}): OutputStore {
  const { port } = options;
  const wait = options.coalesceMs ?? OUTPUT_COALESCE_MS;
  const [extId, setExtId] = createSignal<string | null>(null);
  const [kind, setKindSignal] = createSignal<OutputKind>("extension");
  const [lines, setLines] = createSignal<OutputLineView[]>([]);
  const [full, setFull] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  // 消去の記憶（種別・拡張機能・全文の切り替えで捨てる）。
  let clearedAt = -1;
  let clearedCount = 0;
  let clearedMarker: string | null = null;
  // 直近に読んだもの（[消去] の基準にする）。
  let lastExtLines: { at_ms: number }[] = [];
  let lastPythonText = "";

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;

  function forgetClear(): void {
    clearedAt = -1;
    clearedCount = 0;
    clearedMarker = null;
  }

  function show(raw: RawLine[]): void {
    const view = full() ? raw : raw.slice(-MAX_LINES);
    setLines(
      view.map((line, n) => ({ n, level: line.level, text: line.text })),
    );
  }

  async function readExtension(id: string, gen: number): Promise<void> {
    const tail = await port.outputTail(id, full() ? null : MAX_LINES);
    if (disposed || gen !== generation) return;
    lastExtLines = tail;
    if (clearedAt >= 0) {
      // 消去の時点で見えていた行（時刻が clearedAt 以前、同じ時刻は clearedCount 件まで）を除く。
      let seenAtMark = 0;
      const rest = tail.filter((line) => {
        if (line.at_ms < clearedAt) return false;
        if (line.at_ms === clearedAt) {
          seenAtMark += 1;
          return seenAtMark > clearedCount;
        }
        return true;
      });
      show(
        rest.map((line) => ({
          level: sanitizeText(line.level, 16),
          text: sanitizeText(line.text, LINE_MAX),
        })),
      );
      return;
    }
    show(
      tail.map((line) => ({
        level: sanitizeText(line.level, 16),
        text: sanitizeText(line.text, LINE_MAX),
      })),
    );
  }

  async function readPython(id: string, gen: number): Promise<void> {
    const text = await port.pythonLogTail(id, full() ? FULL_LOG_BYTES : null);
    if (disposed || gen !== generation) return;
    lastPythonText = text;
    let shown = text;
    if (clearedMarker !== null && clearedMarker !== "") {
      const at = text.lastIndexOf(clearedMarker);
      if (at >= 0) shown = text.slice(at + clearedMarker.length);
    }
    const rows = shown.split("\n");
    if (rows.at(-1) === "") rows.pop();
    show(
      rows.map((row) => ({ level: null, text: sanitizeText(row, LINE_MAX) })),
    );
  }

  async function refresh(): Promise<void> {
    const id = extId();
    if (id === null || disposed) return;
    const gen = generation;
    try {
      if (kind() === "python") await readPython(id, gen);
      else await readExtension(id, gen);
      if (!disposed && gen === generation) setError(null);
    } catch (e) {
      if (disposed || gen !== generation) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function reset(): void {
    generation += 1;
    forgetClear();
    lastExtLines = [];
    lastPythonText = "";
    setLines([]);
    setError(null);
  }

  function schedule(): void {
    if (disposed || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, wait);
  }

  const offs: Unlisten[] = [];
  const subscribeOutput = options.subscribeOutput;
  if (subscribeOutput) {
    offs.push(
      subscribeOutput((event) => {
        if (kind() !== "extension") return;
        const id = eventExtId(event);
        if (id !== null && id !== extId()) return;
        schedule();
      }),
    );
  }
  offs.push(
    port.onPythonState((event) => {
      if (kind() !== "python") return;
      if (event.ext_id !== extId()) return;
      schedule();
    }),
  );

  return {
    extId,
    kind,
    lines,
    full,
    error,
    async select(id) {
      reset();
      setFull(false);
      setExtId(id);
      await refresh();
    },
    async setKind(next) {
      if (next === kind()) return;
      reset();
      setFull(false);
      setKindSignal(next);
      await refresh();
    },
    async loadAll() {
      if (extId() === null) return;
      setFull(true);
      await refresh();
    },
    clear() {
      if (extId() === null) return;
      if (kind() === "python") {
        clearedMarker = lastPythonText.slice(-MARKER_CHARS);
      } else {
        const latest = lastExtLines.at(-1)?.at_ms ?? -1;
        clearedAt = latest;
        clearedCount = lastExtLines.filter((l) => l.at_ms === latest).length;
      }
      setLines([]);
    },
    refresh,
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      for (const off of offs) off();
    },
  };
}
