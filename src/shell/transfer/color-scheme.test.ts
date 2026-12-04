import { describe, expect, it } from "vitest";
import css from "../shell.css?raw";

// 書き出し・取り込みのダイアログの素の部品（チェック・ラジオ・スクロール）が、
// ダークのテーマでも暗く出るよう、テーマごとに color-scheme を宣言する。
describe("書き出し・取り込みのダイアログの color-scheme", () => {
  it("ライト・ダーク・OS のダークの 3 つの文脈で宣言している", () => {
    expect(css).toMatch(
      /:root\[data-theme="light"\]\s+\.transfer-page\s*\{[^}]*color-scheme:\s*light/,
    );
    expect(css).toMatch(
      /:root\[data-theme="dark"\]\s+\.transfer-page\s*\{[^}]*color-scheme:\s*dark/,
    );
    expect(css).toMatch(
      /@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s+\.transfer-page\s*\{[^}]*color-scheme:\s*dark/,
    );
  });
});
