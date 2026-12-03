// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { ExtensionEntryDto, ProblemDto } from "../../ipc";
import { createFakePort } from "../extensions/port";
import { createExtensionStore } from "../extensions/store";
import { registerCoreViews } from "../layout/core-views";
import { createViewRegistry } from "../layout/views";
import { createStatusStore } from "../status/store";
import { makeProblemSink } from "../testing/fakes";
import { createContext } from "../when/context";
import { groupPythonProblems } from "./problems";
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

function py(extId: string, code: string, detail: unknown = {}): ProblemDto {
  return {
    extension_id: extId,
    version: null,
    kind: "pythonWorker",
    pointer: "python",
    message: code,
    detail: JSON.stringify(detail),
  } as ProblemDto;
}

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

async function setup(
  problems: ProblemDto[],
  entries: ExtensionEntryDto[] = [entry()],
  handlers: {
    onOpenOutput?: (id: string) => void;
    onChooseTrust?: () => void;
  } = {},
) {
  const ctx = createContext();
  const { sink } = makeProblemSink();
  const views = createViewRegistry(ctx, sink);
  registerCoreViews(views, { createNew: vi.fn(), openFolder: vi.fn() });
  const fake = createFakePort({
    problems: async () => problems,
    list: async () => entries,
  });
  const extensions = createExtensionStore({ port: fake.port });
  await extensions.refresh();
  const reg = registerPanelViews({
    views,
    port: fake.port,
    extensions,
    status: createStatusStore(),
    ctx,
    ...handlers,
  });
  const root = document.createElement("div");
  document.body.append(root);
  const view = views.get("problems");
  if (!view) throw new Error("problems view is not registered");
  dispose = render(() => view.render(), root);
  await flush();
  return { fake, root, reg };
}

const button = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent === label);

describe("groupPythonProblems", () => {
  it("kind が pythonWorker のものだけを、拡張機能ごとにまとめる", () => {
    const groups = groupPythonProblems([
      py("b.ext", "crashed"),
      py("a.ext", "uv_not_found"),
      py("b.ext", "bad_frame"),
      {
        extension_id: "a.ext",
        version: "1",
        kind: "missingDependency",
        pointer: "",
        message: "x",
        detail: null,
      } as ProblemDto,
    ]);
    expect(groups.map((g) => [g.extId, g.items.map((i) => i.code)])).toEqual([
      ["a.ext", ["uv_not_found"]],
      ["b.ext", ["crashed", "bad_frame"]],
    ]);
    expect(groups[0]?.items[0]).toMatchObject({
      source: "python",
      known: true,
      actions: expect.arrayContaining(["retry"]),
    });
  });

  it("detail が壊れた JSON でも落ちず、詳細はテキストのまま残る", () => {
    const [group] = groupPythonProblems([
      { ...py("a.ext", "crashed"), detail: "{oops" } as ProblemDto,
    ]);
    expect(group?.items[0]?.detail).toBe("{oops");
  });
});

describe("ProblemsView: Python の出どころ", () => {
  it("register すると空の案内が中身に差し替わり、問題が無ければ空の表示", async () => {
    const s = await setup([]);
    expect(s.root.querySelector(".problems-view")).not.toBeNull();
    expect(s.root.querySelectorAll(".problem-row")).toHaveLength(0);
    expect(s.root.textContent).toContain(t("problems.none"));
    s.reg.dispose();
  });

  it("表の文言（見出しと説明）で出し、内部のコードは行の詳細にだけ出る", async () => {
    const s = await setup([
      py("acme.tool", "env_sync_failed", { exitCode: 2 }),
    ]);
    const row = s.root.querySelector<HTMLElement>(".problem-row");
    expect(row).not.toBeNull();
    expect(row?.querySelector(".problem-title")?.textContent).toBe(
      t("problems.python.env_sync_failed.title"),
    );
    expect(row?.querySelector(".problem-body")?.textContent).toBe(
      t("problems.python.env_sync_failed.body"),
    );
    // コードは details の中だけ
    const detail = row?.querySelector("details");
    expect(detail?.textContent).toContain("env_sync_failed");
    const outside = (row?.textContent ?? "").replace(
      detail?.textContent ?? "",
      "",
    );
    expect(outside).not.toContain("env_sync_failed");
    expect(detail?.textContent).toContain("exitCode");
    s.reg.dispose();
  });

  it("表に無いコードは汎用の文言と、詳細に添えたコード", async () => {
    const s = await setup([py("acme.tool", "brand_new_code")]);
    const row = s.root.querySelector<HTMLElement>(".problem-row");
    expect(row?.querySelector(".problem-title")?.textContent).toBe(
      t("problems.python.generic.title"),
    );
    expect(row?.querySelector("details")?.textContent).toContain(
      "brand_new_code",
    );
    s.reg.dispose();
  });

  it("拡張機能ごとにグループ化され、見出しをたたむと行が隠れる", async () => {
    const s = await setup(
      [
        py("acme.tool", "crashed"),
        py("acme.tool", "bad_frame"),
        py("other.ext", "uv_not_found"),
      ],
      [entry({ display_name: "Acme‮ Tool" })],
    );
    const groups = [...s.root.querySelectorAll<HTMLElement>(".problem-group")];
    expect(groups).toHaveLength(2);
    const first = groups[0] as HTMLElement;
    expect(first.querySelector(".problem-group-name")?.textContent).toBe(
      "Acme Tool",
    );
    expect(first.querySelectorAll(".problem-row")).toHaveLength(2);
    expect(groups[1]?.querySelector(".problem-group-name")?.textContent).toBe(
      "other.ext",
    );
    const toggle = first.querySelector<HTMLButtonElement>(
      ".problem-group-toggle",
    );
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    toggle?.click();
    await flush();
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(first.querySelectorAll(".problem-row")).toHaveLength(0);
    toggle?.click();
    await flush();
    expect(first.querySelectorAll(".problem-row")).toHaveLength(2);
    s.reg.dispose();
  });

  it("対処のボタンは port の関数を呼ぶ（再試行・停止）", async () => {
    const s = await setup([py("acme.tool", "crashed")]);
    button(s.root, t("problems.action.retry"))?.click();
    button(s.root, t("problems.action.stop"))?.click();
    await flush();
    expect(s.fake.calls).toContainEqual({
      name: "pythonRetry",
      args: ["acme.tool"],
    });
    expect(s.fake.calls).toContainEqual({
      name: "pythonStop",
      args: ["acme.tool"],
    });
    s.reg.dispose();
  });

  it("[出力を開く] と、start_blocked の [信頼を選ぶ] は、渡された処理を呼ぶ", async () => {
    const onOpenOutput = vi.fn();
    const onChooseTrust = vi.fn();
    const s = await setup(
      [py("acme.tool", "crashed"), py("acme.tool", "start_blocked")],
      [entry()],
      { onOpenOutput, onChooseTrust },
    );
    button(s.root, t("problems.action.openOutput"))?.click();
    button(s.root, t("problems.action.chooseTrust"))?.click();
    expect(onOpenOutput).toHaveBeenCalledWith("acme.tool");
    expect(onChooseTrust).toHaveBeenCalledTimes(1);
    s.reg.dispose();
  });

  it("start_blocked の行に、[再試行] は出ない", async () => {
    const s = await setup([py("acme.tool", "start_blocked")], [entry()], {
      onChooseTrust: vi.fn(),
    });
    expect(button(s.root, t("problems.action.retry"))).toBeUndefined();
    expect(button(s.root, t("problems.action.chooseTrust"))).toBeDefined();
    s.reg.dispose();
  });

  it("PythonStateEvent で読み直し、直った問題は消える", async () => {
    let current = [py("acme.tool", "crashed")];
    const s = await setup(current);
    expect(s.root.querySelectorAll(".problem-row")).toHaveLength(1);
    current = [];
    s.fake.port.problems = async () => current;
    s.fake.emit("pythonState", {
      ext_id: "acme.tool",
      state: "Ready",
      since_ms: null,
      reason: null,
      in_flight: 0,
      restarts_in_window: 0,
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(s.root.querySelectorAll(".problem-row")).toHaveLength(0);
    s.reg.dispose();
  });

  it("詳細の JSON は浄化して出す（制御文字・双方向制御文字を除く）", async () => {
    const s = await setup([py("acme.tool", "crashed", { error: "a‮b\u0000c" })]);
    const text = s.root.querySelector(".problem-row details")?.textContent;
    expect(text).toContain("abc");
    expect(text).not.toContain("‮");
    s.reg.dispose();
  });
});
