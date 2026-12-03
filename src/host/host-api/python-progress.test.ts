// ホストが、Python ワーカーの進捗（Rust のイベント）を、要求の持ち主の拡張機能の枠へ届ける。
import { describe, expect, it, vi } from "vitest";
import { createPythonProgressBridge } from "./python-progress";

const event = (over: Record<string, unknown> = {}) => ({
  ext_id: "com.example.a",
  request_key: "com.example.a#abcd1234",
  fraction: 0.5,
  message: "半分",
  ...over,
});

describe("python 進捗の橋", () => {
  it("持ち主の拡張機能の枠だけに、枠の側の鍵で押し込む", () => {
    const bridge = createPythonProgressBridge();
    const mine = vi.fn();
    const others = vi.fn();
    bridge.attach("com.example.a", mine);
    bridge.attach("com.example.b", others);
    bridge.publish(event());
    expect(mine).toHaveBeenCalledWith("python.progress", {
      key: "abcd1234",
      fraction: 0.5,
      message: "半分",
    });
    expect(others).not.toHaveBeenCalled();
  });

  it("鍵が持ち主の接頭辞と合わないイベントは捨てる", () => {
    const bridge = createPythonProgressBridge();
    const mine = vi.fn();
    bridge.attach("com.example.a", mine);
    bridge.publish(event({ request_key: "com.example.b#abcd1234" }));
    bridge.publish(event({ request_key: "no-prefix" }));
    expect(mine).not.toHaveBeenCalled();
  });

  it("null の割合・メッセージは省く。解除したら届かない", () => {
    const bridge = createPythonProgressBridge();
    const mine = vi.fn();
    const off = bridge.attach("com.example.a", mine);
    bridge.publish(event({ fraction: null, message: null }));
    expect(mine).toHaveBeenCalledWith("python.progress", { key: "abcd1234" });
    off();
    bridge.publish(event());
    expect(mine).toHaveBeenCalledTimes(1);
  });

  it("枠への押し込みの例外は、ほかの枠に影響させない", () => {
    const bridge = createPythonProgressBridge();
    const broken = vi.fn(() => {
      throw new Error("frame closed");
    });
    const healthy = vi.fn();
    bridge.attach("com.example.a", broken);
    bridge.attach("com.example.a", healthy);
    bridge.publish(event());
    expect(healthy).toHaveBeenCalledTimes(1);
  });
});
