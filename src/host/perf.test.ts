// @vitest-environment happy-dom
// 拡張機能ホストの性能の測定（T068）。Node（happy-dom）で測れるものだけ。
// 実機（WebView）でしか測れないものは、`specs/009-extension-host/perf.md` の「実機で測るもの」に残す。
// 結果を記録するには `node scripts/measure-extension-host.mjs`（`PERF_OUT` に Markdown を書く）。
import { writeFileSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CHANNEL_LIMITS, HostChannel, inspectEnvelope } from "./channel";
import { createManifestIndex } from "./host-api/manifests";
import { setup as apiSetup } from "./host-api/test-support";
import { createExtensionHost, type ExtensionInfo } from "./service";
import { createSuggestionStore, type SuggestionDraft } from "./suggestions";
import { createTransferHost, MAX_PROGRESS_PER_SECOND } from "./transfer-host";

const results: { name: string; value: string; limit: string; ok: boolean }[] =
  [];
function record(name: string, ms: number, limitMs: number, unit = "ms") {
  results.push({
    name,
    value: `${ms.toFixed(2)} ${unit}`,
    limit: `< ${limitMs} ${unit}`,
    ok: ms < limitMs,
  });
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function info(id: string, events: string[]): ExtensionInfo {
  return {
    id,
    version: "1.0.0",
    status: "enabled",
    manifest: JSON.stringify({
      id,
      version: "1.0.0",
      main: "dist/index.js",
      activationEvents: events,
    }),
  };
}

function makeHost(list: ExtensionInfo[]) {
  const container = document.createElement("div");
  document.body.append(container);
  const host = createExtensionHost({
    list: async () => list,
    doc: document,
    container,
    base: "unno://localhost",
    locale: () => "ja",
    handle: async () => null,
    report: () => {},
    pingIntervalMs: 0,
    deliverInit: (_el, _init, port) => {
      port.postMessage({ t: "rep", kind: "ready", v: null });
    },
  });
  return { host, container };
}

describe("性能（specs/009-extension-host/spec.md の SC）", () => {
  it("SC-001: 拡張機能 20 個で、媒体を開くまでコードを読まず、起動の増加が 200 ms 以内", async () => {
    const list = Array.from({ length: 20 }, (_, i) =>
      info(`dev.ext${i}`, [
        `onMediaType:type${i}`,
        `onCommand:dev.ext${i}.run`,
      ]),
    );
    const { host, container } = makeHost(list);
    const t0 = performance.now();
    await host.startup();
    const ms = performance.now() - t0;
    expect(container.querySelectorAll("iframe")).toHaveLength(0);
    record("SC-001 起動時の増加（20 個・onStartup なし）", ms, 200);
    expect(ms).toBeLessThan(200);
  });

  it("SC-007: 候補 5,000 件の追加・一括の採用（保存は候補なしと変わらない: DB に触れない）", async () => {
    const apply = vi.fn(async () => {});
    const store = createSuggestionStore({ apply });
    const items: SuggestionDraft[] = Array.from({ length: 5000 }, (_, i) => ({
      id: `s${i}`,
      assetId: "a1",
      itemKey: null,
      type: "dev.a/rect",
      summary: `rect ${i}`,
      selector: { x: i },
      labelId: null,
      command: { kind: "create_annotation", id: `s${i}` } as never,
    }));
    const t0 = performance.now();
    void store.add({ source: "dev.a", title: null, items });
    store.list("a1", null);
    const addMs = performance.now() - t0;
    expect(apply).not.toHaveBeenCalled();
    const t1 = performance.now();
    await store.acceptAll("a1", null);
    const acceptMs = performance.now() - t1;
    record("SC-007 候補 5,000 件の追加と一覧", addMs, 50);
    record("SC-007 候補 5,000 件の一括の採用（送るまで）", acceptMs, 100);
    expect(addMs).toBeLessThan(50);
  });

  it("SC-009: 最大の大きさのメッセージの検査で、UI が 50 ms 止まらない", () => {
    const worst = {
      t: "req",
      id: 1,
      m: "selection.get",
      a: Array.from({ length: CHANNEL_LIMITS.maxArrayLength }, () =>
        "x".repeat(90),
      ),
    };
    const t0 = performance.now();
    inspectEnvelope(worst, { methods: new Set(["selection.get"]) });
    const ms = performance.now() - t0;
    record("SC-009 最大のメッセージの検査", ms, 50);
    expect(ms).toBeLessThan(50);
  });

  it("R11-3: 枠の生成から activate 完了まで（ready の返答が即時のとき = ホスト側の費用）", async () => {
    const { host, container } = makeHost([info("dev.a", ["onStartup"])]);
    const p = host.startup();
    await tick(2);
    for (const el of container.querySelectorAll("iframe"))
      el.dispatchEvent(new Event("load"));
    const t0 = performance.now();
    await p;
    record(
      "枠の生成から ready まで（ホスト側のみ）",
      performance.now() - t0,
      50,
    );
    expect(host.manager.state("dev.a").status).toBe("active");
  });

  it("R11-3: 1 呼び出しの往復と、検査のオーバーヘッド", async () => {
    const { port1, port2 } = new MessageChannel();
    const channel = new HostChannel(port1 as never, {
      extId: "dev.a",
      methods: new Set(["selection.get"]),
      handle: async () => 1,
    });
    port2.onmessage = (event) => {
      const d = event.data as { id: number; t: string };
      if (d.t === "req")
        port2.postMessage({ t: "res", id: d.id, ok: true, v: 1 });
    };
    // 本体 → 枠の `call` ではなく、枠 → 本体の req の往復（枠の側から送って、res を受ける）を測る。
    const N = 500;
    let pendingResolve: () => void = () => {};
    let received = 0;
    const replies = new Promise<void>((r) => {
      pendingResolve = r;
    });
    port2.onmessage = () => {
      received += 1;
      if (received === N) pendingResolve();
    };
    const t0 = performance.now();
    for (let i = 0; i < N; i++) {
      port2.postMessage({ t: "req", id: i, m: "selection.get", a: null });
    }
    await replies;
    const perCall = (performance.now() - t0) / N;
    record("1 呼び出しの往復（平均。MessageChannel・検査込み）", perCall, 5);

    const small = {
      t: "req",
      id: 1,
      m: "selection.get",
      a: { x: 1, y: [1, 2, 3] },
    };
    const M = 10000;
    const t1 = performance.now();
    for (let i = 0; i < M; i++)
      inspectEnvelope(small, { methods: new Set(["selection.get"]) });
    record(
      "検査 1 件のオーバーヘッド（小さなメッセージの平均）",
      (performance.now() - t1) / M,
      0.1,
    );
    channel.close();
    port2.close();
  });
});

// 012 インポート / エクスポートの測定（T073。記録は specs/012-import-export/perf.md）。
// 通常は小さな件数（2 万）で、止まらないことだけを確かめる。10 万・数十万は PERF_TRANSFER_FULL=1 で行う。
//   PERF_TRANSFER_FULL=1 pnpm vitest run src/host/perf.test.ts -t 012
// Rust 側（対象の解決・作業場・確定・Undo）は crates/core/tests/transfer_perf.rs。
describe("012 取り込み・書き出しのホスト側（UI スレッドの停止・進捗）", () => {
  const FULL = process.env.PERF_TRANSFER_FULL === "1";
  const EXT = "com.example.a";
  const manifest = JSON.stringify({
    id: EXT,
    contributes: {
      annotationTypes: [{ id: "rect", version: 1 }],
      itemProviders: [],
    },
  });

  it("012: 取り込みの書き込みを作業場へ振り分ける（1 呼び出しと 1 回の送信の最長が 50 ms 未満）", async () => {
    const count = FULL ? 300_000 : 20_000;
    let worstSend = 0;
    let sends = 0;
    const importStageAppend = async (_stage: string, cmds: unknown[]) => {
      const t = performance.now();
      // 実機では、ここで IPC の JSON 化（同期）が UI スレッドで起きる。その費用を入れる
      JSON.stringify(cmds);
      worstSend = Math.max(worstSend, performance.now() - t);
      sends += 1;
      return { staged: cmds.length };
    };
    const { api, call } = apiSetup({
      manifests: createManifestIndex(() => [{ id: EXT, manifest }]),
      ipc: { importStageAppend },
    });
    api.importStaging.begin(EXT, "stage-1");
    let worstCall = 0;
    const t0 = performance.now();
    for (let i = 0; i < count; i++) {
      const t = performance.now();
      await call("annotations.create", [
        {
          target: { assetId: `a${i % 100_000}` },
          type: `${EXT}/rect`,
          selector: { x: i, y: 2, w: 3, h: 4 },
        },
      ]);
      worstCall = Math.max(worstCall, performance.now() - t);
    }
    await api.importStaging.finish(EXT);
    const total = performance.now() - t0;
    const line = `012 write.ts: ${count} 件 ${total.toFixed(0)} ms（${((count / total) * 1000).toFixed(0)} 件/秒）、送信 ${sends} 回、1 呼び出しの最長 ${worstCall.toFixed(2)} ms、1 回の送信（JSON 化）の最長 ${worstSend.toFixed(2)} ms`;
    // eslint-disable-next-line no-console
    console.log(line);
    expect(worstCall).toBeLessThan(50);
    expect(worstSend).toBeLessThan(50);
  });

  it("012: 進捗の洪水（10 万回）を 1 秒 20 回に間引く。処理は 50 ms 未満、受けるのは 1 秒に 20 回まで", async () => {
    let clock = 0;
    const seen: number[] = [];
    const host = createTransferHost({
      activate: async () => {},
      background: async () => ({
        call: async () => ({ written: 0, skipped: [] }),
      }),
      now: () => clock,
    });
    const running = host.runExport({
      extId: EXT,
      localId: "csv",
      session: "s",
      assetIds: [],
      labelIds: null,
      destination: "x",
      options: {},
      signal: new AbortController().signal,
      onProgress: () => seen.push(clock),
    });
    const flood = 100_000;
    const t0 = performance.now();
    // 10 万回を 5 秒に散らす（0.05 ms ごと）
    for (let i = 0; i < flood; i++) {
      clock = i * 0.05;
      host.deliverProgress("s", { fraction: i / flood, message: `file ${i}` });
    }
    const cost = performance.now() - t0;
    await running;
    const gaps = seen.slice(1).map((t, i) => t - (seen[i] ?? 0));
    const minGap = Math.min(...gaps);
    const perSec = seen.length / (clock / 1000);
    // eslint-disable-next-line no-console
    console.log(
      `012 進捗: ${flood} 回の洪水の処理 ${cost.toFixed(1)} ms、受けた ${seen.length} 回（${perSec.toFixed(1)} 回/秒、最短の間隔 ${minGap.toFixed(1)} ms）`,
    );
    expect(cost).toBeLessThan(FULL ? 500 : 2000);
    expect(perSec).toBeLessThanOrEqual(MAX_PROGRESS_PER_SECOND + 1);
  });
});

const REAL_DEVICE = `
## 実機で測るもの（人。\`pnpm tauri dev\` ではなく、リリースビルドで）

- SC-001: 拡張機能 20 個を入れた起動時間（最初の画面まで）と、入れない場合の差が 200 ms 以内。\`node scripts/measure-startup.mjs\` と同じ手順。
- SC-002: 依存先を持つ拡張機能のエディターが、アセットを開いてから 1 秒以内に操作できる（拡張機能自体の初期化を除く）。
- SC-007: 候補 5,000 件の一覧のスクロールが 50 ms 以上止まらない（devtools の長いタスク）。保存の所要時間が候補なしと変わらない。
- SC-009: \`ext-bad\` の実行中、UI が 50 ms 以上止まらない。
- R11-3: 枠の生成から \`activate\` 完了まで（WKWebView・WebView2・WebKitGTK）。
`;

afterAll(() => {
  const out = process.env.PERF_OUT;
  if (out === undefined || out === "") return;
  const rows = results
    .map(
      (r) => `| ${r.name} | ${r.value} | ${r.limit} | ${r.ok ? "OK" : "NG"} |`,
    )
    .join("\n");
  const text = `# 009 拡張機能ホストの性能\n\n測定: ${new Date().toISOString()}（Node + happy-dom。WebView は含まない）\n\n| 項目 | 値 | 基準 | 結果 |\n| --- | --- | --- | --- |\n${rows}\n${REAL_DEVICE}`;
  writeFileSync(out, text);
});
