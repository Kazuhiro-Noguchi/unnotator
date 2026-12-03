// 拡張機能の一覧の性能の計測（011 T083。SC-009）。純粋な部分（集計・偽の行）と、DOM に一覧を描いて測る部分。
// 開発用（`VITE_UNNO_DEV_TOOLS=1`）。パレットの「拡張機能の一覧を計測する」から呼ぶ（src/shell/dev/demo-commands.ts）。
// 製品のビルドには入らない（App.tsx の開発用の分岐からだけ、動的に読む）。
import { createComponent, createSignal } from "solid-js";
import { render } from "solid-js/web";
import type { ExtensionEntryDto } from "../../ipc";
import { ExtensionList } from "./ExtensionList";
import { type ExtensionRow, toRow } from "./store";

/** 停止の上限（ミリ秒。憲章 VII・SC-009）。 */
export const STALL_LIMIT_MS = 50;

export interface Stats {
  count: number;
  median: number;
  max: number;
}

export function summarize(values: readonly number[]): Stats {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length === 0
      ? 0
      : sorted.length % 2 === 1
        ? (sorted[mid] ?? 0)
        : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  return { count: sorted.length, median, max: sorted.at(-1) ?? 0 };
}

export function formatStats(stats: Stats): string {
  return `中央値 ${stats.median.toFixed(1)}ms 最大 ${stats.max.toFixed(1)}ms`;
}

/** 偽の拡張機能の一覧の項目。8 件に 1 件は無効、16 件に 1 件は問題あり。 */
export function fakeEntries(count: number): ExtensionEntryDto[] {
  return Array.from({ length: count }, (_, i) => {
    const entry: ExtensionEntryDto = {
      id: `vendor${i % 20}.ext${i}`,
      version: `1.${i % 10}.0`,
      origin: "installed",
      status: i % 8 === 3 ? "disabled" : "enabled",
      installed_versions: [`1.${i % 10}.0`],
      problems: [],
      display_name: `Extension ${i}`,
      publisher: `Vendor ${i % 20}`,
      description: `説明 ${i}`,
      porters: [],
      declared_permissions:
        i % 5 === 0 ? [{ permission: "python.spawn", risk: "code" }] : [],
    } as ExtensionEntryDto;
    if (i % 16 === 7) {
      return {
        ...entry,
        problems: [{ kind: "Engine", message: "engine mismatch" }],
      } as ExtensionEntryDto;
    }
    return entry;
  });
}

export interface ListMeasurement {
  count: number;
  /** 一覧の初回の描画（ミリ秒）。 */
  render: number;
  /** 入力から絞り込みの反映まで（ミリ秒）。 */
  filter: Stats;
  /** 描画と絞り込みの最大の停止。 */
  maxStall: number;
  /** 絞り込みで残った行数の最小（絞り込みが効いたことの確認）。 */
  visibleAfterFilter: number;
}

const QUERIES = ["ext1", "vendor3", "Extension 99", "zzz", "ext", ""];

const nextTask = () => new Promise<void>((r) => setTimeout(r, 0));

/** 偽の `count` 件を一覧に描き、検索の入力ごとに絞り込みの反映までを測る。 */
export async function measureList(
  count: number,
  doc: Document = document,
): Promise<ListMeasurement> {
  const container = doc.createElement("div");
  doc.body.append(container);
  const rows: ExtensionRow[] = fakeEntries(count).map(toRow);
  const [signal] = createSignal(rows);
  const started = performance.now();
  const dispose = render(
    () =>
      createComponent(ExtensionList, {
        rows: signal,
        blocked: () => false,
        debounceMs: 0,
      }),
    container,
  );
  const renderMs = performance.now() - started;
  try {
    const input = container.querySelector<HTMLInputElement>(
      "input.extension-search",
    );
    if (!input) throw new Error("search input not found");
    const times: number[] = [];
    let visible = count;
    for (const query of QUERIES) {
      const t0 = performance.now();
      input.value = query;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await nextTask(); // デバウンス 0 のタイマー（絞り込みの反映）
      times.push(performance.now() - t0);
      visible = Math.min(
        visible,
        container.querySelectorAll(".extension-row").length,
      );
    }
    const filter = summarize(times);
    return {
      count,
      render: renderMs,
      filter,
      maxStall: Math.max(renderMs, filter.max),
      visibleAfterFilter: visible,
    };
  } finally {
    dispose();
    container.remove();
  }
}

/** 100 件・1000 件を測る。結果は文と、コンソール。 */
export async function measureAll(): Promise<string> {
  const parts: string[] = [];
  for (const count of [100, 1000]) {
    const r = await measureList(count);
    parts.push(
      `${count} 件: 描画 ${r.render.toFixed(1)}ms 絞り込み ${formatStats(r.filter)} 最大の停止 ${r.maxStall.toFixed(1)}ms（目標 ${STALL_LIMIT_MS}ms 未満）`,
    );
  }
  const text = parts.join(" / ");
  console.info(`[measure-extensions] ${text}`);
  return text;
}
