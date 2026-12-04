import { describe, expect, it } from "vitest";
import css from "../shell.css?raw";

function rule(selector: string): string {
  const escaped = selector.replace(/[.[\]:()"=]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  return match?.[1] ?? "";
}

// 形式の絞り込み欄は、拡張機能の検索欄と同じ高さ（上下の余白が小さい）にし、
// 選択・フォーカスの枠が一覧の外へはみ出したり、切れたりしないようにする。
describe("書き出し・取り込みの絞り込み欄と一覧の見た目", () => {
  it("絞り込み欄は上下の余白が小さい（拡張機能の検索欄と同じ比率）", () => {
    expect(rule(".transfer-filter")).toMatch(/padding-block:\s*(2|3|4)px/);
  });

  it("絞り込み欄のフォーカスの枠は内側に出す", () => {
    expect(rule(".transfer-filter:focus-visible")).toMatch(
      /outline-offset:\s*-2px/,
    );
  });

  it("一覧は枠が切れないよう、まわりに余白を持つ", () => {
    expect(rule(".transfer-list")).toMatch(/padding:\s*2px/);
  });

  it("虫眼鏡は検索欄の中（左）に重ね、文字が重ならないよう左の余白を取る", () => {
    expect(rule(".transfer-search")).toMatch(/position:\s*relative/);
    expect(rule(".transfer-search-icon")).toMatch(/position:\s*absolute/);
    expect(rule(".transfer-search .transfer-filter")).toMatch(
      /padding-inline-start:\s*\d+px/,
    );
  });

  it("候補の一覧はテーマの色で、ホバーとキーの選択に色が付く", () => {
    expect(rule(".transfer-suggest")).toMatch(
      /background:\s*var\(--color-surface/,
    );
    expect(rule(".transfer-suggest")).toMatch(/position:\s*absolute/);
    // 強調は aria-selected の 1 つだけ（:hover を別に付けると、マウスとキーで 2 か所になる）
    expect(css).not.toMatch(/\.transfer-suggest-option:hover/);
    expect(css).toMatch(
      /\.transfer-suggest-option\[aria-selected="true"\][^{]*\{[^}]*background:/,
    );
  });

  it("形式の行にもホバーの色が付く（選択中・使えない行は除く）", () => {
    expect(css).toMatch(
      /\.transfer-porter:hover:not\(:disabled\):not\(\[aria-current="true"\]\)[^{]*\{[^}]*background:\s*var\(--state-hover\)/,
    );
  });
});
