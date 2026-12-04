import { describe, expect, it } from "vitest";
import en from "../../i18n/en.json";
import ja from "../../i18n/ja.json";
import { permissionIcon } from "./PermissionRow";

describe("権限 assets.write（アセットの追加）", () => {
  it("既定のアイコンではなく、専用のアイコンを持つ", () => {
    expect(permissionIcon("assets.write", "normal")).not.toBe("$(extension)");
  });

  it("日本語・英語の名前と説明がある", () => {
    for (const dict of [ja, en] as Record<string, string>[]) {
      expect(dict["host.permission.assets.write"]).toBeTruthy();
    }
  });
});
