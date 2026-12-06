// New fixture writes only; historical buckets stay in place. No daemon, model or maintenance runs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("DDD12 S17: versioned project identity and retained historical memory", async (t) => {
  const packages = new URL("../../packages/", import.meta.url);
  const previousMemory = process.env.CODANT_MEMORY,
    previousDev = process.env.DEV,
    previousColor = process.env.NO_COLOR;
  delete process.env.CODANT_MEMORY;
  process.env.DEV = "false";
  process.env.NO_COLOR = "1";
  try {
    await t.test(
      "real Store/RPC/model tools isolate case-sensitive identities and preserve legacy cards",
      async () => {
        const { fixture } = await import("./fixtures/memory-controls-fixture-loader.mjs");
        const { MemoryStore, projectScope } = await import(
          new URL("core/src/memory/store.ts", packages)
        );
        const { handleMemoryRequest } = await import(new URL("api/src/memory-rpc.ts", packages));
        const { executeMemoryToolV2 } = await import(
          new URL("core/src/ant/memory-tools.ts", packages)
        );
        const directory = await mkdtemp(join(tmpdir(), "codant-ddd12-project-identity-"));
        fixture.root = directory;
        fixture.calls.length = 0;
        fixture.faults.clear();
        const store = new MemoryStore(directory),
          forbidden = [];
        for (const method of ["forget", "ratchet", "pruneByUsage", "resolveConflict"])
          store[method] = () => {
            forbidden.push(method);
            throw new Error("Maintenance is outside project identity fixtures");
          };
        const rpc = async (method, params) => {
          assert.ok(
            ["memory/save", "memory/catalog", "memory/list", "memory/show", "memory/read"].includes(
              method,
            ),
          );
          const replies = [],
            errors = [];
          await handleMemoryRequest(
            method,
            params,
            store,
            (result) => replies.push(result),
            (code, message) => errors.push({ code, message }),
            undefined,
            { id: "fixture", protocolVersion: "0.5" },
          );
          assert.deepEqual(errors, []);
          assert.equal(replies.length, 1);
          return replies[0];
        };
        try {
          // Logical paths only: no assumption about this host's case-sensitivity is required.
          const upper = join(directory, "Repo"),
            lower = join(directory, "repo");
          const upperScope = projectScope(upper),
            lowerScope = projectScope(lower);
          assert.notEqual(upperScope, lowerScope);
          for (const [cwd, scope] of [
            [upper, upperScope],
            [lower, lowerScope],
          ])
            assert.equal(
              scope,
              "v2-repo-" + createHash("sha256").update(resolve(cwd)).digest("hex"),
            );
          assert.equal(projectScope(join(upper, "nested", "..")), upperScope);
          const legacyScope =
            "repo-" +
            createHash("sha256").update(resolve(upper).toLowerCase()).digest("hex").slice(0, 8);
          assert.notEqual(legacyScope, upperScope);
          const legacy = await store.save({
            scope: legacyScope,
            type: "feedback",
            title: "LEGACY_ONLY",
            content: "identity marker: historical original🙂",
            manual: true,
          });
          const db = [...fixture.databases][0];
          db.prepare(
            "UPDATE cards SET strength = 7.25, usage_count = 19, last_used = 123456789, status = 'superseded', replaced_by = 'retained-peer' WHERE id = ?",
          ).run(legacy.id);
          const legacyRow = () =>
            db
              .prepare(
                "SELECT id, scope, path, strength, usage_count, last_used, status, replaced_by, manual FROM cards WHERE id = ?",
              )
              .get(legacy.id);
          const before = legacyRow(),
            originals = new Map();
          const audit = join(directory, "sessions");
          await mkdir(audit);
          for (const name of ["old.jsonl", "old.jsonl.arc"])
            await writeFile(
              join(audit, name),
              '{"role":"user","content":"original retained history"}\r\n',
              { flag: "wx" },
            );
          for (const path of [
            before.path,
            join(store.root, "projects", legacyScope, "MEMORY.md"),
            join(audit, "old.jsonl"),
            join(audit, "old.jsonl.arc"),
          ])
            originals.set(path, await readFile(path));
          const empty = await rpc("memory/catalog", { cwd: upper, scope: "project" });
          assert.deepEqual(empty, { data: [], currentScope: upperScope });
          const saved = [];
          for (const [title, cwd] of [
            ["UPPER_ONLY", upper],
            ["LOWER_ONLY", lower],
            ["USER_ONLY", undefined],
          ])
            saved.push(
              await rpc("memory/save", {
                title,
                text: "identity marker: " + title,
                ...(cwd ? { cwd } : {}),
              }),
            );
          assert.equal((await store.show(saved[2].id)).scope, "user");
          for (const [cwd, scope, own, other] of [
            [upper, upperScope, saved[0], "LOWER_ONLY"],
            [lower, lowerScope, saved[1], "UPPER_ONLY"],
          ]) {
            const catalog = await rpc("memory/catalog", { cwd, scope: "project" });
            assert.equal(catalog.currentScope, scope);
            assert.deepEqual(
              catalog.data.map((card) => card.id),
              [own.id],
            );
            const oldList = await rpc("memory/list", { cwd });
            assert.deepEqual(
              oldList.cards.map((card) => card.id),
              [own.id],
            );
            const outputs = [
              await store.summaryFor(cwd),
              await executeMemoryToolV2("memory_list", "{}", store, cwd),
              await executeMemoryToolV2("memory_search", '{"query":"identity"}', store, cwd),
            ];
            for (const output of outputs) {
              assert.ok(output.includes(own.title) && output.includes("USER_ONLY"));
              assert.ok(!output.includes(other) && !output.includes("LEGACY_ONLY"));
            }
          }
          const all = await rpc("memory/catalog", { scope: "all" });
          assert.deepEqual(
            new Set(all.data.map((card) => card.id)),
            new Set([legacy.id, ...saved.map((card) => card.id)]),
          );
          const oldShow = await rpc("memory/show", { id: legacy.id });
          const oldRead = await rpc("memory/read", { id: legacy.id, cursor: 0 });
          assert.equal(oldShow.id, legacy.id);
          assert.equal(oldShow.scope, legacyScope);
          assert.equal(oldShow.content, legacy.content);
          assert.equal(oldRead.metadata.id, legacy.id);
          assert.equal(oldRead.metadata.scope, legacyScope);
          assert.equal(oldRead.content, legacy.content);
          assert.equal(oldRead.nextCursor, undefined);
          assert.deepEqual(legacyRow(), before);
          for (const [path, bytes] of originals) assert.deepEqual(await readFile(path), bytes);
          assert.deepEqual(
            new Set(await readdir(join(store.root, "projects"))),
            new Set([legacyScope, upperScope, lowerScope]),
          );
          assert.deepEqual(forbidden, []);
        } finally {
          fixture.faults.clear();
          store.close();
          for (const db of fixture.databases) if (db.isOpen) db.close();
          fixture.databases.clear();
          t.diagnostic("Retained project identity fixture: " + directory);
        }
      },
    );

    await t.test(
      "actual View/Ink gives the legacy entry only for a successful empty project page",
      async () => {
        // Storage has settled before the existing render loader installs its core boundaries.
        const { renderAudit } = await import("./fixtures/session-feedback-render-loader.mjs");
        const tui = new URL("cli/src/tui/", packages);
        const { MemoryBrowser } = await import(new URL("memory-browser.ts", tui));
        const { memoryCatalogLines } = await import(new URL("memory-view.ts", tui));
        const { fitScreenModel, TuiView } = await import(new URL("view.tsx", tui));
        const { computeLayout } = await import(new URL("layout.ts", tui));
        const { Composer } = await import(new URL("composer.ts", tui));
        const { createElement } = await import("react");
        const { renderToString } = await import("ink");
        const { default: stringWidth } = await import("string-width");
        const directory = await mkdtemp(join(tmpdir(), "codant-ddd12-project-identity-frames-"));
        const currentScope = "v2-repo-" + "a".repeat(64);
        let respond = async ({ scope }) => ({
          data: [],
          currentScope: scope === "project" ? currentScope : scope,
        });
        const browser = new MemoryBrowser(
          {
            catalog: (params) => respond(params),
            read: async () => {
              throw new Error("Detail reads are outside the empty-state fixture");
            },
          },
          () => {},
        );
        const composer = new Composer();
        composer.insert("草稿保留");
        const frames = [];
        function frame(columns = 100, rows = 30) {
          const layout = computeLayout({ columns, rows, hasMessages: true });
          const model = fitScreenModel({
            layout,
            ascii: true,
            accent: undefined,
            brandFrame: 0,
            cwd: "fixture",
            version: "fixture",
            probe: { status: "ok", instanceId: "fixture" },
            daemon: {
              status: "connected",
              sessionId: "fixture",
              model: "fixture",
              permissionMode: "plan",
              busy: false,
              phase: undefined,
              contextRatio: undefined,
              reconnectAttempt: 0,
              elapsedMs: 0,
            },
            messages: [],
            messageScroll: 0,
            messageAnchor: undefined,
            draftLines: composer.visualLines(60).map((line) => ({ text: line.clusters.join("") })),
            cursorVisual: composer.cursorVisual(60),
            pasteMode: false,
            mentionPanel: undefined,
            approval: undefined,
            helpOpen: false,
            helpScroll: 0,
            statusOpen: false,
            contextOpen: false,
            compactCount: undefined,
            contextData: undefined,
            memoryOpen: true,
            memory: browser.state,
            sessionsOpen: false,
            history: undefined,
            sessionList: [],
            sessionCursor: 0,
            swarm: undefined,
            exitConfirm: false,
            screenReader: false,
          });
          assert.ok(model.lines.length <= rows - 1);
          for (const line of model.lines)
            assert.ok(stringWidth(line.map((segment) => segment.text).join("")) <= columns - 1);
          return renderToString(createElement(TuiView, { model }), { columns });
        }
        let release, pending;
        try {
          assert.ok(!frame().includes("/memory all"), "initial state is not a successful read");
          await browser.load("project");
          const project = frame();
          assert.ok(project.includes("/memory all") && project.includes("原文件保留"));
          assert.ok(project.includes("草稿保留"));
          frames.push(["project-empty", project]);
          const narrow = frame(52, 18);
          assert.ok(narrow.includes("/memory all"));
          frames.push(["project-narrow", narrow]);
          for (const budget of [0, 1, 2])
            assert.ok(memoryCatalogLines(browser.state, 24, budget).lines.length <= budget);
          const waiting = new Promise((done) => {
            release = done;
          });
          respond = () => waiting;
          pending = browser.load("project");
          assert.ok(frame().includes("读取中"));
          assert.ok(!frame().includes("/memory all"));
          release({ data: [], currentScope });
          await pending;
          respond = async () => {
            throw new Error("fixture read failed");
          };
          await browser.load("project");
          const failed = frame();
          assert.ok(failed.includes("fixture read failed") && !failed.includes("/memory all"));
          frames.push(["project-failed", failed]);
          respond = async ({ scope }) => ({ data: [], currentScope: scope });
          for (const scope of ["user", "all"]) {
            await browser.load(scope);
            assert.ok(!frame().includes("/memory all"));
          }
          respond = async () => ({ data: [], currentScope, nextCursor: "more" });
          await browser.load("project");
          assert.ok(!frame().includes("/memory all"), "a continued page is not an empty scope");
          for (const [name, content] of frames)
            await writeFile(join(directory, name + ".txt"), content, { flag: "wx" });
          assert.equal(renderAudit.terminalFallbacks, 0);
        } finally {
          browser.cancel();
          release?.({ data: [], currentScope });
          if (pending) await Promise.allSettled([pending]);
          t.diagnostic("Retained project identity frames: " + directory);
        }
      },
    );
  } finally {
    if (previousMemory === undefined) delete process.env.CODANT_MEMORY;
    else process.env.CODANT_MEMORY = previousMemory;
    if (previousDev === undefined) delete process.env.DEV;
    else process.env.DEV = previousDev;
    if (previousColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousColor;
  }
});
