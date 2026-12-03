// 拡張機能のアイコンを読む URL。拡張機能のフォルダの中の相対パスだけを受け付け、
// 本体のカスタムプロトコル（`/ext/<id>/<パス>`。`unno_protocol.rs`）の URL にする。
// 画面は、これを `<img>` で読む（画像として読むので、SVG の中のスクリプトは動かない）。

/** `..`・絶対パス・区切りの違うパス・スキームつきの値は、アイコンとして扱わない。 */
export function safeIconPath(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const path = value.trim();
  if (path === "" || path.length > 256) return null;
  if (path.startsWith("/") || path.includes("\\") || path.includes(":")) {
    return null;
  }
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  return path;
}

export function extensionIconUrl(
  extId: string,
  iconPath: string,
  platform: string = typeof navigator === "undefined"
    ? ""
    : navigator.userAgent,
): string | null {
  const safe = safeIconPath(iconPath);
  if (safe === null) return null;
  const path = safe.split("/").map(encodeURIComponent).join("/");
  const base = /windows/i.test(platform)
    ? "http://unno.localhost"
    : "unno://localhost";
  return `${base}/ext/${encodeURIComponent(extId)}/${path}`;
}
