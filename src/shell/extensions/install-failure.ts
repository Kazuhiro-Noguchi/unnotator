// 導入の失敗を、利用者向けの文言にする（分類のコードごと。文言はホストが決める）。
// 説明や位置は拡張機能のパッケージ由来なので、`sanitizeText` を通す。
import { format, type MessageKey, t } from "../../i18n";
import { sanitizeText } from "../sanitize-text";
import type { InstallFailure } from "./install-flow";

const KNOWN = new Set([
  "invalid_package",
  "manifest_invalid",
  "engine_mismatch",
  "id_reserved",
  "publisher_missing",
  "io_failed",
  "changed_since_inspect",
  "publisher_unconfirmed",
]);

export type FailureView = {
  text: string;
  /** `manifest_invalid` の位置つきの問題。 */
  problems: { pointer: string; message: string }[];
};

export function describeFailure(failure: InstallFailure): FailureView {
  const code = KNOWN.has(failure.code) ? failure.code : "unknown";
  const { detail } = failure;
  const text = format(t(`extensions.install.failure.${code}` as MessageKey), {
    detail: sanitizeText(detail.message, 400),
    required: sanitizeText(detail.required ?? "", 64),
    current: sanitizeText(detail.current ?? "", 64),
    id: sanitizeText(detail.id ?? "", 128),
  });
  const problems =
    code === "manifest_invalid"
      ? (
          detail.problems ??
          (detail.pointer
            ? [{ pointer: detail.pointer, message: detail.message }]
            : [])
        ).map((p) => ({
          pointer: sanitizeText(p.pointer, 200),
          message: sanitizeText(p.message, 400),
        }))
      : [];
  return { text, problems };
}
