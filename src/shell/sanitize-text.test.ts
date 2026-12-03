import { describe, expect, it } from "vitest";
import { sanitizeText } from "./sanitize-text";

describe("sanitizeText", () => {
  it("普通の文字列はそのまま返す", () => {
    expect(sanitizeText("画像ビューア v1", 64)).toBe("画像ビューア v1");
  });

  it("制御文字を除く", () => {
    expect(sanitizeText("a\u0000b\u0007c\u001bd\u007fe\u0085f", 64)).toBe(
      "abcdef",
    );
    expect(sanitizeText("a\nb\tc\r", 64)).toBe("abc");
  });

  it("双方向制御文字を除く", () => {
    const bidi = "‪‫‬‭‮⁦⁧⁨⁩‎‏؜";
    expect(sanitizeText(`ab${bidi}cd`, 64)).toBe("abcd");
    expect(sanitizeText("‮exe.txt", 64)).toBe("exe.txt");
  });

  it("<b>x</b> は変えない（文字として残る）", () => {
    expect(sanitizeText("<b>x</b>", 64)).toBe("<b>x</b>");
  });

  it("結合文字の過剰な連なりを制限する", () => {
    const zalgo = `a${"́".repeat(50)}b`;
    const out = sanitizeText(zalgo, 64);
    expect(out).toBe(`a${"́".repeat(3)}b`);
  });

  it("少ない結合文字は残す", () => {
    expect(sanitizeText("é", 64)).toBe("é");
  });

  it("長さを最大長（コードポイント）で切り詰める", () => {
    expect(sanitizeText("abcdef", 3)).toBe("abc");
    expect(sanitizeText("abc", 3)).toBe("abc");
  });

  it("サロゲートペアを壊さない", () => {
    const s = "😀😀😀😀";
    expect(sanitizeText(s, 2)).toBe("😀😀");
    expect(sanitizeText(`a${s}`, 2)).toBe("a😀");
  });

  it("最大長 0 は空文字", () => {
    expect(sanitizeText("abc", 0)).toBe("");
  });

  it("除去した後の長さで切り詰める", () => {
    expect(sanitizeText("\u0000a\u0000b\u0000c", 2)).toBe("ab");
  });
});
