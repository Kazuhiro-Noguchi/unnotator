// ボトムパネル「出力」のストア（011 の research.md R8。contracts/ui-behavior.md の 5）。
//
// すべての行は、同じ形（発生元・レベル・時刻・本文）を持ち、時刻順に 1 つにまとまる。
//   発生元: アプリ本体（`app`。アプリ自身のログと、拡張機能についての計測）/ 拡張機能（`extension`）/ Python ワーカー（`python`）。
// 絞り込みは 3 つだけ:
//   1. 発生元の範囲（`scope`）: すべて / アプリ本体 / すべての拡張機能 / 個別の拡張機能。
//      個別の拡張機能 X は、X 自身のログ・X の Python ワーカーのログ・X についてのアプリ本体の計測を、すべて含む。
//   2. レベルの下限（`level`。設定 `ui.logLevel`）。
//   3. 文字列の検索（`query`。本文に含まれるもの。大文字小文字を区別しない）。
// 末尾 1000 行。[全文を読み込む] は上限を上げて読み直す。[消去] は表示だけ（バッファは消さない）。
// 出力のイベントは、100 ms にまとめて読み直す。
import { type Accessor, createSignal } from "solid-js";
import type { ExtensionsPort, Unlisten } from "../extensions/port";
import { type LogLevel, shouldLog } from "../log-level";
import { sanitizeText } from "../sanitize-text";

/** 表示する行数の上限。 */
export const MAX_LINES = 1000;
/** 1 行の長さの上限（コードポイント）。Rust のバッファの上限（2000 文字）に合わせる。 */
const LINE_MAX = 2000;
/** 通知を 1 回の読み直しにまとめる待ち時間（ミリ秒）。 */
export const OUTPUT_COALESCE_MS = 100;

/** 発生元の範囲。`all` / `app` / `extensions` のどれか、または拡張機能の ID。 */
export type OutputScope = string;
export const SCOPE_ALL = "all";
export const SCOPE_APP = "app";
export const SCOPE_EXTENSIONS = "extensions";

/** アプリ本体のログを積む「拡張機能 ID」（拡張機能の ID は `@` で始まれないので、混ざらない）。 */
export const APP_LOG_ID = "@app";

export type OutputOrigin = "app" | "extension" | "python";

export type OutputLineView = {
  /** 表示の通し番号（キー用）。 */
  n: number;
  /** 発生元。 */
  origin: OutputOrigin;
  /**
   * 行の拡張機能 ID（浄化済み）。拡張機能・Python の行はその拡張機能、アプリ本体の行は、
   * 拡張機能についての計測ならその拡張機能、アプリ自身のログなら `@app`。
   */
  extId: string;
  /** 重大度（浄化済み）。 */
  level: string;
  /** 時刻（UNIX エポックからのミリ秒）。 */
  at_ms: number;
  /** 浄化済み。 */
  text: string;
};

/** 出力の読み取りに要る port の部分。 */
export type OutputPort = Pick<ExtensionsPort, "outputTail">;

/** 出力の更新の通知の購読口。ペイロードに `ext_id` があれば、その拡張機能のときだけ読み直す。 */
export type OutputSubscribe = (handler: (event: unknown) => void) => Unlisten;

export type OutputStore = {
  scope: Accessor<OutputScope>;
  /** 文字列の検索（空なら絞らない）。 */
  query: Accessor<string>;
  /** 絞り込みを通した、表示する行。 */
  lines: Accessor<OutputLineView[]>;
  /** 全文を読み込んだ状態か。 */
  full: Accessor<boolean>;
  /** 読み込みの失敗（無ければ null）。 */
  error: Accessor<string | null>;
  /** 発生元の範囲を選ぶ。 */
  setScope(scope: OutputScope): Promise<void>;
  /** 文字列の検索を変える（読み直さない）。 */
  setQuery(query: string): void;
  /** 拡張機能を選ぶ（問題の [出力を開く]）。 */
  select(extId: string): Promise<void>;
  loadAll(): Promise<void>;
  /** 表示だけ消す。 */
  clear(): void;
  refresh(): Promise<void>;
  dispose(): void;
};

type RawLine = {
  origin: OutputOrigin;
  extId: string;
  at_ms: number;
  level: string;
  text: string;
};

function originOf(source: string | undefined): OutputOrigin {
  if (source === "app" || source === "python") return source;
  return "extension";
}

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

/** 範囲が、その行を含むか。 */
export function inScope(
  scope: OutputScope,
  line: Pick<RawLine, "origin" | "extId">,
): boolean {
  if (scope === SCOPE_ALL) return true;
  if (scope === SCOPE_APP) return line.origin === "app";
  if (scope === SCOPE_EXTENSIONS) return line.origin !== "app";
  // 個別の拡張機能: その拡張機能の行（自身のログ・Python・アプリ本体の計測）
  return line.extId === scope;
}

export function createOutputStore(options: {
  port: OutputPort;
  subscribeOutput?: OutputSubscribe | undefined;
  coalesceMs?: number;
  /** 読む拡張機能の ID（アプリ本体のログ `@app` は、こちらで足す）。 */
  ids?: (() => string[]) | undefined;
  /** ログレベルの下限（設定 `ui.logLevel`）。無ければ全部出す。 */
  level?: (() => LogLevel) | undefined;
}): OutputStore {
  const { port } = options;
  const wait = options.coalesceMs ?? OUTPUT_COALESCE_MS;
  const [scope, setScopeSignal] = createSignal<OutputScope>(SCOPE_ALL);
  const [query, setQuerySignal] = createSignal("");
  const [raw, setRaw] = createSignal<RawLine[]>([]);
  const [full, setFull] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  // 消去の記憶: (拡張機能, 時刻) ごとの、消した時点で見えていた件数。
  let clearedAt = -1;
  let clearedCounts = new Map<string, number>();
  // 直近に読んだもの（[消去] の基準にする）。
  let lastLines: RawLine[] = [];

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;

  const countKey = (id: string, at: number) => `${id}\u0000${at}`;

  function forgetClear(): void {
    clearedAt = -1;
    clearedCounts = new Map();
  }

  /** 絞り込み（発生元の範囲・レベル・検索）を通した、表示する行。 */
  function lines(): OutputLineView[] {
    const threshold = options.level?.();
    const needle = query().trim().toLowerCase();
    const wanted = scope();
    const shown = raw().filter((line) => {
      if (!inScope(wanted, line)) return false;
      if (threshold !== undefined && !shouldLog(threshold, line.level))
        return false;
      if (needle !== "" && !line.text.toLowerCase().includes(needle))
        return false;
      return true;
    });
    return shown.map((line, n) => ({ n, ...line }));
  }

  /** 読む拡張機能の ID。個別の拡張機能を選んだときは、その拡張機能とアプリ本体（その拡張機能についての計測のため）。 */
  function idsToRead(): string[] {
    const selected = scope();
    if (selected === SCOPE_ALL) return [...(options.ids?.() ?? []), APP_LOG_ID];
    // アプリ本体: アプリ自身のログ（`@app`）と、拡張機能についての計測（各拡張機能のバッファの `app` の行）。
    if (selected === SCOPE_APP) return [...(options.ids?.() ?? []), APP_LOG_ID];
    if (selected === SCOPE_EXTENSIONS) return options.ids?.() ?? [];
    return [selected];
  }

  async function read(gen: number): Promise<void> {
    const ids = [...new Set(idsToRead())];
    const tails = await Promise.all(
      ids.map(async (id) => ({
        id,
        tail: await port.outputTail(id, full() ? null : MAX_LINES),
      })),
    );
    if (disposed || gen !== generation) return;
    const all: RawLine[] = tails.flatMap(({ id, tail }) =>
      tail.map((line) => ({
        origin: originOf(line.source),
        extId: sanitizeText(id, 128),
        at_ms: line.at_ms,
        level: sanitizeText(line.level, 16),
        text: sanitizeText(line.text, LINE_MAX),
      })),
    );
    // 時刻順（同じ時刻は、読んだ順のまま）。
    all.sort((a, b) => a.at_ms - b.at_ms);
    lastLines = all;
    let rows = all;
    if (clearedAt >= 0) {
      // 消去の時点で見えていた行（時刻が clearedAt 以前、同じ時刻は拡張機能ごとに記録した件数まで）を除く。
      const seen = new Map<string, number>();
      rows = all.filter((line) => {
        if (line.at_ms < clearedAt) return false;
        if (line.at_ms === clearedAt) {
          const key = countKey(line.extId, line.at_ms);
          const n = (seen.get(key) ?? 0) + 1;
          seen.set(key, n);
          return n > (clearedCounts.get(key) ?? 0);
        }
        return true;
      });
    }
    setRaw(full() ? rows : rows.slice(-MAX_LINES));
  }

  async function refresh(): Promise<void> {
    if (disposed) return;
    const gen = generation;
    try {
      await read(gen);
      if (!disposed && gen === generation) setError(null);
    } catch (e) {
      if (disposed || gen !== generation) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function reset(): void {
    generation += 1;
    forgetClear();
    lastLines = [];
    setRaw([]);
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
        const id = eventExtId(event);
        // 個別の拡張機能を選んでいるときは、その拡張機能とアプリ本体（計測）の通知だけ読み直す。
        const selected = scope();
        const individual =
          selected !== SCOPE_ALL &&
          selected !== SCOPE_APP &&
          selected !== SCOPE_EXTENSIONS;
        if (individual && id !== null && id !== selected && id !== APP_LOG_ID)
          return;
        schedule();
      }),
    );
  }

  return {
    scope,
    query,
    lines,
    full,
    error,
    async setScope(next) {
      if (next === scope()) return;
      reset();
      setFull(false);
      setScopeSignal(next);
      await refresh();
    },
    setQuery(next) {
      setQuerySignal(next);
    },
    async select(id) {
      await this.setScope(id);
    },
    async loadAll() {
      setFull(true);
      await refresh();
    },
    clear() {
      const latest = lastLines.at(-1)?.at_ms ?? -1;
      clearedAt = latest;
      clearedCounts = new Map();
      for (const line of lastLines) {
        if (line.at_ms !== latest) continue;
        const key = countKey(line.extId, line.at_ms);
        clearedCounts.set(key, (clearedCounts.get(key) ?? 0) + 1);
      }
      setRaw([]);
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
