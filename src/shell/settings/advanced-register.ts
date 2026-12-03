// 「詳細設定」ページの登録（JSX を含まない。登録簿のテストが Node で読めるように分ける）。
import type { JSX } from "solid-js";
import type { SettingsPages } from "./pages";

/** 「詳細設定」ページを、設定画面の一般カテゴリの下に足す。 */
export function registerAdvancedPage(options: {
  pages: Pick<SettingsPages, "addPage">;
  render: () => JSX.Element;
}): void {
  options.pages.addPage({
    id: "advanced",
    category: "general",
    title: { key: "settings.advanced.title" },
    order: 90,
    render: options.render,
    source: "core",
  });
}
