// 拡張機能の一覧・ジョブの性能を測り、結果の表を標準出力と PERF_OUT（既定は .agent/perf-extension-ui.md）に書く（T083）。
// 使い方: node scripts/measure-extension-ui.mjs
// 結果は specs/011-extension-ui/perf.md に書き写す。
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = process.env.PERF_OUT ?? `${root}.agent/perf-extension-ui.md`;
mkdirSync(dirname(out), { recursive: true });
const result = spawnSync(
  "pnpm",
  [
    "exec",
    "vitest",
    "run",
    "--config",
    "config/vitest.config.ts",
    "src/shell/extensions/perf.test.tsx",
  ],
  {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, PERF_OUT: out, PERF_STRICT: "1" },
  },
);
try {
  console.log(readFileSync(out, "utf8"));
} catch {
  // テストが失敗して書かれなかった
}
console.log(`記録した: ${out}`);
process.exit(result.status ?? 1);
