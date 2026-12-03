// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { ExtensionEntryDto } from "../../ipc";
import type { WorkerStateDto, WorkerStatusDto } from "../../ipc/bindings";
import { createFakePort } from "../extensions/port";
import { createExtensionStore } from "../extensions/store";
import { registerCoreViews } from "../layout/core-views";
import { createViewRegistry } from "../layout/views";
import { createStatusStore } from "../status/store";
import { makeProblemSink } from "../testing/fakes";
import type { TransferRun } from "../transfer/runner";
import { createContext } from "../when/context";
import { PROGRESS_MS } from "./jobs";
import { registerPanelViews } from "./register";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function entry(over: Partial<ExtensionEntryDto> = {}): ExtensionEntryDto {
  return {
    id: "acme.tool",
    version: "1.0.0",
    origin: "installed",
    status: "enabled",
    installed_versions: ["1.0.0"],
    problems: [],
    declared_permissions: [],
    ...over,
  } as ExtensionEntryDto;
}

function worker(
  extId: string,
  state: WorkerStateDto,
  over: Partial<WorkerStatusDto> = {},
): WorkerStatusDto {
  return {
    ext_id: extId,
    state,
    since_ms: null,
    reason: null,
    in_flight: 0,
    restarts_in_window: 0,
    ...over,
  } as WorkerStatusDto;
}

async function setup(opts: {
  workers?: WorkerStatusDto[];
  entries?: ExtensionEntryDto[];
  transfer?: NonNullable<Parameters<typeof registerPanelViews>[0]["transfer"]>;
}) {
  const ctx = createContext();
  const { sink } = makeProblemSink();
  const views = createViewRegistry(ctx, sink);
  registerCoreViews(views, { createNew: vi.fn(), openFolder: vi.fn() });
  const fake = createFakePort({
    pythonState: async () => opts.workers ?? [],
    list: async () => opts.entries ?? [entry()],
    problems: async () => [],
  });
  const extensions = createExtensionStore({ port: fake.port });
  await extensions.refresh();
  const status = createStatusStore();
  const reg = registerPanelViews({
    views,
    port: fake.port,
    extensions,
    status,
    ctx,
    ...(opts.transfer === undefined ? {} : { transfer: opts.transfer }),
  });
  const root = document.createElement("div");
  document.body.append(root);
  const view = views.get("jobs");
  if (!view) throw new Error("jobs view is not registered");
  dispose = render(() => view.render(), root);
  await flush();
  return { fake, status, root, reg, ctx, views };
}

const button = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent === label);

const started = (key: string, method = "tool.run", extId = "acme.tool") =>
  ({ ext_id: extId, request_key: key, method, phase: "Started" }) as const;

describe("JobsView: ワーカーの状態", () => {
  it("register すると、空の状態の案内が中身に差し替わる", async () => {
    const s = await setup({});
    expect(s.root.querySelector(".jobs-view")).not.toBeNull();
    expect(s.root.textContent).not.toContain(t("empty.jobs"));
    s.reg.dispose();
  });

  it("状態 7 種が、それぞれの表示で出る", async () => {
    const cases: [WorkerStateDto, string][] = [
      ["Syncing", t("jobs.worker.syncing")],
      ["Starting", t("jobs.worker.starting")],
      ["Ready", t("jobs.worker.idle")],
      ["Busy", t("jobs.worker.busy")],
      ["Crashed", t("jobs.worker.crashed")],
      ["EnvFailed", t("jobs.worker.envFailed")],
      ["Disabled", t("jobs.worker.disabled")],
    ];
    const s = await setup({
      workers: cases.map(([state], i) => worker(`ext.n${i}`, state)),
      entries: [],
    });
    const texts = [...s.root.querySelectorAll(".worker-state")].map(
      (e) => e.textContent,
    );
    expect(texts).toEqual(cases.map(([, label]) => label));
    expect(new Set(texts).size).toBe(7);
    s.reg.dispose();
  });

  it("止まっているものに [再試行] が出て、異常終了には [停止] も出る（環境の失敗には [停止] を出さない。010 は何もしない）", async () => {
    const s = await setup({
      workers: [worker("a.ext", "Crashed"), worker("b.ext", "EnvFailed")],
      entries: [],
    });
    const rows = [...s.root.querySelectorAll<HTMLElement>(".worker-row")];
    const [crashed, failed] = rows as [HTMLElement, HTMLElement];
    expect(button(crashed, t("jobs.retry"))).toBeDefined();
    expect(button(crashed, t("jobs.stop"))).toBeDefined();
    expect(button(failed, t("jobs.retry"))).toBeDefined();
    expect(button(failed, t("jobs.stop"))).toBeUndefined();
    button(crashed, t("jobs.retry"))?.click();
    button(crashed, t("jobs.stop"))?.click();
    await flush();
    expect(s.fake.calls).toContainEqual({
      name: "pythonRetry",
      args: ["a.ext"],
    });
    expect(s.fake.calls).toContainEqual({
      name: "pythonStop",
      args: ["a.ext"],
    });
    s.reg.dispose();
  });

  it("待機中・処理中には、[再試行] を出さない", async () => {
    const s = await setup({
      workers: [worker("a.ext", "Ready"), worker("b.ext", "Busy")],
      entries: [],
    });
    expect(button(s.root, t("jobs.retry"))).toBeUndefined();
    s.reg.dispose();
  });

  it("環境の構築中（Syncing）は割合なしの不定の表示で、[停止] で python_stop を呼ぶ", async () => {
    const s = await setup({
      workers: [worker("a.ext", "Syncing")],
      entries: [],
    });
    const bar = s.root.querySelector(".worker-row progress");
    expect(bar).not.toBeNull();
    expect(bar?.hasAttribute("value")).toBe(false);
    expect(bar?.getAttribute("data-indeterminate")).toBe("true");
    button(s.root, t("jobs.stop"))?.click();
    await flush();
    expect(s.fake.calls).toContainEqual({
      name: "pythonStop",
      args: ["a.ext"],
    });
    s.reg.dispose();
  });

  it("PythonStateEvent で表示が変わる", async () => {
    const s = await setup({ workers: [worker("a.ext", "Ready")], entries: [] });
    s.fake.emit("pythonState", worker("a.ext", "Crashed"));
    await flush();
    expect(s.root.querySelector(".worker-state")?.textContent).toBe(
      t("jobs.worker.crashed"),
    );
    s.reg.dispose();
  });

  it("操作が失敗したら、その行にエラーを出す", async () => {
    const s = await setup({
      workers: [worker("a.ext", "Crashed")],
      entries: [],
    });
    s.fake.port.pythonRetry = () => Promise.reject(new Error("nope"));
    button(s.root, t("jobs.retry"))?.click();
    await flush();
    expect(s.root.querySelector(".worker-row [role=alert]")?.textContent).toBe(
      "nope",
    );
    s.reg.dispose();
  });
});

describe("JobsView: ジョブの行", () => {
  it("拡張機能名・内容・進捗・[キャンセル] が出る。名前は浄化済みの ExtensionRow から", async () => {
    const s = await setup({
      entries: [entry({ display_name: "Acme‮ Tool\u0000" })],
    });
    s.fake.emit("pythonJob", started("k1", "tool.convert"));
    s.fake.emit("pythonProgress", {
      ext_id: "acme.tool",
      request_key: "k1",
      fraction: 0.25,
      message: "読み込み中",
    });
    await new Promise((r) => setTimeout(r, PROGRESS_MS + 20));
    const row = s.root.querySelector<HTMLElement>(".job-row");
    expect(row).not.toBeNull();
    expect(row?.querySelector(".job-ext")?.textContent).toBe("Acme Tool");
    expect(row?.querySelector(".job-method")?.textContent).toBe("tool.convert");
    const bar = row?.querySelector("progress");
    expect(bar?.getAttribute("value")).toBe("0.25");
    expect(row?.querySelector(".job-message")?.textContent).toBe("読み込み中");
    expect(button(row as HTMLElement, t("jobs.cancel"))).toBeDefined();
    s.reg.dispose();
  });

  it("[キャンセル] は cancelJob(extId, requestKey) を呼ぶ", async () => {
    const s = await setup({});
    s.fake.emit("pythonJob", started("k1"));
    await flush();
    button(s.root, t("jobs.cancel"))?.click();
    await flush();
    expect(s.fake.calls).toContainEqual({
      name: "cancelJob",
      args: ["acme.tool", "k1"],
    });
    s.reg.dispose();
  });

  it("割合が無いときは、不定の表示（value 無し）", async () => {
    const s = await setup({});
    s.fake.emit("pythonJob", started("k1"));
    await flush();
    const bar = s.root.querySelector(".job-row progress");
    expect(bar?.hasAttribute("value")).toBe(false);
    expect(bar?.getAttribute("data-indeterminate")).toBe("true");
    s.reg.dispose();
  });

  it("完了した行には [キャンセル] が無く、結果が出る", async () => {
    const s = await setup({});
    s.fake.emit("pythonJob", started("k1"));
    s.fake.emit("pythonJob", { ...started("k1"), phase: "Failed" });
    await flush();
    const row = s.root.querySelector<HTMLElement>(".job-row");
    expect(button(row as HTMLElement, t("jobs.cancel"))).toBeUndefined();
    expect(row?.querySelector(".job-phase")?.textContent).toBe(
      t("jobs.phase.Failed"),
    );
    s.reg.dispose();
  });

  it("名前の無い拡張機能は、ID（浄化済み）で出る", async () => {
    const s = await setup({ entries: [] });
    s.fake.emit("pythonJob", started("k1", "m", "x\u0000.y"));
    await flush();
    expect(s.root.querySelector(".job-ext")?.textContent).toBe("x.y");
    s.reg.dispose();
  });

  it("status.jobs の件数と進捗が更新される", async () => {
    const s = await setup({});
    s.fake.emit("pythonJob", started("k1"));
    s.fake.emit("pythonJob", started("k2"));
    expect(s.status.state().jobs).toBe(2);
    s.fake.emit("pythonJob", { ...started("k1"), phase: "Finished" });
    expect(s.status.state().jobs).toBe(1);
    s.reg.dispose();
  });

  it("プロジェクトを閉じる（projectOpen が false になる）と、ジョブの一覧が空になる", async () => {
    const s = await setup({});
    s.ctx.set("projectOpen", true);
    s.fake.emit("pythonJob", started("k1"));
    await flush();
    expect(s.root.querySelectorAll(".job-row")).toHaveLength(1);
    s.ctx.set("projectOpen", false);
    await flush();
    expect(s.root.querySelectorAll(".job-row")).toHaveLength(0);
    expect(s.status.state().jobs).toBe(0);
    s.reg.dispose();
  });
});

describe("JobsView: 書き出し・取り込みの行", () => {
  function transferSource() {
    let run: TransferRun | null = null;
    const listeners = new Set<() => void>();
    const cancel = vi.fn(async () => {});
    return {
      source: {
        current: () => run,
        subscribe: (l: () => void) => {
          listeners.add(l);
          return () => void listeners.delete(l);
        },
        cancel,
      },
      cancel,
      set(next: Partial<TransferRun>) {
        run = {
          id: "run-1",
          kind: "import",
          porter: "acme.tool/csv",
          request: {
            porter: {
              key: "acme.tool/csv",
              extId: "acme.tool",
              title: "CSV",
              input: "file",
            },
          },
          phase: "running",
          fraction: 0.25,
          message: "reading",
          startedAt: 1,
          ...next,
        } as TransferRun;
        for (const l of [...listeners]) l();
      },
    };
  }

  it("形式名・進捗・メッセージ・[キャンセル] が出る。押すと実行側へ渡り、Python の cancelJob は呼ばない", async () => {
    const tr = transferSource();
    const s = await setup({ entries: [], transfer: tr.source });
    tr.set({});
    await flush();
    const row = s.root.querySelector<HTMLElement>(".job-row");
    expect(row?.dataset.kind).toBe("transfer");
    expect(row?.querySelector(".job-method")?.textContent).toBe("CSV");
    expect(row?.querySelector(".job-message")?.textContent).toBe("reading");
    expect(row?.querySelector("progress")?.getAttribute("value")).toBe("0.25");
    // 取り込み中は、編集できない理由を行に出す
    expect(row?.querySelector(".job-blocked")?.textContent).toBe(
      t("transfer.status.editBlocked"),
    );
    button(row as HTMLElement, t("jobs.cancel"))?.click();
    expect(tr.cancel).toHaveBeenCalledTimes(1);
    expect(s.fake.calls.filter((c) => c.name === "cancelJob")).toEqual([]);
    s.reg.dispose();
  });

  it("キャンセル中は、押せず「キャンセル中…」。打ち切りは文で出る", async () => {
    const tr = transferSource();
    const s = await setup({ entries: [], transfer: tr.source });
    tr.set({ phase: "cancelling" });
    await flush();
    const cancelling = button(
      s.root.querySelector(".job-row") as HTMLElement,
      t("transfer.cancelling"),
    ) as HTMLButtonElement;
    expect(cancelling.disabled).toBe(true);
    tr.set({ phase: "aborted" });
    await flush();
    const row = s.root.querySelector(".job-row") as HTMLElement;
    expect(row.querySelector(".job-phase")?.textContent).toBe(
      t("transfer.report.aborted"),
    );
    expect(button(row, t("jobs.cancel"))).toBeUndefined();
    s.reg.dispose();
  });
});
