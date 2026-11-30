// 拡張機能が提供する文字列を、画面に出す前に整える（research.md R13）。
// HTML の解釈はしない（`<b>` は文字のまま残る）。DOM へは textContent で入れること。

/** 制御文字（C0・DEL・C1）。 */
const CONTROL = /\p{Cc}/gu;
/** 双方向制御文字（表示の入れ替えによる偽装を防ぐ）。 */
const BIDI = /[؜‎‏‪-‮⁦-⁩]/gu;
/** 結合文字の連なり。 */
const MARK_RUN = /\p{M}+/gu;

/** 基底文字に続けてよい結合文字の最大数。 */
const MAX_COMBINING_RUN = 3;

/**
 * 制御文字・双方向制御文字を除き、結合文字の連なりを制限し、`maxLength`（コードポイント）で切り詰める。
 */
export function sanitizeText(value: string, maxLength: number): string {
  const cleaned = value
    .replace(CONTROL, "")
    .replace(BIDI, "")
    .replace(MARK_RUN, (run) =>
      Array.from(run).slice(0, MAX_COMBINING_RUN).join(""),
    );
  const limit = Math.max(0, Math.floor(maxLength));
  const points = Array.from(cleaned);
  return points.length <= limit ? cleaned : points.slice(0, limit).join("");
}
