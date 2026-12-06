// Actual extension setup and HTML; VS Code and the unrelated host controller are in-memory ports.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const context = createContext({ Buffer, URL, AggregateError });
const source = (name) => {
  const url = new URL(`../../packages/vscode/src/${name}.ts`, import.meta.url);
  return new SourceTextModule(
    ts.transpileModule(readFileSync(url, "utf8"), {
      fileName: url.pathname,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    }).outputText,
    { context, identifier: url.href },
  );
};
const port = (values) =>
  new SyntheticModule(
    Object.keys(values),
    function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    },
    { context },
  );

test("every published IDE page has CSP before scripts are enabled", async () => {
  let provider;
  const disposable = { dispose() {} };
  const status = { text: "", show() {}, ...disposable };
  const vscode = {
    StatusBarAlignment: { Left: 1 },
    Uri: { joinPath: (base, ...parts) => ({ toString: () => [base, ...parts].join("/") }) },
    window: {
      createStatusBarItem: () => status,
      registerWebviewViewProvider: (_id, value) => {
        provider = value;
        return disposable;
      },
    },
    commands: { registerCommand: () => disposable },
    workspace: {
      getConfiguration: () => ({ get: () => false }),
      onDidGrantWorkspaceTrust: () => disposable,
      onDidChangeWorkspaceFolders: () => disposable,
    },
  };
  class Host {
    scene = { attachView: () => "view-id", snapshot: {} };
    receive() {}
    close() {}
  }
  class Images {
    close() {}
  }
  const extension = source("extension"),
    html = source("panel-html");
  const modules = new Map([
    ["vscode", port(vscode)],
    ["node:crypto", port({ randomBytes })],
    ["node:path", port(path)],
    ["node:fs/promises", port({ realpath: () => assert.fail("unexpected filesystem access") })],
    ["./panel-host-controller.js", port({ PanelHostController: Host })],
    ["./panel-image-inputs.js", port({ PanelImageInputs: Images })],
    [
      "./panel-command.js",
      port({ parsePanelCommand: () => assert.fail("unexpected webview message") }),
    ],
    ["./panel-snapshot-publisher.js", source("panel-snapshot-publisher")],
    ["./workspace-path.js", source("workspace-path")],
    ["./panel-html.js", html],
  ]);
  await extension.link((name) => {
    assert.ok(modules.has(name), `Unexpected import: ${name}`);
    return modules.get(name);
  });
  await extension.evaluate();
  extension.namespace.activate({ extensionUri: "fixture", subscriptions: [] });
  assert.ok(provider);

  const updates = [];
  let currentHtml = "",
    listener;
  const view = {
    webview: {
      cspSource: "https://fixture.invalid",
      asWebviewUri: (uri) => uri,
      onDidReceiveMessage: (handler) => {
        listener = handler;
        return disposable;
      },
      set html(value) {
        assert.ok(listener, "message listener must be installed before any page");
        currentHtml = value;
        updates.push({ kind: "html", value });
      },
      set options(value) {
        updates.push({ kind: "options", value, html: currentHtml });
      },
    },
    onDidChangeVisibility: () => disposable,
    onDidDispose: () => disposable,
  };
  provider.resolveWebviewView(view);
  assert.deepEqual(
    updates.map(({ kind }) => kind),
    ["html", "options", "html"],
  );
  assert.match(updates[0].value, /http-equiv="Content-Security-Policy"/u);
  assert.match(updates[0].value, /default-src 'none'/u);
  assert.doesNotMatch(updates[0].value, /<script\b/iu);
  assert.equal(updates[1].html, updates[0].value);
  assert.equal(updates[1].value.enableScripts, true);
  assert.equal(updates[1].value.localResourceRoots.length, 1);
  assert.equal(updates[1].value.localResourceRoots[0].toString(), "fixture/dist");
  assert.match(updates[2].value, /default-src 'none'/u);
  assert.match(updates[2].value, /script-src 'nonce-[0-9a-f]{32}'/u);
  assert.match(updates[2].value, /data-view-id="view-id"/u);
});

test("workspace selection and diff containment compare directory names exactly", async () => {
  for (const [paths, root] of [
    [path.win32, "D:\\Work\\Notes"],
    [path.posix, "/Work/Notes"],
  ]) {
    const module = source("workspace-path");
    await module.link((name) => {
      assert.equal(name, "node:path");
      return port(paths);
    });
    await module.evaluate();
    const matches = module.namespace.matchesWorkspacePath;
    const child = paths.join(root, "src", "main.ts");
    const sibling = root.replace("Notes", "notes");
    assert.equal(matches(root, root + paths.sep, "exact"), true);
    assert.equal(matches(root, sibling, "exact"), false);
    assert.equal(matches(root, child, "exact"), false);
    assert.equal(matches(root, child, "within"), true);
    assert.equal(matches(root, paths.join(sibling, "main.ts"), "within"), false);
    assert.equal(matches(root, root + "Archive", "within"), false);
    assert.equal(matches(paths.parse(root).root, child, "within"), true);
    assert.equal(matches("", child, "within"), false);
    if (paths === path.win32) {
      assert.equal(matches(root, "d:/Work/Notes", "exact"), true);
      assert.equal(matches(root, "\\Work\\Notes", "exact"), false);
    }
  }
});
