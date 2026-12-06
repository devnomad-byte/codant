// Common finite inputs for the three S5 risk groups; no production or native IO executes here.
import assert from "node:assert/strict";
import * as path from "node:path";
import { workspaceRoot, dataRoot, projectRoot, userRoot } from "./skills-publishing-fs.mjs";
export const doc = (name, body = "SAFE_SKILL_BODY", implicit = false) =>
  `---\nname: ${name}\ndescription: Complete skill package\npolicy:\n  allow-implicit-invocation: ${implicit}\n---\n${body}`;
export const entries = (name, body, executable = true) => [
  { kind: "file", path: "SKILL.md", content: Buffer.from(doc(name, body)), executable: false },
  { kind: "directory", path: "assets" },
  {
    kind: "file",
    path: "assets/raw.bin",
    content: Buffer.from([0, 255, 1, 128]),
    executable: false,
  },
  { kind: "directory", path: "empty" },
  {
    kind: "file",
    path: "run.sh",
    content: Buffer.from("#!/bin/sh\nprintf SAFE_ONLY\n"),
    executable,
  },
];
export function place(h, root, value) {
  h.fs.directory(root);
  for (const entry of value) {
    const target = path.join(root, ...entry.path.split("/"));
    if (entry.kind === "directory") h.fs.directory(target);
    else h.fs.put(target, entry.content, entry.executable);
  }
  return root;
}
export const valueOf = (result) => JSON.parse(result.output);
export const call = (id, name, args) => ({ callId: id, name, arguments: JSON.stringify(args) });
export const tools = (history) =>
  history.filter(
    (m) => m.role === "tool" && ["inspect_skill_package", "publish_skill"].includes(m.name),
  );
export const packageValues = (request) => tools(request.messages).map((m) => JSON.parse(m.content));
export const latestPackage = (request) =>
  packageValues(request).findLast((value) => value.packageId !== undefined);
export function observer() {
  let revision = 0;
  return Object.freeze({
    revision() {
      return revision;
    },
    changed() {
      revision++;
    },
  });
}
export function readContext(h, current = () => {}) {
  return { owner: h.owner(), scope: {}, assertCurrent: current };
}
export function manager(h, name = "M", options = {}) {
  const id = name + "-agent",
    taskId = name + "-task",
    controller = h.controller();
  h.task(taskId, id, "Skill package operation", 1, options.extraTask);
  const holder = {
    config: { enabled: true, implicit: false, maxActive: 2, disabled: [], dataDirectory: dataRoot },
    scene: {},
  };
  const context = readContext(h, () => {
    controller.signal.throwIfAborted();
    h.bus.assertExecution(taskId, id, 1);
  });
  const packages = new h.packages.SkillPackageTools({
    workspaceRoot,
    projectRoot: workspaceRoot,
    dataDirectory: dataRoot,
    getConfig: () => holder.config,
    getScene: () => holder.scene,
    readContext: context,
  });
  const changed = options.observer ?? observer();
  const deps = {
    bus: h.bus,
    id,
    workspaceRoot,
    projectRoot: workspaceRoot,
    dataDirectory: dataRoot,
    packages,
    observer: changed,
    getConfig: () => holder.config,
    signal: controller.signal,
    approvalHandler: h.approval,
    authority: new h.authority.WorkerWriteAuthority(h.bus, id, controller.signal),
    proxyEnv: { HTTP_PROXY: "http://127.0.0.1:19001", HTTPS_PROXY: "http://127.0.0.1:19001" },
    bashPolicy: async () => ({
      checkArgv: () => ({ decision: "allowed", requiresApproval: true }),
    }),
    sandbox: () => h.deny("unselected sandbox"),
  };
  const captured = [];
  const run = (tool, input, mode = "auto", human = true) =>
    h.own(
      h.management.executeSkillPackageAction(
        deps,
        tool,
        JSON.stringify(input),
        taskId,
        1,
        mode,
        human,
        {
          capture(result) {
            assert.ok(captured.length < 64);
            captured.push(result);
          },
        },
      ),
    );
  const inspect = (source) => run("inspect_skill_package", { source });
  const publish = (packageId, scope = "project", expectedBundleVersion) =>
    run("publish_skill", {
      packageId,
      scope,
      operation: expectedBundleVersion === undefined ? "create" : "update",
      ...(expectedBundleVersion === undefined ? {} : { expectedBundleVersion }),
    });
  return {
    id,
    taskId,
    controller,
    holder,
    context,
    packages,
    changed,
    deps,
    captured,
    run,
    inspect,
    publish,
  };
}
export function hasCause(error, expected, seen = new Set()) {
  if (error === expected) return true;
  if (error === null || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  return (
    hasCause(error.cause, expected, seen) ||
    (Array.isArray(error.errors) && error.errors.some((item) => hasCause(item, expected, seen)))
  );
}
export async function settled(h, work) {
  let primary;
  try {
    return await work();
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    try {
      await h.close();
    } catch (closing) {
      if (primary !== undefined)
        throw new AggregateError(
          [primary, closing],
          "S5 assertion and original owner settlement failed",
          { cause: primary },
        );
      throw closing;
    }
  }
}
export { workspaceRoot, dataRoot, projectRoot, userRoot };
