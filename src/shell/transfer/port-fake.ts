// 書き出し・取り込みの port のテスト用の偽の実装（本番のコードからは使わない）。

import type { TransferLockEvent, TransferPort, Unlisten } from "./port";

export type PortCall = { name: string; args: unknown[] };

export type FakeTransferPort = {
  port: TransferPort;
  /** 呼び出しの記録（関数名と引数。購読は含めない）。 */
  calls: PortCall[];
  /** `onLock` の購読者へ、編集の抑止の変化を送る。 */
  emit(event: TransferLockEvent): void;
};

const DEFAULTS = {
  resolveScope: async () => ({ asset_ids: [], truncated: false }),
  typeCounts: async () => [],
  exportOpen: async () => ({ session: "exp-1" }),
  exportWriteFile: async () => {},
  exportFinish: async () => ({ files: 0, bytes: 0 }),
  exportAbort: async () => {},
  importStageBegin: async () => ({ stage: "stage-1" }),
  importStageAppend: async () => ({ staged: 0 }),
  importStageAbort: async () => {},
  importClose: async () => {},
  importAssetsAttach: async () => {},
} satisfies Partial<TransferPort>;

const CALL_NAMES = [
  "resolveScope",
  "typeCounts",
  "exportOpen",
  "exportWriteFile",
  "exportFinish",
  "exportAbort",
  "importStageBegin",
  "importStageAppend",
  "importStageCommit",
  "importStageAbort",
  "importOpen",
  "importReadFile",
  "importClose",
  "importAssetsAttach",
  "importAssetsFinish",
] as const;

/**
 * 呼び出しを記録し、`overrides` で応答を差し込める偽の port。
 * 既定の応答は空の結果。中身が要るもの（確定・取り込みの入力）は、`overrides` で差し込む（無ければ拒否する）。
 */
export function createFakeTransferPort(
  overrides: Partial<TransferPort> = {},
): FakeTransferPort {
  const calls: PortCall[] = [];
  const handlers = new Set<(event: TransferLockEvent) => void>();
  const defaults: Partial<TransferPort> = DEFAULTS;
  const table: Record<string, unknown> = { ...defaults, ...overrides };

  const port: Record<string, unknown> = {};
  for (const name of CALL_NAMES) {
    port[name] = (...args: unknown[]): Promise<unknown> => {
      calls.push({ name, args });
      const impl = table[name];
      if (typeof impl !== "function") {
        return Promise.reject(new Error(`${name}: no fake response`));
      }
      return Promise.resolve(impl(...args));
    };
  }
  port.onLock = (handler: (event: TransferLockEvent) => void): Unlisten => {
    handlers.add(handler);
    return () => void handlers.delete(handler);
  };

  return {
    port: port as TransferPort,
    calls,
    emit(event) {
      for (const handler of handlers) handler(event);
    },
  };
}
