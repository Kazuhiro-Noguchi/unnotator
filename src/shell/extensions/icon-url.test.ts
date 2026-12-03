import { describe, expect, it } from "vitest";
import { extensionIconUrl, safeIconPath } from "./icon-url";

describe("拡張機能のアイコンのパス", () => {
  it("フォルダの中の相対パスだけを受け付ける", () => {
    expect(safeIconPath("icon.svg")).toBe("icon.svg");
    expect(safeIconPath("assets/a b.png")).toBe("assets/a b.png");
  });

  it.each([
    "",
    "/etc/passwd",
    "../x.svg",
    "a/../../x.svg",
    "a//b.svg",
    "./a.svg",
    "a\\b.svg",
    "C:/x.svg",
    "https://example.com/a.svg",
    "data:image/svg+xml,<svg/>",
    "x".repeat(300),
  ])("%j は、アイコンとして扱わない", (value) => {
    expect(safeIconPath(value)).toBeNull();
  });

  it("値が無い・文字列でないときは null", () => {
    expect(safeIconPath(null)).toBeNull();
    expect(safeIconPath(undefined)).toBeNull();
  });
});

describe("拡張機能のアイコンの URL", () => {
  it("macOS・Linux は unno://localhost、Windows は http://unno.localhost", () => {
    expect(extensionIconUrl("acme.tool", "a/b c.svg", "Mac")).toBe(
      "unno://localhost/ext/acme.tool/a/b%20c.svg",
    );
    expect(extensionIconUrl("acme.tool", "icon.svg", "Windows NT")).toBe(
      "http://unno.localhost/ext/acme.tool/icon.svg",
    );
  });

  it("危ないパスでは URL を作らない", () => {
    expect(extensionIconUrl("acme.tool", "../x.svg", "Mac")).toBeNull();
  });
});
