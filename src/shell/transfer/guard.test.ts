import { describe, expect, it, vi } from "vitest";
import { createTransferGuard } from "./guard";

function setup(kind: "export" | "import" | null, ok = true) {
  let active = kind !== null;
  const cancel = vi.fn(async () => {
    active = false;
  });
  const confirm = vi.fn(async (_message: string) => ok);
  const guard = createTransferGuard({
    runner: {
      isActive: () => active,
      current: () => (kind === null ? null : ({ kind } as never)),
      cancel,
    },
    confirm,
  });
  return { guard, cancel, confirm };
}

describe("実行中の確認（T044）", () => {
  it("実行していなければ、確認せずに進める", async () => {
    const t = setup(null);
    expect(await t.guard.beforeSave()).toBe(true);
    expect(await t.guard.beforeLeave()).toBe(true);
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.cancel).not.toHaveBeenCalled();
  });

  it("閉じる・切り替え: 承諾すると中止してから進める", async () => {
    const t = setup("import");
    expect(await t.guard.beforeLeave()).toBe(true);
    expect(t.confirm).toHaveBeenCalledTimes(1);
    expect(t.cancel).toHaveBeenCalledTimes(1);
  });

  it("閉じる・切り替え: 断ると、中止せず進めない", async () => {
    const t = setup("export", false);
    expect(await t.guard.beforeLeave()).toBe(false);
    expect(t.cancel).not.toHaveBeenCalled();
  });

  it("保存: 書き出し中だけ確認する（中止はしない）。取り込み中は、コマンドが無効なので確認しない", async () => {
    const exporting = setup("export");
    expect(await exporting.guard.beforeSave()).toBe(true);
    expect(exporting.confirm).toHaveBeenCalledTimes(1);
    expect(exporting.cancel).not.toHaveBeenCalled();
    const declined = setup("export", false);
    expect(await declined.guard.beforeSave()).toBe(false);
    const importing = setup("import");
    expect(await importing.guard.beforeSave()).toBe(true);
    expect(importing.confirm).not.toHaveBeenCalled();
  });
});
