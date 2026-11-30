// サイドバー「拡張機能」で選ばれた拡張機能（問題の行からの移動などで外から選ぶ。FR-023）。
// 同じ拡張機能をもう一度選んでも、変化として伝わるように、毎回新しい値にする。
import { type Accessor, createSignal } from "solid-js";

export type ExtensionSelected = { id: string; seq: number };

export type ExtensionSelection = {
  /** 最後に選ばれたもの。まだ無ければ null。 */
  current: Accessor<ExtensionSelected | null>;
  select(id: string): void;
  clear(): void;
};

export function createExtensionSelection(): ExtensionSelection {
  const [current, setCurrent] = createSignal<ExtensionSelected | null>(null);
  let seq = 0;
  return {
    current,
    select(id) {
      seq += 1;
      setCurrent({ id, seq });
    },
    clear() {
      setCurrent(null);
    },
  };
}
