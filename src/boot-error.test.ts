// @vitest-environment happy-dom
// 画面の起動エラーを、アプリのログへ送る通常のスクリプト（src/public/boot-error.js）。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const source = readFileSync(
  resolve(process.cwd(), "src/public/boot-error.js"),
  "utf8",
);

type Invoke = (command: string, args: Record<string, unknown>) => unknown;
let invoke: ReturnType<typeof vi.fn<Invoke>>;
let handlers: Array<[string, EventListener]>;

beforeEach(() => {
  invoke = vi.fn<Invoke>(() => Promise.resolve(null));
  Object.assign(window, { __TAURI_INTERNALS__: { invoke } });
  handlers = [];
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation(
    (type: string, listener: unknown, options?: unknown) => {
      handlers.push([type, listener as EventListener]);
      add(type, listener as EventListener, options as boolean);
    },
  );
});

afterEach(() => {
  for (const [type, listener] of handlers)
    window.removeEventListener(type, listener);
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

const load = () => new Function(source)();
const fire = (type: string, init: Record<string, unknown>) => {
  const event = new Event(type);
  Object.assign(event, init);
  window.dispatchEvent(event);
};

describe("boot-error.js", () => {
  it("読み込みの失敗（error）を、IPC `report_frontend_error` でアプリへ送る", () => {
    load();
    fire("error", {
      message: "Uncaught SyntaxError: Unexpected end of input",
      filename: "http://localhost:1420/shell/extensions/register.ts",
      lineno: 72,
      colno: 1,
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    const [command, args] = invoke.mock.calls[0] ?? [];
    expect(command).toBe("report_frontend_error");
    expect(args).toMatchObject({ kind: "error" });
    expect(String((args as { message: string }).message)).toContain(
      "Unexpected end of input (http://localhost:1420/shell/extensions/register.ts:72:1)",
    );
  });

  it("捕まえていない Promise の失敗（unhandledrejection）も送る", () => {
    load();
    fire("unhandledrejection", { reason: new Error("boom") });
    const args = invoke.mock.calls[0]?.[1] as { kind: string; message: string };
    expect(args.kind).toBe("unhandledrejection");
    expect(args.message).toContain("boom");
  });

  it("1 回の読み込みで 10 件までに抑え、長い文は 1000 文字で切る", () => {
    load();
    for (let i = 0; i < 25; i++) fire("error", { message: "x".repeat(5000) });
    expect(invoke).toHaveBeenCalledTimes(10);
    const args = invoke.mock.calls[0]?.[1] as { message: string };
    expect(args.message.length).toBeLessThanOrEqual(1000);
  });

  it("IPC が無い（ブラウザだけの開発）・送れなくても、例外を出さない", () => {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    load();
    expect(() => fire("error", { message: "x" })).not.toThrow();
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke: () => {
          throw new Error("ipc down");
        },
      },
    });
    expect(() => fire("error", { message: "y" })).not.toThrow();
  });
});
