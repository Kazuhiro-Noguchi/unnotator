// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { describe, expect, it } from "vitest";
import { Markdown, parseMarkdown, safeHref } from "./markdown";

function html(source: string): HTMLElement {
  const root = document.createElement("div");
  render(() => <Markdown source={source} />, root);
  return root;
}

describe("Markdown（拡張機能の詳細の説明）", () => {
  it("見出し・段落・箇条書き・コードを描く", () => {
    const root = html(
      "# 題\n\n本文 **太字** と `code`\n\n- a\n- b\n\n```\nx < y\n```",
    );
    expect(root.querySelector("h4")?.textContent).toBe("題");
    expect(root.querySelector("strong")?.textContent).toBe("太字");
    expect(root.querySelectorAll("li")).toHaveLength(2);
    expect(root.querySelector("pre code")?.textContent).toBe("x < y");
  });

  it("HTML は解釈せず、文字として出す", () => {
    const root = html('<img src=x onerror="alert(1)"><script>1</script>');
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("script")).toBeNull();
    expect(root.textContent).toContain("<script>");
  });

  it("リンクは http / https だけ", () => {
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("https://example.com/")).toBe("https://example.com/");
    const root = html("[x](javascript:alert(1)) [y](https://example.com)");
    const links = root.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("rel")).toContain("noopener");
  });

  it("空は何も出さない", () => {
    expect(parseMarkdown("")).toEqual([]);
  });
});
