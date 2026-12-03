// Python ワーカー管理の計測（specs/010-python-worker の SC-001・002・003・007・009）。
// `crates/worker/examples/measure_worker.rs` を実行して、結果を目標と比べ、`perf.md` の本文にする。
//
// 使い方:
//   node scripts/measure-python-worker.mjs            # 結果を標準出力へ
//   node scripts/measure-python-worker.mjs --out specs/010-python-worker/perf.md
// 前提: システムに Python 3.9 以上がある。uv があれば、環境の構築の最初の出力も測る。
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** 標準出力の最後の JSON の行。 */
export function parseResult(stdout) {
  const lines = stdout.split(/\r?\n/).filter((l) => l.startsWith("{"));
  const last = lines[lines.length - 1];
  if (last === undefined) return null;
  try {
    return JSON.parse(last);
  } catch {
    return null;
  }
}

const within = (limit) => (value) => value <= limit;

/** 計測の結果を、目標と比べる。 */
export function evaluate(r) {
  const rows = [
    {
      id: "SC-001",
      what: "起動を含む最初の要求",
      target: "2000 ms 以内",
      value: `${r.firstRequestMs} ms`,
      pass: within(2000)(r.firstRequestMs),
    },
    {
      id: "往復",
      what: "2 回目以降の往復（通信の分。中央値）",
      target: "50 ms 以内",
      value: `${r.roundTripMs.median} ms（p95 ${r.roundTripMs.p95} ms）`,
      pass: within(50)(r.roundTripMs.median),
    },
    {
      id: "SC-003",
      what: "協調するキャンセルが終わるまで",
      target: "1000 ms 以内",
      value: `${r.cooperativeCancelMs} ms`,
      pass: within(1000)(r.cooperativeCancelMs),
    },
    {
      id: "SC-007",
      what: "10 MB のブロブが読めるまで",
      target: "1000 ms 以内",
      value: `${r.blob10MbMs} ms`,
      pass: within(1000)(r.blob10MbMs),
    },
    {
      id: "SC-009",
      what: "要求が重なっている間の状態の問い合わせ（p99）",
      target: "50 ms 以内",
      value: `${r.statusUnderLoadMs.p99} ms（最大 ${r.statusUnderLoadMs.max} ms）`,
      pass: within(50)(r.statusUnderLoadMs.max),
    },
  ];
  if (r.uvEnv === null || r.uvEnv === undefined) {
    rows.splice(1, 0, {
      id: "SC-002",
      what: "環境の構築の最初の出力",
      target: "1000 ms 以内",
      value: "未計測（uv なし）",
      pass: true,
    });
  } else {
    const first = r.uvEnv.firstOutputMs;
    rows.splice(1, 0, {
      id: "SC-002",
      what: "環境の構築の最初の出力",
      target: "1000 ms 以内",
      value: r.uvEnv.ok
        ? `${first} ms（構築の全体 ${r.uvEnv.totalMs} ms）`
        : "構築が失敗した",
      pass: r.uvEnv.ok && first !== null && within(1000)(first),
    });
  }
  return rows;
}

export function renderMarkdown(r, date) {
  const rows = evaluate(r);
  const lines = [
    "# 計測: Python ワーカー管理",
    "",
    `計測日: ${date}　環境: ${r.os} / ${r.arch}（フィクスチャのワーカー。依存の重いワーカーは含まない）`,
    "",
    "| 項目 | 内容 | 目標 | 結果 | 判定 |",
    "| --- | --- | --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| ${row.id} | ${row.what} | ${row.target} | ${row.value} | ${row.pass ? "通る" : "**超えた**"} |`,
    ),
    "",
    "再計測: `node scripts/measure-python-worker.mjs --out specs/010-python-worker/perf.md`",
    "",
  ];
  return lines.join("\n");
}

function main() {
  const outIndex = process.argv.indexOf("--out");
  const out = outIndex >= 0 ? process.argv[outIndex + 1] : null;
  const run = spawnSync(
    "cargo",
    [
      "run",
      "-p",
      "unnotator-worker",
      "--example",
      "measure_worker",
      "--release",
      "--quiet",
    ],
    { encoding: "utf8", timeout: 600_000 },
  );
  const result = parseResult(run.stdout ?? "");
  if (run.status !== 0 || result === null) {
    console.error(
      `計測に失敗した（終了コード ${run.status}）\n${run.stderr ?? ""}`,
    );
    process.exit(1);
  }
  const markdown = renderMarkdown(
    result,
    new Date().toISOString().slice(0, 10),
  );
  if (out === null) {
    console.log(markdown);
  } else {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, markdown);
    console.log(`書き出した: ${out}`);
  }
  if (evaluate(result).some((row) => !row.pass)) process.exit(2);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
