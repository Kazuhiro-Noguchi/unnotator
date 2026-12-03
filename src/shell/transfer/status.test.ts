import { describe, expect, it } from "vitest";
import { t } from "../../i18n";
import { createStatusStore } from "../status/store";
import type { TransferRun } from "./runner";
import { bindTransferStatus } from "./status";

function fakeRunner() {
  let run: TransferRun | null = null;
  const listeners = new Set<() => void>();
  return {
    runner: {
      current: () => run,
      isActive: () =>
        run !== null &&
        ["preparing", "running", "finalizing", "cancelling"].includes(
          run.phase,
        ),
      subscribe: (l: () => void) => {
        listeners.add(l);
        return () => void listeners.delete(l);
      },
    },
    set(over: Partial<TransferRun>) {
      run = {
        id: "r1",
        kind: "export",
        porter: "a/b",
        phase: "running",
        fraction: null,
        message: undefined,
        startedAt: 0,
        ...over,
      } as TransferRun;
      for (const l of [...listeners]) l();
    },
  };
}

describe("ステータスバーの進捗（T061）", () => {
  it("割合があれば setProgress に出し、終われば消す。不定のときは出さない", () => {
    const f = fakeRunner();
    const status = createStatusStore();
    bindTransferStatus({ runner: f.runner, status });
    f.set({ fraction: null });
    expect(status.state().progress).toBeNull();
    f.set({ fraction: 0.5 });
    expect(status.percent()).toBe(50);
    f.set({ fraction: 0.5, phase: "done" });
    expect(status.state().progress).toBeNull();
  });

  it("ほかの進捗（走査）には、自分が出していないあいだは触らない", () => {
    const f = fakeRunner();
    const status = createStatusStore();
    bindTransferStatus({ runner: f.runner, status });
    status.setProgress({ done: 3, total: 10 });
    f.set({ fraction: null });
    f.set({ phase: "done" });
    expect(status.state().progress).toEqual({ done: 3, total: 10 });
  });

  it("取り込み中は、編集できない理由をツールチップに出す。書き出しには出さない", () => {
    const f = fakeRunner();
    const status = createStatusStore();
    bindTransferStatus({ runner: f.runner, status });
    const item = () => status.items("left").find((i) => i.id === "transfer");
    f.set({ kind: "import" });
    expect(item()).toMatchObject({
      text: t("transfer.status.importing"),
      tooltip: t("transfer.status.editBlocked"),
    });
    f.set({ kind: "import", phase: "cancelling" });
    expect(item()?.text).toBe(t("transfer.cancelling"));
    f.set({ kind: "export" });
    expect(item()?.text).toBe(t("transfer.status.exporting"));
    expect(item()?.tooltip).toBeUndefined();
    f.set({ kind: "export", phase: "cancelled" });
    expect(item()).toBeUndefined();
  });

  it("作業場を持つあいだ（setLocked）は、実行が無くても理由を出す", () => {
    const f = fakeRunner();
    const status = createStatusStore();
    const bound = bindTransferStatus({ runner: f.runner, status });
    bound.setLocked(true);
    expect(status.items("left").find((i) => i.id === "transfer")?.tooltip).toBe(
      t("transfer.status.editBlocked"),
    );
    bound.setLocked(false);
    expect(
      status.items("left").find((i) => i.id === "transfer"),
    ).toBeUndefined();
  });
});
