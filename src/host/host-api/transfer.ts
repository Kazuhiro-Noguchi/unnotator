// `export.writeFile`・`import.readFile`（T020）と、アセットの `export.readAsset`・`import.writeAsset`。権限（`fs.export`・`fs.import`）の門は `api.ts` が先に通す。
// 拡張機能は、出力先・入力元のパスを選べない。渡せるのはセッション ID と相対パスだけ。
// 相対パスの検査（`..`・絶対パスなど）と書き込みの範囲は、Rust 側が最終の門として行う。
import type { Handlers } from "./api-types";
import { invalid, positional } from "./convert";
import { readAsset } from "./read";

/** セッション ID の長さの上限。 */
export const MAX_SESSION_ID_CHARS = 256;
/** 相対パスの長さの上限（data-model.md の「上限」）。 */
export const MAX_REL_PATH_CHARS = 1024;
/** `export.writeFile` の 1 回の大きさの上限（バイト）。 */
export const MAX_EXPORT_WRITE_BYTES = 64 * 1024 * 1024;

function sessionId(v: unknown): string {
  if (
    typeof v !== "string" ||
    v.length === 0 ||
    v.length > MAX_SESSION_ID_CHARS
  )
    throw invalid("session must be a non-empty string");
  return v;
}

function relPath(v: unknown): string {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_REL_PATH_CHARS)
    throw invalid("relPath must be a non-empty string");
  return v;
}

function toBytes(data: unknown): number[] {
  if (typeof data === "string") {
    // UTF-8 は UTF-16 の 1 単位あたり 1 バイト以上。文字数が上限を超えるものは、変換せず拒否する。
    if (data.length > MAX_EXPORT_WRITE_BYTES)
      throw invalid("data is too large");
    const bytes = new TextEncoder().encode(data);
    if (bytes.length > MAX_EXPORT_WRITE_BYTES)
      throw invalid("data is too large");
    return [...bytes];
  }
  if (data instanceof ArrayBuffer) {
    if (data.byteLength > MAX_EXPORT_WRITE_BYTES)
      throw invalid("data is too large");
    return [...new Uint8Array(data)];
  }
  throw invalid("data must be a string or an ArrayBuffer");
}

export function createTransferHandlers(): Handlers {
  return {
    "export.writeFile": async (ctx, a) => {
      const [session, path, data] = positional(a);
      const id = sessionId(session);
      const rel = relPath(path);
      const bytes = toBytes(data);
      await ctx.ipc.exportWriteFile(ctx.extId, id, rel, bytes);
      return undefined;
    },
    "import.writeAsset": async (ctx, a) => {
      const [session, path, data] = positional(a);
      const id = sessionId(session);
      const rel = relPath(path);
      const bytes = toBytes(data);
      await ctx.ipc.importWriteAsset(ctx.extId, id, rel, bytes);
      return undefined;
    },
    // セッションは、枠の中の対称のために受け取るだけ（読めるのは `assets.read` と同じ範囲）。
    "export.readAsset": async (ctx, a) => {
      const [session, assetId] = positional(a);
      sessionId(session);
      if (typeof assetId !== "string" || assetId.length === 0)
        throw invalid("assetId must be a non-empty string");
      const bytes = await readAsset(ctx, assetId, 0, undefined);
      return bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      );
    },
    "import.readFile": async (ctx, a) => {
      const [session, path] = positional(a);
      const id = sessionId(session);
      const rel = path === undefined || path === null ? null : relPath(path);
      const bytes = await ctx.ipc.importReadFile(ctx.extId, id, rel);
      return new Uint8Array(bytes).buffer;
    },
  };
}
