// 画面の起動エラーを、アプリのログへ送る（モジュールではない、通常のスクリプト）。
// 画面のモジュールは、1 つでも構文エラーがあると、全部が実行される前に、読み込みごと失敗する。
// そのため、モジュールの中の仕組み（src/shell/dev/console-forward.ts）では拾えない。ここは、モジュールより先に動く。
// 送り先は、Tauri の IPC `report_frontend_error`（アプリ側が tracing の error で記録する）。
(() => {
  // 暴走して、ログを埋めないように、1 回の読み込みで 10 件まで。
  const MAX = 10;
  let sent = 0;
  const report = (kind, message) => {
    if (sent >= MAX) return;
    sent += 1;
    try {
      const internals = window.__TAURI_INTERNALS__;
      if (internals && typeof internals.invoke === "function") {
        const result = internals.invoke("report_frontend_error", {
          kind,
          message: String(message).slice(0, 1000),
        });
        if (result && typeof result.catch === "function") {
          result.catch(() => {});
        }
      }
    } catch {
      // 送れなくても、画面には影響させない。
    }
  };
  window.addEventListener("error", (e) => {
    report(
      "error",
      `${e.message || "error"} (${e.filename || ""}:${e.lineno || 0}:${e.colno || 0})`,
    );
  });
  window.addEventListener("unhandledrejection", (e) => {
    const reason = e.reason;
    report(
      "unhandledrejection",
      (reason && (reason.stack || reason.message)) || reason,
    );
  });
})();
