import { describe, expect, it } from "vitest";
import {
  checkDirectVersions,
  checkExtensionsPortSource,
  checkFrameRuntimeSource,
  checkMetadata,
  checkPreviewSource,
  checkProjectDataSource,
  checkTransferPortSource,
} from "./check-deps.mjs";

// 作り物の `cargo metadata` の出力を組み立てる。
function pkg(
  name,
  deps = [],
  manifestPath = name === "unnotator"
    ? "/r/src-tauri/Cargo.toml"
    : `/r/crates/${name}/Cargo.toml`,
) {
  return {
    id: name,
    name,
    manifest_path: manifestPath,
    // 文字列は名前だけ。`{ name, target }` は、ターゲット別の依存（`cfg(...)` の文字列）。
    dependencies: deps.map((d) =>
      typeof d === "string"
        ? { name: d, req: "*", target: null }
        : { req: "*", target: null, ...d },
    ),
  };
}

function metadata(packages, workspaceMembers = packages.map((p) => p.id)) {
  return { packages, workspace_members: workspaceMembers };
}

const good = [
  pkg("unnotator-core"),
  pkg("unnotator-extensions", ["unnotator-core"]),
  pkg("unnotator-worker", ["unnotator-core", "unnotator-extensions"]),
  pkg("unnotator", [
    "unnotator-core",
    "unnotator-extensions",
    "unnotator-worker",
    "tauri",
  ]),
  pkg("tauri"),
];

describe("checkMetadata", () => {
  it("許可された依存だけなら問題なし", () => {
    const members = [
      "unnotator-core",
      "unnotator-extensions",
      "unnotator-worker",
      "unnotator",
    ];
    expect(checkMetadata(metadata(good, members))).toEqual([]);
  });

  it("許可されない依存の辺を検出する", () => {
    const bad = good.map((p) =>
      p.name === "unnotator-core"
        ? pkg("unnotator-core", ["unnotator-worker"])
        : p,
    );
    const members = [
      "unnotator-core",
      "unnotator-extensions",
      "unnotator-worker",
      "unnotator",
    ];
    const problems = checkMetadata(metadata(bad, members));
    expect(problems.join("\n")).toContain("unnotator-core -> unnotator-worker");
  });

  it("crates/* が推移的に tauri に依存していたら検出する", () => {
    const bad = good.map((p) =>
      p.name === "unnotator-core" ? pkg("unnotator-core", ["helper"]) : p,
    );
    bad.push(pkg("helper", ["tauri-utils"]), pkg("tauri-utils"));
    const members = [
      "unnotator-core",
      "unnotator-extensions",
      "unnotator-worker",
      "unnotator",
    ];
    const problems = checkMetadata(metadata(bad, members));
    expect(problems.join("\n")).toContain("tauri-utils");
  });
});

describe("checkDirectVersions", () => {
  it("workspace = true と path だけなら問題なし", () => {
    const toml = [
      "[dependencies]",
      "serde = { workspace = true }",
      'unnotator-core = { path = "../core" }',
      "tracing.workspace = true",
      "[dev-dependencies]",
      "serde_json = { workspace = true }",
    ].join("\n");
    expect(checkDirectVersions("crates/x/Cargo.toml", toml)).toEqual([]);
  });

  it("版を直接書いた依存を検出する", () => {
    const toml = [
      "[dependencies]",
      'serde = "1.0"',
      'tokio = { version = "1", features = ["rt"] }',
    ].join("\n");
    const problems = checkDirectVersions("crates/x/Cargo.toml", toml);
    expect(problems.length).toBe(2);
    expect(problems.join("\n")).toContain("serde");
    expect(problems.join("\n")).toContain("tokio");
  });

  it("依存以外のセクションは見ない", () => {
    const toml = [
      "[package]",
      'version = "0.0.1"',
      "[lints]",
      "workspace = true",
    ].join("\n");
    expect(checkDirectVersions("crates/x/Cargo.toml", toml)).toEqual([]);
  });
});

describe("checkPreviewSource（src/preview/ はプロジェクトのデータを書かない）", () => {
  it("ipc の書き込み系の呼び出しを検出する", () => {
    const source = `import { commands } from "../ipc";\ncommands.applyCommand({});\ncommands.settingsSet("a", "b");`;
    const problems = checkPreviewSource("src/preview/x.ts", source);
    expect(problems.length).toBe(3);
  });

  it("許可は、型の import と、external.ts の openInDefaultApp だけ", () => {
    expect(
      checkPreviewSource(
        "src/preview/Preview.tsx",
        `import type { AssetRow } from "../ipc";`,
      ),
    ).toEqual([]);
    expect(
      checkPreviewSource(
        "src/preview/external.ts",
        `import { commands } from "../ipc";\nawait commands.openInDefaultApp(id);`,
      ),
    ).toEqual([]);
    expect(
      checkPreviewSource(
        "src/preview/external.ts",
        `import { commands } from "../ipc";\ncommands.undo();`,
      ).length,
    ).toBeGreaterThan(0);
  });

  it("external.ts 以外で commands を import したら、検出する", () => {
    expect(
      checkPreviewSource(
        "src/preview/Preview.tsx",
        `import { commands } from "../ipc";\ncommands.openInDefaultApp(id);`,
      ).length,
    ).toBeGreaterThan(0);
  });

  it("テストファイルは、検査しない", () => {
    expect(
      checkPreviewSource(
        "src/preview/Preview.test.tsx",
        `import { commands } from "../ipc";`,
      ),
    ).toEqual([]);
  });

  it("相対パスの深さが違っても、ipc の import を見つける", () => {
    expect(
      checkPreviewSource(
        "src/preview/sub/x.ts",
        `import { commands } from "../../ipc";`,
      ).length,
    ).toBeGreaterThan(0);
  });
});

describe("checkProjectDataSource（008: 画面は ipc を直接 import せず、project-data を通す）", () => {
  const value = `import { commands } from "../../ipc";\ncommands.labelsList();`;

  it("labels・properties・schema が ipc から値を import したら、検出する", () => {
    for (const dir of ["labels", "properties", "schema"]) {
      expect(
        checkProjectDataSource(`src/shell/${dir}/X.tsx`, value).length,
      ).toBeGreaterThan(0);
    }
  });

  it("型の import は、許す", () => {
    expect(
      checkProjectDataSource(
        "src/shell/labels/X.tsx",
        `import type { LabelRow } from "../../ipc";`,
      ),
    ).toEqual([]);
  });

  it("project-data は ipc を使える", () => {
    expect(
      checkProjectDataSource("src/shell/project-data/store.ts", value),
    ).toEqual([]);
  });

  it("テストファイルと、対象外のフォルダーは検査しない", () => {
    expect(
      checkProjectDataSource("src/shell/labels/X.test.tsx", value),
    ).toEqual([]);
    expect(checkProjectDataSource("src/shell/explorer/X.ts", value)).toEqual(
      [],
    );
  });
});

describe("checkExtensionsPortSource（011: 拡張機能の画面は ipc を直接 import せず、port.ts を通す）", () => {
  const value = `import { commands } from "../../ipc";\ncommands.pythonSetPolicy();`;

  it("extensions・trust・panel が ipc から値を import したら、検出する", () => {
    for (const dir of ["extensions", "trust", "panel"]) {
      expect(
        checkExtensionsPortSource(`src/shell/${dir}/X.tsx`, value).length,
      ).toBeGreaterThan(0);
    }
    expect(
      checkExtensionsPortSource("src/shell/trust/store.ts", value).length,
    ).toBeGreaterThan(0);
  });

  it("port.ts だけは、ipc を使える", () => {
    expect(
      checkExtensionsPortSource("src/shell/extensions/port.ts", value),
    ).toEqual([]);
  });

  it("型の import は、許す", () => {
    expect(
      checkExtensionsPortSource(
        "src/shell/panel/X.tsx",
        `import type { Foo } from "../../ipc";`,
      ),
    ).toEqual([]);
  });

  it("テストファイルと、対象外のフォルダーは検査しない", () => {
    expect(
      checkExtensionsPortSource("src/shell/trust/X.test.tsx", value),
    ).toEqual([]);
    expect(checkExtensionsPortSource("src/shell/explorer/X.ts", value)).toEqual(
      [],
    );
  });
});

describe("checkTransferPortSource（012: Backstage と取り込み・書き出しは ipc を直接 import せず、transfer/port.ts を通す）", () => {
  const value = `import { commands } from "../../ipc";\ncommands.exportStart();`;

  it("backstage・transfer が ipc から値を import したら、検出する", () => {
    for (const dir of ["backstage", "transfer"]) {
      expect(
        checkTransferPortSource(`src/shell/${dir}/X.tsx`, value).length,
      ).toBeGreaterThan(0);
    }
    expect(
      checkTransferPortSource("src/shell/transfer/runner.ts", value).length,
    ).toBeGreaterThan(0);
  });

  it("transfer/port.ts だけは、ipc を使える", () => {
    expect(
      checkTransferPortSource("src/shell/transfer/port.ts", value),
    ).toEqual([]);
    // backstage の port.ts は例外にならない
    expect(
      checkTransferPortSource("src/shell/backstage/port.ts", value).length,
    ).toBeGreaterThan(0);
  });

  it("型の import は、許す", () => {
    expect(
      checkTransferPortSource(
        "src/shell/backstage/X.tsx",
        `import type { Foo } from "../../ipc";`,
      ),
    ).toEqual([]);
  });

  it("テストファイルと、対象外のフォルダーは検査しない", () => {
    expect(
      checkTransferPortSource("src/shell/transfer/X.test.tsx", value),
    ).toEqual([]);
    expect(checkTransferPortSource("src/shell/explorer/X.ts", value)).toEqual(
      [],
    );
  });
});

describe("checkFrameRuntimeSource", () => {
  it("本体の TS を import すると報告する", () => {
    const file = "packages/frame-runtime/src/a.ts";
    expect(
      checkFrameRuntimeSource(
        file,
        'import { x } from "../../../src/host/channel";',
      ),
    ).toHaveLength(1);
  });
  it("枠の中だけの import は通す", () => {
    const file = "packages/frame-runtime/src/a.ts";
    expect(checkFrameRuntimeSource(file, 'import { x } from "./b";')).toEqual(
      [],
    );
  });
});

describe("checkMetadata（010: Python ワーカー）", () => {
  const withWorker = (deps) => [
    pkg("unnotator-core"),
    pkg("unnotator-extensions", ["unnotator-core"]),
    pkg("unnotator-worker", [
      "unnotator-core",
      "unnotator-extensions",
      ...deps,
    ]),
    pkg("tokio"),
    pkg("libc"),
    pkg("windows-sys"),
  ];
  const members = [
    "unnotator-core",
    "unnotator-extensions",
    "unnotator-worker",
  ];
  const run = (deps) => checkMetadata(metadata(withWorker(deps), members));

  it("libc・windows-sys がターゲット別なら問題なし", () => {
    expect(
      run([
        { name: "libc", target: "cfg(unix)" },
        { name: "windows-sys", target: "cfg(windows)" },
      ]),
    ).toEqual([]);
  });

  it("libc・windows-sys がすべてのターゲットに入る書き方は報告する", () => {
    const problems = run(["libc", "windows-sys"]);
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toContain("libc");
    expect(problems.join("\n")).toContain("windows-sys");
    expect(problems.join("\n")).toContain("ターゲット別");
  });

  it("非同期の実行基盤（tokio など）を直接の依存にすると報告する", () => {
    for (const name of ["tokio", "async-std", "smol"]) {
      const problems = checkMetadata(
        metadata([...withWorker([name]), pkg(name)], members),
      );
      expect(problems.join("\n")).toContain(name);
    }
  });

  it("ワーカー以外の crate は、この規則の対象ではない", () => {
    const members = [pkg("unnotator-core", ["tokio"]), pkg("tokio")];
    expect(checkMetadata(metadata(members, ["unnotator-core"]))).toEqual([]);
  });
});
