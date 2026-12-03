// `python.request` は枠の中で、`signal`（キャンセル）と `onProgress`（進捗）を扱う。
// 関数は枠の外へ渡せないので、ホストへは「鍵つきの要求」と「鍵つきのキャンセル」だけを送り、
// 進捗は、ホストが写しのイベント（`python.progress`）として押し込む。
import { describe, expect, it, vi } from "vitest";
import { createHost } from "../src/host-proxy";
import { createMirror } from "../src/mirror";

type PythonHost = {
  request(
    method: string,
    params?: unknown,
    opts?: {
      signal?: AbortSignal;
      onProgress?: (p: { fraction?: number; message?: string }) => void;
    },
  ): Promise<unknown>;
};

function setup(
  respond: (method: string, args: unknown) => Promise<unknown> | unknown,
) {
  const mirror = createMirror({});
  const request = vi.fn(async (m: string, a: unknown) => respond(m, a));
  const { host } = createHost({
    ext: { id: "a.b", version: "0.0.1", path: "" },
    mirror,
    locale: "en",
    messages: {},
    base: "unno://localhost",
    request,
    report: () => {},
  });
  return { python: host.python as PythonHost, request, mirror };
}

describe("python.request（枠の中）", () => {
  it("method・params・鍵をホストへ送り、結果を返す", async () => {
    const { python, request } = setup(async () => ({ ok: 1 }));
    await expect(python.request("detect", { t: 1 })).resolves.toEqual({
      ok: 1,
    });
    const [m, args] = request.mock.calls[0] as [string, unknown[]];
    expect(m).toBe("python.request");
    expect(args[0]).toBe("detect");
    expect(args[1]).toEqual({ t: 1 });
    expect(args[2]).toEqual(expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/));
  });

  it("要求ごとに鍵が違う", async () => {
    const { python, request } = setup(async () => null);
    await python.request("a");
    await python.request("a");
    const keys = request.mock.calls.map((c) => (c[1] as unknown[])[2]);
    expect(new Set(keys).size).toBe(2);
  });

  it("onProgress は、同じ鍵の進捗だけを受ける（完了したら購読が外れる）", async () => {
    let release: (v: unknown) => void = () => {};
    const { python, request, mirror } = setup(
      () => new Promise((resolve) => (release = resolve)),
    );
    const seen: unknown[] = [];
    const done = python.request("run", {}, { onProgress: (p) => seen.push(p) });
    await Promise.resolve();
    const key = (
      (request.mock.calls[0] as [string, unknown[]])[1] as unknown[]
    )[2];
    mirror.apply("python.progress", { key, fraction: 0.5, message: "半分" });
    mirror.apply("python.progress", { key: "別の要求", fraction: 0.9 });
    release("end");
    await done;
    mirror.apply("python.progress", { key, fraction: 1 });
    expect(seen).toEqual([{ fraction: 0.5, message: "半分" }]);
  });

  it("onProgress の例外は、要求に影響させない", async () => {
    let release: (v: unknown) => void = () => {};
    const { python, request, mirror } = setup(
      () => new Promise((resolve) => (release = resolve)),
    );
    const done = python.request(
      "run",
      {},
      {
        onProgress: () => {
          throw new Error("listener bug");
        },
      },
    );
    await Promise.resolve();
    const key = (
      (request.mock.calls[0] as [string, unknown[]])[1] as unknown[]
    )[2];
    mirror.apply("python.progress", { key, fraction: 0.1 });
    release("ok");
    await expect(done).resolves.toBe("ok");
  });

  it("signal の中断で、鍵つきのキャンセルをホストへ送る（要求の結果は、ホストが返す）", async () => {
    let fail: (e: unknown) => void = () => {};
    const { python, request } = setup((m, a) => {
      if (m === "python.request" && !Array.isArray(a)) return null; // キャンセル
      return new Promise((_, reject) => (fail = reject));
    });
    const controller = new AbortController();
    const done = python.request("run", {}, { signal: controller.signal });
    await Promise.resolve();
    const key = (
      (request.mock.calls[0] as [string, unknown[]])[1] as unknown[]
    )[2];
    controller.abort();
    await Promise.resolve();
    expect(request).toHaveBeenCalledWith("python.request", {
      op: "cancel",
      key,
    });
    fail(Object.assign(new Error("cancelled"), { code: "Cancelled" }));
    await expect(done).rejects.toMatchObject({ code: "Cancelled" });
  });

  it("すでに中断された signal は、ホストを呼ばずに Cancelled", async () => {
    const { python, request } = setup(async () => null);
    const controller = new AbortController();
    controller.abort();
    await expect(
      python.request("run", {}, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: "Cancelled" });
    expect(request).not.toHaveBeenCalled();
  });

  it("完了したあとの中断は、何も送らない", async () => {
    const { python, request } = setup(async () => "done");
    const controller = new AbortController();
    await python.request("run", {}, { signal: controller.signal });
    controller.abort();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("失敗は、そのまま返す", async () => {
    const error = Object.assign(new Error("denied"), {
      code: "PermissionDenied",
    });
    const { python } = setup(async () => {
      throw error;
    });
    await expect(python.request("x")).rejects.toBe(error);
  });
});
