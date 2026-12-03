import { describe, expect, it } from "vitest";
import { currentLanguage, t } from "../i18n";
import type { StatusItem } from "../shell/types";
import { bindLoadingStatus, LOADING_STATUS_KEY } from "./loading-status";

function setup() {
  let loading = false;
  const listeners = new Set<() => void>();
  const items = new Map<string, StatusItem>();
  const host = {
    loading: () => loading,
    onDidChangeLoading(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  const status = {
    setItem(item: StatusItem | null, key: { source: string; id: string }) {
      const k = `${key.source}/${key.id}`;
      if (item === null) items.delete(k);
      else items.set(k, item);
    },
  };
  return {
    host,
    status,
    items,
    listeners,
    set(value: boolean) {
      loading = value;
      for (const listener of [...listeners]) listener();
    },
  };
}
const KEY = `${LOADING_STATUS_KEY.source}/${LOADING_STATUS_KEY.id}`;

describe("読み込み中の表示（ステータスバー）", () => {
  it("読み込みの最中だけ、左に「拡張機能を読み込んでいます」が出て、終わると消える", () => {
    const s = setup();
    bindLoadingStatus({ host: s.host, status: s.status });
    expect(s.items.has(KEY)).toBe(false);
    s.set(true);
    const item = s.items.get(KEY);
    expect(item?.alignment).toBe("left");
    expect(item?.text).toBe(t("extensions.loading", currentLanguage()));
    expect(item?.command).toBeUndefined();
    s.set(false);
    expect(s.items.has(KEY)).toBe(false);
  });

  it("結んだ時点ですでに読み込み中なら、すぐ出る。解除すると、消えて購読も外れる", () => {
    const s = setup();
    s.set(true);
    const off = bindLoadingStatus({ host: s.host, status: s.status });
    expect(s.items.has(KEY)).toBe(true);
    off();
    expect(s.items.has(KEY)).toBe(false);
    expect(s.listeners.size).toBe(0);
  });

  it("文言は日本語と英語の両方にある", () => {
    expect(t("extensions.loading", "ja")).toBe("拡張機能を読み込んでいます");
    expect(t("extensions.loading", "en")).toBe("Loading extensions");
  });
});
