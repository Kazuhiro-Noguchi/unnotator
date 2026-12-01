// Python ワーカーの進捗（Rust の `PythonProgressEvent`）を、要求の持ち主の拡張機能の枠へ届ける。
// 要求の鍵は `<拡張機能 ID>#<枠が付けた鍵>`。持ち主の接頭辞が合わないものは捨てる
// （別の拡張機能の進捗は、届かない）。枠は、自分の鍵の進捗だけを受ける。

export interface PythonProgressEvent {
  ext_id: string;
  request_key: string;
  fraction?: number | null;
  message?: string | null;
}

export type FrameEmit = (key: string, value: unknown) => void;

export interface PythonProgressBridge {
  /** 拡張機能の枠への押し込みを結ぶ。解除する関数を返す。 */
  attach(extId: string, emit: FrameEmit): () => void;
  /** Rust のイベントを、持ち主の枠へ届ける。 */
  publish(event: PythonProgressEvent): void;
}

export function createPythonProgressBridge(): PythonProgressBridge {
  const frames = new Set<{ extId: string; emit: FrameEmit }>();
  return {
    attach(extId, emit) {
      const target = { extId, emit };
      frames.add(target);
      return () => void frames.delete(target);
    },
    publish(event) {
      const prefix = `${event.ext_id}#`;
      if (!event.request_key.startsWith(prefix)) return;
      const key = event.request_key.slice(prefix.length);
      const value: { key: string; fraction?: number; message?: string } = {
        key,
      };
      if (typeof event.fraction === "number") value.fraction = event.fraction;
      if (typeof event.message === "string") value.message = event.message;
      for (const target of [...frames]) {
        if (target.extId !== event.ext_id) continue;
        try {
          target.emit("python.progress", value);
        } catch {
          // 枠への押し込みの失敗は、ほかの枠に影響させない。
        }
      }
    },
  };
}
