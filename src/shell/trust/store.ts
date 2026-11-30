// プロジェクトの信頼のストア（011 T058。data-model.md の 3.1、research.md の R2・R3）。
// 信頼していないプロジェクトを開くときは、プロジェクトのデータが拡張機能に届く前に制限をかける。
// Python の起動方針（`python_set_policy`）を呼ぶのは、このファイルの `setPolicy` だけ（store.test.ts が検査する）。

import type { ExtensionsPort } from "../extensions/port";

/** `none`: プロジェクトを開いていない。`unrestricted`: 導入ゼロで、聞かない・制限しない。 */
export type TrustPhase =
  | "none"
  | "unrestricted"
  | "undecided"
  | "chosen"
  | "trusted";

export type TrustState = {
  phase: TrustPhase;
  /** 開いているフォルダ（`none` のとき null）。 */
  folder: string | null;
  /** 選択のダイアログを出しているか。 */
  asking: boolean;
  /** 制限のために止めた起動の件数（拡張機能 ID ごと）。 */
  blocked: ReadonlyMap<string, number>;
};

/** 制限中か（`restricted` は派生）。 */
export function isRestricted(state: TrustState): boolean {
  return state.phase === "undecided" || state.phase === "chosen";
}

/** `ExtensionHost` のうち、信頼が使う部分。 */
export type TrustHost = {
  setRestricted(on: boolean): void;
  /** 起動済みの拡張機能をすべて止める。 */
  deactivateAll(): Promise<void>;
  trigger(event: string): Promise<void>;
  blockedCounts(): ReadonlyMap<string, number>;
  onDidChangeBlocked(listener: () => void): { dispose(): void };
};

export type TrustPort = Pick<
  ExtensionsPort,
  "trustStatus" | "trustSet" | "pythonSetPolicy" | "onExtensionsChanged"
>;

export type TrustErrorKind = "status" | "record" | "policy";

export type TrustStoreOptions = {
  port: TrustPort;
  host: TrustHost;
  /** 失敗の知らせ。`status`: 記録を読めない。`record`: 記録を書けない。`policy`: Python の方針を変えられない。 */
  onError?: (error: unknown, kind: TrustErrorKind) => void;
};

export type TrustStore = {
  state(): TrustState;
  subscribe(listener: () => void): () => void;
  /**
   * プロジェクトを開く前に呼ぶ。信頼を判定し、制限が要るなら先に入る。
   * 制限の準備に失敗したら（Python の方針が入らなかったとき）、門は入れたうえで投げる。
   */
  beforeOpen(folder: string): Promise<void>;
  /** 信頼する。記録が書けなければ false で、制限のまま。 */
  trust(): Promise<boolean>;
  /** 選択を閉じる（制限モードで開く）。 */
  dismiss(): void;
  /** 制限中に、選択を開き直す。 */
  openChooser(): void;
  /** 信頼の記録を消す。開いているフォルダなら、すぐ制限に入る。 */
  revoke(folder: string): Promise<void>;
  /** プロジェクトを閉じる。制限を解く。 */
  close(): Promise<void>;
  /** プロジェクトを閉じたときの通知（ジョブの一覧を空にするため）。 */
  onClosed(listener: () => void): () => void;
  dispose(): void;
};

export function createTrustStore(options: TrustStoreOptions): TrustStore {
  const { port, host } = options;
  let state: TrustState = {
    phase: "none",
    folder: null,
    asking: false,
    blocked: new Map(),
  };
  const listeners = new Set<() => void>();
  const closedListeners = new Set<() => void>();
  /** Python の方針が「全面拒否」で残っているか（解除に失敗したときに、次に解き直す）。 */
  let policyDenied = false;
  /** 開く・閉じるの世代。待っている間に変わったら、古い結果を捨てる。 */
  let generation = 0;

  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  const set = (patch: Partial<TrustState>) => {
    state = { ...state, ...patch };
    emit();
  };
  const report = (error: unknown, kind: TrustErrorKind) =>
    options.onError?.(error, kind);

  const blockedSub = host.onDidChangeBlocked(() =>
    set({ blocked: new Map(host.blockedCounts()) }),
  );

  /** Python の起動方針を変える唯一の場所。 */
  async function setPolicy(denyAll: boolean): Promise<void> {
    await port.pythonSetPolicy(denyAll);
    policyDenied = denyAll;
  }

  /** 制限に入る: Python の方針 → 門 → 起動済みを止める。失敗しても門は入れ、最後に投げる。 */
  async function enterRestriction(): Promise<void> {
    let failure: { error: unknown } | null = null;
    try {
      await setPolicy(true);
    } catch (error) {
      failure = { error };
      report(error, "policy");
    }
    host.setRestricted(true);
    try {
      await host.deactivateAll();
    } catch (error) {
      report(error, "policy");
    }
    if (failure) throw failure.error;
  }

  /** 制限を解く: Python の方針 → 門。 */
  async function leaveRestriction(): Promise<void> {
    await setPolicy(false);
    host.setRestricted(false);
  }

  /** 制限が要らない状態へ。前に入れた方針が残っていれば、先に解く。 */
  async function ensureFree(): Promise<void> {
    if (policyDenied) await leaveRestriction();
  }

  async function judge(folder: string, myGeneration: number): Promise<void> {
    let status: { trusted: boolean; installed_count: number } | null = null;
    try {
      status = await port.trustStatus(folder);
    } catch (error) {
      // 記録が読めない: 制限のまま聞く（data-model 3.1）。
      report(error, "status");
    }
    if (myGeneration !== generation) return;
    if (status !== null && status.installed_count === 0) {
      await ensureFree();
      if (myGeneration === generation) {
        set({ phase: "unrestricted", folder, asking: false });
      }
      return;
    }
    if (status?.trusted === true) {
      await ensureFree();
      if (myGeneration === generation) {
        set({ phase: "trusted", folder, asking: false });
      }
      return;
    }
    set({ phase: "undecided", folder, asking: true });
    await enterRestriction();
  }

  const changedSub = port.onExtensionsChanged(() => {
    // 導入ゼロで開いたあと、初めて導入されたとき、その場で聞く。
    if (state.phase !== "unrestricted" || state.folder === null) return;
    const folder = state.folder;
    const mine = ++generation;
    void judge(folder, mine).catch((error: unknown) => report(error, "policy"));
  });

  async function enterAfterRevoke(): Promise<void> {
    set({ phase: "chosen", asking: false });
    await enterRestriction();
  }

  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    async beforeOpen(folder) {
      const mine = ++generation;
      set({ phase: "none", folder: null, asking: false });
      await judge(folder, mine);
    },

    async trust() {
      const folder = state.folder;
      if (!isRestricted(state) || folder === null) return false;
      try {
        await port.trustSet(folder, true);
      } catch (error) {
        report(error, "record");
        return false;
      }
      try {
        await leaveRestriction();
      } catch (error) {
        report(error, "policy");
        return false;
      }
      set({ phase: "trusted", asking: false });
      await host.trigger("onStartup");
      return true;
    },

    dismiss() {
      if (state.phase === "undecided") set({ phase: "chosen", asking: false });
      else if (state.asking) set({ asking: false });
    },

    openChooser() {
      if (isRestricted(state) && !state.asking) set({ asking: true });
    },

    async revoke(folder) {
      await port.trustSet(folder, false);
      if (state.phase !== "trusted" || state.folder === null) return;
      // 開いているフォルダの記録が消えたかは、Rust の判定で確かめる（パスの正規化は Rust が持つ）。
      const status = await port.trustStatus(state.folder);
      if (!status.trusted) await enterAfterRevoke();
    },

    async close() {
      ++generation;
      set({ phase: "none", folder: null, asking: false });
      let failure: { error: unknown } | null = null;
      try {
        await setPolicy(false);
      } catch (error) {
        failure = { error };
      }
      host.setRestricted(false);
      for (const listener of [...closedListeners]) listener();
      if (failure) report(failure.error, "policy");
    },

    onClosed(listener) {
      closedListeners.add(listener);
      return () => void closedListeners.delete(listener);
    },

    dispose() {
      blockedSub.dispose();
      changedSub();
      listeners.clear();
      closedListeners.clear();
    },
  };
}
