// Fixed DDD13 metering/step/micro source fixture. Product IO remains finite RAM or DENY.
import assert from "node:assert/strict";
import { constants, readFileSync, realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

export function install(state) {
  const packages = new URL("../../../packages/", import.meta.url);
  const repo = new URL("../", packages);
  const key = Symbol.for("codant.ddd13.metering"),
    previous = globalThis[key];
  assert.equal(previous, undefined, "Original context fixture remains retained");
  const coreRequire = createRequire(new URL("core/package.json", packages));
  const cliRequire = createRequire(new URL("cli/package.json", packages));
  const ts = coreRequire("typescript");
  assert.equal(ts.version, "5.9.3");
  const expectedPackages = new Set([
    "@alcalzone/ansi-tokenize@0.3.1",
    "ansi-escapes@7.3.0",
    "ansi-regex@6.3.0",
    "ansi-styles@6.2.3",
    "auto-bind@5.0.1",
    "chalk@5.6.2",
    "cli-boxes@4.0.1",
    "cli-cursor@4.0.0",
    "cli-truncate@6.1.1",
    "code-excerpt@4.0.0",
    "convert-to-spaces@2.0.1",
    "environment@1.1.0",
    "es-toolkit@1.52.0",
    "escape-string-regexp@2.0.0",
    "get-east-asian-width@1.7.0",
    "indent-string@5.0.0",
    "ink@7.1.1",
    "is-fullwidth-code-point@5.1.0",
    "is-in-ci@2.0.0",
    "mimic-fn@2.1.0",
    "onetime@5.1.2",
    "patch-console@2.0.0",
    "react-reconciler@0.33.0",
    "react@19.3.0",
    "restore-cursor@4.0.0",
    "scheduler@0.27.0",
    "signal-exit@3.0.7",
    "slice-ansi@9.0.1",
    "stack-utils@2.0.6",
    "string-width@8.2.2",
    "strip-ansi@7.2.0",
    "tagged-tag@1.0.0",
    "terminal-size@4.0.1",
    "type-fest@5.10.0",
    "widest-line@6.0.0",
    "wrap-ansi@10.0.1",
    "ws@8.21.3",
    "yoga-layout@3.2.1",
    "zod@4.6.5",
  ]);
  const packageRoots = [],
    seen = new Set();
  const queue = [
    ["react", cliRequire],
    ["ink", cliRequire],
    ["string-width", cliRequire],
    ["zod", coreRequire],
  ];
  while (queue.length) {
    const [name, from] = queue.shift();
    let root;
    for (const parent of from.resolve.paths(name) ?? []) {
      if (!pathToFileURL(parent + "/").href.startsWith(repo.href)) continue;
      try {
        root = new URL("./", pathToFileURL(realpathSync(join(parent, name, "package.json"))));
        break;
      } catch (cause) {
        if (cause.code !== "ENOENT" && cause.code !== "ENOTDIR") throw cause;
      }
    }
    assert.ok(root, "Locked dependency missing: " + name);
    if (packageRoots.some((value) => value.href === root.href)) continue;
    const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
    assert.ok(expectedPackages.has(pkg.name + "@" + pkg.version));
    seen.add(pkg.name + "@" + pkg.version);
    packageRoots.push(root);
    for (const name of Object.keys(pkg.dependencies ?? {}))
      queue.push([name, createRequire(new URL("package.json", root))]);
  }
  assert.deepEqual([...seen].sort(), [...expectedPackages].sort());
  const externals = new Map([
    ["react", pathToFileURL(cliRequire.resolve("react")).href],
    ["react/jsx-runtime", pathToFileURL(cliRequire.resolve("react/jsx-runtime")).href],
    ["ink", pathToFileURL(cliRequire.resolve("ink")).href],
    ["string-width", pathToFileURL(cliRequire.resolve("string-width")).href],
    ["zod", pathToFileURL(coreRequire.resolve("zod")).href],
  ]);
  const aliases = new Map([
    [
      "@codant/core/desktop/grant-schema",
      new URL("core/src/desktop/grant-schema.ts", packages).href,
    ],
    [
      "@codant/core/memory-usage",
      new URL("core/src/context/memory-usage-schema.ts", packages).href,
    ],
    [
      "@codant/core/command-rules/schema",
      new URL("core/src/sandbox/command-rule-schema.ts", packages).href,
    ],
    [
      "@codant/core/session-model/schema",
      new URL("core/src/context/session-model-selection-schema.ts", packages).href,
    ],
    [
      "@codant/core/task-history",
      new URL("core/src/context/task-history-schema.ts", packages).href,
    ],
    ["@codant/core/task-change", new URL("core/src/context/task-change-schema.ts", packages).href],
    [
      "@codant/core/file-attachment",
      new URL("core/src/context/file-attachment-schema.ts", packages).href,
    ],
    ["@codant/core/model-request-log", new URL("core/src/model/request-log.ts", packages).href],
    [
      "@codant/core/history-attachment",
      new URL("core/src/context/history-attachment-schema.ts", packages).href,
    ],
    [
      "@codant/core/file-suggestion",
      new URL("core/src/context/file-suggestion-schema.ts", packages).href,
    ],
    [
      "@codant/core/workspace-diff",
      new URL("core/src/context/workspace-diff-schema.ts", packages).href,
    ],
    ["@codant/api/workspace-diff-stats", new URL("api/src/workspace-diff-stats.ts", packages).href],
  ]);
  const files = [
    "api/src/approval-notice-protocol.ts",
    "api/src/command-rule-protocol.ts",
    "api/src/daily-input-protocol.ts",
    "api/src/daily-protocol.ts",
    "api/src/desktop-protocol.ts",
    "api/src/exec-protocol.ts",
    "api/src/feature-protocol-registry.ts",
    "api/src/file-suggestion-protocol.ts",
    "api/src/history-attachment-protocol.ts",
    "api/src/hook-diagnostic-protocol.ts",
    "api/src/hunt-artifact-protocol.ts",
    "api/src/hunt-protocol.ts",
    "api/src/image-input-protocol.ts",
    "api/src/log-protocol.ts",
    "api/src/mcp-protocol.ts",
    "api/src/memory-usage-protocol.ts",
    "api/src/model-capacity-protocol.ts",
    "api/src/model-discovery-protocol.ts",
    "api/src/model-list-protocol.ts",
    "api/src/model-setup-protocol.ts",
    "api/src/network-protocol.ts",
    "api/src/permission-ceiling-protocol.ts",
    "api/src/protocol-initialization.ts",
    "api/src/protocol.ts",
    "api/src/sandbox-protocol.ts",
    "api/src/scheduler-protocol.ts",
    "api/src/session-control-rpc.ts",
    "api/src/session-event-protocol.ts",
    "api/src/session-history-protocol.ts",
    "api/src/session-input-protocol.ts",
    "api/src/session-model-protocol.ts",
    "api/src/session-plan-protocol.ts",
    "api/src/session-queue-protocol.ts",
    "api/src/session-send-rpc.ts",
    "api/src/session-usage-protocol.ts",
    "api/src/skills-protocol.ts",
    "api/src/submission-protocol.ts",
    "api/src/task-change-protocol.ts",
    "api/src/task-history-protocol.ts",
    "api/src/task-observe-protocol.ts",
    "api/src/task-plan-protocol.ts",
    "api/src/workspace-diff-protocol.ts",
    "api/src/workspace-diff-stats.ts",
    "cli/src/computer-command.ts",
    "cli/src/tui/approval.tsx",
    "cli/src/tui/brand.ts",
    "cli/src/tui/composer.ts",
    "cli/src/tui/computer-view.ts",
    "cli/src/tui/conversation-view.ts",
    "cli/src/tui/copy-view.ts",
    "cli/src/tui/draft-view.ts",
    "cli/src/tui/history-view.ts",
    "cli/src/tui/image-draft-view.ts",
    "cli/src/tui/layout.ts",
    "cli/src/tui/list-view.ts",
    "cli/src/tui/mcp-actions.ts",
    "cli/src/tui/mcp-view.ts",
    "cli/src/tui/memory-view.ts",
    "cli/src/tui/mention-view.ts",
    "cli/src/tui/model-setup-view.ts",
    "cli/src/tui/model-view.ts",
    "cli/src/tui/queue-view.ts",
    "cli/src/tui/relative-time.ts",
    "cli/src/tui/screen-text.ts",
    "cli/src/tui/skill-browser.ts",
    "cli/src/tui/skill-view.ts",
    "cli/src/tui/status-view.ts",
    "cli/src/tui/swarm-view.ts",
    "cli/src/tui/task-change-view.ts",
    "cli/src/tui/task-history-view.ts",
    "cli/src/tui/task-view.ts",
    "cli/src/tui/transcript.ts",
    "cli/src/tui/view.tsx",
    "cli/src/tui/workspace-diff-view.ts",
    "core/src/ant/caste.ts",
    "core/src/ant/collaboration.ts",
    "core/src/ant/context-budget.ts",
    "core/src/ant/delegate.ts",
    "core/src/ant/events.ts",
    "core/src/ant/execution-lease.ts",
    "core/src/ant/file-version.ts",
    "core/src/ant/history-model-source.ts",
    "core/src/ant/history-record.ts",
    "core/src/ant/history-source.ts",
    "core/src/ant/hook-action.ts",
    "core/src/ant/image-files.ts",
    "core/src/ant/interrupt.ts",
    "core/src/ant/lifecycle-hook-owner.ts",
    "core/src/ant/mailbox.ts",
    "core/src/ant/mcp-audit.ts",
    "core/src/ant/mcp-round.ts",
    "core/src/ant/microcompact.ts",
    "core/src/ant/model-step.ts",
    "core/src/ant/permission.ts",
    "core/src/ant/plan-audit.ts",
    "core/src/ant/read-boundary.ts",
    "core/src/ant/retained-context.ts",
    "core/src/ant/safe-command.ts",
    "core/src/ant/scout.ts",
    "core/src/ant/session-activity-access.ts",
    "core/src/ant/session-compaction-persistence.ts",
    "core/src/ant/session-compaction.ts",
    "core/src/ant/session-context.ts",
    "core/src/ant/session-exit.ts",
    "core/src/ant/session-file-history.ts",
    "core/src/ant/session-file-reader.ts",
    "core/src/ant/session-guidance-history.ts",
    "core/src/ant/session-guidance-reader.ts",
    "core/src/ant/session-guidance-recovery.ts",
    "core/src/ant/session-guidance.ts",
    "core/src/ant/session-headless.ts",
    "core/src/ant/session-history-identity.ts",
    "core/src/ant/session-history-persistence.ts",
    "core/src/ant/session-history-source.ts",
    "core/src/ant/session-init-owner.ts",
    "core/src/ant/session-init-tools.ts",
    "core/src/ant/session-lifecycle-hooks.ts",
    "core/src/ant/session-message.ts",
    "core/src/ant/session-model-context.ts",
    "core/src/ant/session-model-history.ts",
    "core/src/ant/session-model-selection.ts",
    "core/src/ant/session-operation-admission.ts",
    "core/src/ant/session-operations.ts",
    "core/src/ant/session-permission-modes.ts",
    "core/src/ant/session-residency.ts",
    "core/src/ant/session-start.ts",
    "core/src/ant/session-submissions.ts",
    "core/src/ant/session-turn-supervisor.ts",
    "core/src/ant/session-user-file-input.ts",
    "core/src/ant/session-user-files-consumer.ts",
    "core/src/ant/session.ts",
    "core/src/ant/task-context.ts",
    "core/src/ant/tool-read.ts",
    "core/src/ant/tool-step.ts",
    "core/src/ant/worker-desktop.ts",
    "core/src/ant/worker-execution-root.ts",
    "core/src/ant/worker-hook-execution.ts",
    "core/src/ant/worker-hook-payload.ts",
    "core/src/ant/worker-lifecycle-hooks.ts",
    "core/src/ant/worker-message.ts",
    "core/src/ant/worker-role.ts",
    "core/src/ant/worker-task.ts",
    "core/src/ant/worker-tool-invocation.ts",
    "core/src/ant/worker-turn-hooks.ts",
    "core/src/ant/worker-write-authority.ts",
    "core/src/ant/worker.ts",
    "core/src/ant/write-domain.ts",
    "core/src/bus/delegation-facts.ts",
    "core/src/bus/session-submission.ts",
    "core/src/bus/signals.ts",
    "core/src/bus/task-permission-ceiling.ts",
    "core/src/context/ant-mail-context.ts",
    "core/src/context/chat-reasoning-schema.ts",
    "core/src/context/collaboration-tool-schema.ts",
    "core/src/context/compaction-adoption-schema.ts",
    "core/src/context/estimate.ts",
    "core/src/context/file-attachment-schema.ts",
    "core/src/context/file-suggestion-schema.ts",
    "core/src/context/git-context.ts",
    "core/src/context/history-attachment-schema.ts",
    "core/src/context/history-segment-schema.ts",
    "core/src/context/history-view.ts",
    "core/src/context/image-reference-schema.ts",
    "core/src/context/mcp-context.ts",
    "core/src/context/memory-usage-schema.ts",
    "core/src/context/model-view-schema.ts",
    "core/src/context/native-search-schema.ts",
    "core/src/context/parallel-session-task.ts",
    "core/src/context/request-view.ts",
    "core/src/context/session-guidance-schema.ts",
    "core/src/context/session-model-selection-schema.ts",
    "core/src/context/skill-context.ts",
    "core/src/context/skill-package-context.ts",
    "core/src/context/task-change-schema.ts",
    "core/src/context/task-context-schema.ts",
    "core/src/context/task-history-schema.ts",
    "core/src/context/user-file-history.ts",
    "core/src/context/user-file-projection.ts",
    "core/src/context/user-file-status.ts",
    "core/src/context/user-file-view.ts",
    "core/src/context/workspace-diff-schema.ts",
    "core/src/context/write-domain-context.ts",
    "core/src/desktop/grant-schema.ts",
    "core/src/mcp/http-headers.ts",
    "core/src/mcp/protocol.ts",
    "core/src/mcp/redaction.ts",
    "core/src/mcp/request-error.ts",
    "core/src/mcp/result-view.ts",
    "core/src/mcp/user-config.ts",
    "core/src/memory/antibody-source.ts",
    "core/src/memory/compaction-trace.ts",
    "core/src/model/capacity-config.ts",
    "core/src/model/image-validation.ts",
    "core/src/model/image.ts",
    "core/src/model/model-endpoint.ts",
    "core/src/model/native-search.ts",
    "core/src/model/request-log.ts",
    "core/src/model/types.ts",
    "core/src/sandbox/command-rule-schema.ts",
  ];
  const allowed = new Set(files.map((name) => new URL(name, packages).href));
  const shared =
    'const s=globalThis[Symbol.for("codant.ddd13.metering")]; const deny=()=>{if(Array.isArray(s.denied))s.denied.push("unexpected IO/execution");else s.denied++;throw new Error("Outside context fixture");};';
  const replacements = {
    "core/src/bus/command-draft.ts": "export class BusStorageError extends Error {}",
    "core/src/model/client.ts": "export class ModelTargetChangedError extends Error {}",
    "core/src/ant/command-action.ts":
      shared +
      "export const commandScopeLocality=deny,executeCommandAction=deny,executeCommandActionResult=deny;",
    "core/src/ant/git-tools.ts":
      shared +
      "export const gitToolSpecs=()=>[],workspaceDiff=deny,isInGitRepo=deny,gitStatus=deny,gitDiff=deny,gitLog=deny,gitBlame=deny,executeGitTool=deny,isGitTool=()=>false;",
    "core/src/model/config.ts": "export async function loadProjectConfig(){return {castes:{}};}",
    "core/src/hooks.ts": shared + "export const hookEngine=()=>s.hooks;",
    "core/src/ant/context.ts":
      "export async function discoverProjectDoc(){return {content:'',files:[],truncated:false};}",
    "core/src/ant/tools.ts":
      shared +
      "export const scoutToolSpecs=()=>s.spec?[s.spec]:[],executeScoutTool=(name,args)=>s.tool?s.tool(name,args):deny();",
    "core/src/ant/worker-tool-specs.ts":
      shared +
      "export const workerToolSpecs=()=>s.spec?[s.spec]:[],taskTools=()=>s.spec?[s.spec]:[];",
    "core/src/ant/worker-tool-execution.ts":
      shared +
      "export class WorkerToolExecution { constructor(deps){this.deps=deps;} writeDomainContext(id){return this.deps.authority.modelContext(id);} executeHook=deny; executeWithHooksResult(name,args){return s.tool?s.tool(name,args):deny();} beginMailboxTurn=deny; }",
    "core/src/ant/memory-tools.ts":
      shared +
      "export const memoryToolSpecsV2=()=>[],memoryReadingEnabled=()=>false,executeMemoryToolV2=deny,searchWorkspaceMemory=deny;",
    "core/src/ant/git-info.ts":
      shared +
      "export const collectGitInfo=async(options)=>{options.assertCurrent?.();if(options.workspaceRoot!==s.directory)deny();options.assertCurrent?.();return undefined;},gitContextLine=deny;",
    "core/src/ant/git-read.ts": "export class GitReadError extends Error {}",
    "core/src/ant/worker-policy.ts":
      shared +
      "export const loadWorkerPolicyManager=async()=>({check:deny,loadRules:deny}),checkBashCommandPolicy=deny;",
    "core/src/sandbox/manager.ts":
      shared + "export class SandboxManager { constructor(){deny();} }",
    "core/src/skills/execution.ts":
      shared +
      "export class SkillExecution {async prepare(){return [];}current(){return true;}projectHistory(history){return history;}observeRequest(){}used(){return [];} }",
    "core/src/skills/skill-tools.ts":
      shared +
      "export const isSkillTool=()=>false;export class SkillTools {specs(){return [];}execute=deny;}",
    "core/src/skills/package-tools.ts":
      shared +
      "export const isSkillPackageTool=()=>false;export class SkillPackageTools {specs(){return [];}finishScene(){}execute=deny;}",
    "core/src/ant/session-history.ts":
      shared +
      "export const sessionsDir=()=>s.directory,listSavedSessions=deny,sweepExpiredSessions=deny;",
    "core/src/ant/history-catalog.ts":
      shared +
      "export const findSavedSessionFile=deny,latestSavedSessionFile=deny,readHistoryCatalog=deny;",
    "core/src/ant/session-history-access.ts":
      shared +
      "export class SessionHistoryAccess {hasActiveWork=false;listSaved=deny;historyCatalog=deny;open=deny;read=deny;close=deny;readPlan=deny;readUsage=deny;readTaskHistory=deny;usageContext=deny;async drain(){return [];}stop(){} }",
    "core/src/ant/session-file-suggestion-access.ts":
      shared +
      "export class SessionFileSuggestionAccess {hasActiveWork=false;workspaceDiffSupported=false;query=deny;release=deny;workspaceDiff=deny;releaseWorkspaceDiff=deny;async releaseAll(){}async drain(){return [];}stop(){} }",
    "core/src/ant/history-manager.ts":
      shared +
      "export const appendSessionHistory=(...args)=>s.append(...args),appendClosingSessionHistory=appendSessionHistory,appendSettledSessionHistory=appendSessionHistory; export const messageOfEnvelope=(item)=>item.message,envelope=(message)=>({message}),envelopesOf=(messages)=>messages.map(envelope),toModelMessages=(items)=>items.map(messageOfEnvelope),estimateHistoryTokens=deny,ensurePairing=deny,loadModelHistory=deny,appendCompactionAttempt=deny,appendModelViewReference=deny;",
    "core/src/ant/model-view.ts":
      shared +
      "export const saveModelView=deny;export class ModelViewFiles {hasUnconfirmedClose=false;hasUnconfirmedCloseFor(){return false;}open=deny;async confirmFailed(){}async drain(){return [];} }",
    "core/src/ant/session-history-writer.ts":
      shared +
      "export class SessionHistoryWriter {constructor(dir,id){this.dir=dir;this.sessionId=id;}hasUnconfirmedWork=false;append=deny;checkpoint=deny;readGuidance=deny;recover=deny;async drain(){}async hasPending(){return false;} }",
    "core/src/ant/compact-session.ts":
      shared + "export const summaryAsMessage=deny,runCompact=deny,snapshotSession=deny;",
    "core/src/ant/compact-enhanced.ts":
      shared + "export const executeCompact=deny,buildPostCompactReminders=deny;",
    "core/src/ant/image-session.ts":
      shared + "export const persistImage=deny,persistedText=deny,attachmentsDir=deny;",
    "core/src/ant/image-history.ts":
      shared +
      "export const storeUserImageMessage=async(message)=>message,hydrateImageMessages=async(messages)=>messages;",
    "core/src/ant/mcp-image-history.ts":
      shared + "export const storeMcpImageRefs=deny,projectMcpImageAudit=deny;",
    "core/src/ant/desktop-image-history.ts":
      shared +
      "export const attachDesktopReceipt=deny,storeDesktopImageRefs=deny,desktopImagesPrepared=()=>undefined,readDesktopEvidence=deny;",
    "core/src/ant/desktop-tools.ts":
      shared +
      "export const isDesktopTool=()=>false,desktopDiagnosticInput=deny,desktopDiagnosticResult=deny;",
    "core/src/ant/task-history-reader.ts":
      shared + "export class TaskHistoryReader {constructor(){deny();}}",
    "core/src/platform.ts":
      shared +
      'export const dataRoot=()=>s.directory,filesystemPathKey=(path)=>path.replaceAll("\\\\","/").toLowerCase();',
  };
  const virtual = new Map(
    Object.entries(replacements).map(([path, source], index) => [
      new URL(path, packages).href,
      { url: "codant:context:" + index, source },
    ]),
  );
  const sources = new Map([...virtual.values()].map(({ url, source }) => [url, source]));
  const fsSource =
    shared +
    "const check=(path)=>{if(path!==s.directory)deny();return path;}; const stat=(path)=>{check(path);return {dev:1n,ino:1n,mode:16832n,size:0n,isDirectory:()=>true,isSymbolicLink:()=>false};}; export const realpathSync=Object.assign(check,{native:check}),lstatSync=stat,statSync=stat,openSync=deny,readFileSync=deny,lstat=deny,realpath=Object.assign(deny,{native:deny});export default {realpathSync,lstatSync,statSync,openSync,readFileSync,lstat,realpath};";
  sources.set(
    "codant:context:fs",
    fsSource +
      "export const constants=" +
      JSON.stringify({ O_RDONLY: constants.O_RDONLY, O_NOFOLLOW: constants.O_NOFOLLOW }) +
      ";",
  );
  sources.set(
    "codant:context:fsp",
    shared +
      "export const open=deny,lstat=deny,stat=deny,realpath=deny,readdir=deny,readFile=deny,writeFile=deny,mkdir=deny,rename=deny,unlink=deny;export default {open,lstat,stat,realpath,readdir,readFile,writeFile,mkdir,rename,unlink};",
  );
  sources.set("codant:context:terminal", shared + "export default deny;");
  const forbidden = new Set([
    "node:child_process",
    "child_process",
    "node:net",
    "net",
    "node:tls",
    "tls",
    "node:http",
    "http",
    "node:https",
    "https",
    "node:sqlite",
    "koffi",
  ]);
  const oldFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  state.hooks = {
    enabled: false,
    entriesFor: () => [],
    matching: () => [],
    async emit() {},
    diagnose: () => {},
    snapshot: () => ({ unknown: 0 }),
  };
  state.loaded ??= new Set();
  globalThis[key] = state;
  // Locked Yoga uses its original embedded-memory base64 branch, never a data-URL fetch.
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: undefined,
  });
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL ?? "";
      if (sources.has(specifier)) return { url: specifier, shortCircuit: true };
      if (externals.has(specifier)) return { url: externals.get(specifier), shortCircuit: true };
      if (aliases.has(specifier)) return { url: aliases.get(specifier), shortCircuit: true };
      if (allowed.has(parent)) {
        if (specifier === "node:fs") return { url: "codant:context:fs", shortCircuit: true };
        if (specifier === "node:fs/promises")
          return { url: "codant:context:fsp", shortCircuit: true };
        if (forbidden.has(specifier)) throw new Error("Forbidden product import: " + specifier);
        if (specifier.startsWith(".")) {
          const url = new URL(specifier, parent).href.replace(/\.js$/u, ".ts");
          const replacement = virtual.get(url);
          if (replacement) return { url: replacement.url, shortCircuit: true };
          if (allowed.has(url)) return { url, shortCircuit: true };
          if (allowed.has(url + "x")) return { url: url + "x", shortCircuit: true };
        }
        if (!["node:path", "node:crypto", "node:string_decoder", "node:util"].includes(specifier))
          throw new Error("Unreviewed context import: " + specifier + " from " + parent);
      }
      if (packageRoots.some((root) => parent.startsWith(root.href))) {
        if (forbidden.has(specifier)) throw new Error("Forbidden rendering import: " + specifier);
        if (specifier === "terminal-size")
          return { url: "codant:context:terminal", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (sources.has(url))
        return { format: "module", source: sources.get(url), shortCircuit: true };
      if (!url.startsWith(packages.href)) return nextLoad(url, context);
      if (!allowed.has(url)) throw new Error("Unreviewed context source: " + url);
      state.loaded.add(url);
      const result = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        fileName: fileURLToPath(url),
        reportDiagnostics: true,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      assert.equal(
        result.diagnostics?.filter((d) => d.category === ts.DiagnosticCategory.Error).length ?? 0,
        0,
      );
      return { format: "module", source: result.outputText, shortCircuit: true };
    },
  });
  const busFor = () => {
    let lease,
      status = "pending";
    const task = {
      id: "fixture-task",
      rootTaskId: "fixture-task",
      status: "pending",
      acceptance: "Complete the fixture answer",
    };
    return {
      submit() {
        return task;
      },
      claim(id, agentId) {
        assert.equal(id, task.id);
        status = "running";
        task.status = status;
        return (lease = { agentId, generation: 1 });
      },
      assertExecution(id, agentId, generation) {
        assert.equal(id, task.id);
        assert.equal(agentId, lease.agentId);
        assert.equal(generation, lease.generation);
        assert.equal(status, "running");
      },
      renew(id, agentId, generation) {
        this.assertExecution(id, agentId, generation);
      },
      taskGet(id) {
        assert.equal(id, task.id);
        return { task, lease, execution: {} };
      },
      permissionCeilingForTask() {
        return undefined;
      },
      appendEvidence() {},
      complete() {
        status = "completed";
        task.status = status;
      },
      fail() {
        status = "failed";
        task.status = status;
      },
      cancel() {
        status = "cancelled";
        task.status = status;
      },
      requestCancel() {
        status = "cancelled";
        task.status = status;
      },
      state: () => ({ tasks: [task] }),
      executionSnapshot: () => ({ status, lease, execution: {} }),
    };
  };
  return {
    packages,
    hooks: state.hooks,
    busFor,
    restore() {
      if (state.failed) throw state.failed.cause;
      hook.deregister();
      Reflect.deleteProperty(globalThis, key);
      if (oldFetch) Object.defineProperty(globalThis, "fetch", oldFetch);
      else delete globalThis.fetch;
    },
  };
}
