import { describe, expect, it, vi } from "vitest";
import { createPluginPicker } from "./plugin-picker";

describe("導入するファイルの選択", () => {
  it(".unnoplugin だけに絞って、OS のダイアログで選ぶ。キャンセルは null", async () => {
    const open = vi.fn().mockResolvedValue(null);
    const fallback = { pick: vi.fn() };
    expect(await createPluginPicker(open, fallback)()).toBeNull();
    expect(open.mock.calls[0]?.[0].filters[0].extensions).toEqual([
      "unnoplugin",
    ]);
    expect(fallback.pick).not.toHaveBeenCalled();
  });

  it("OS のダイアログを開けないときだけ、簡易のダイアログに切り替える", async () => {
    const open = vi.fn().mockRejectedValue(new Error("no window"));
    const fallback = { pick: vi.fn().mockResolvedValue("/x/a.unnoplugin") };
    expect(await createPluginPicker(open, fallback)()).toBe("/x/a.unnoplugin");
  });
});
