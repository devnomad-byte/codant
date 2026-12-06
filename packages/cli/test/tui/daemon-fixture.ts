import { afterEach, expect } from "vitest";
import { createUnsupportedMcpFacade } from "../../../../scripts/test/fixtures/mcp-unsupported-facade.mjs";
import { createUnsupportedSkillsPorts } from "../../../../scripts/test/fixtures/skills-unsupported-ports.mjs";
import type { DaemonHook } from "../../src/tui/daemon-types.js";
import { TuiQueueSubmissions } from "../../src/tui/queue-submissions.js";
import { RamOutbox } from "./ram-outbox.js";

// Preserve unexpected MCP attempts even if a UI catch consumes their rejection.
const mcpFailures: Error[] = [];
const skillsFailures: Error[] = [];
const computerFailures: Error[] = [];
const ruleFailures: Error[] = [];
const portFailures: Error[] = [];
const unavailable = (label: string): never => {
  const error = new Error("offline fixture: " + label + " unavailable");
  portFailures.push(error);
  throw error;
};
const unavailableAsync = (label: string) => async (): Promise<never> => unavailable(label);
// Stable disconnected identities are read by Root effects; no operation gains a capability.
const inputQueue: DaemonHook["inputQueue"] = {
  state: { phase: "disconnected" },
  supported: false,
  capture: () => unavailable("inputQueue.capture"),
  check: unavailableAsync("inputQueue.check"),
  refresh: unavailableAsync("inputQueue.refresh"),
  nextPage: unavailableAsync("inputQueue.nextPage"),
  claim: unavailableAsync("inputQueue.claim"),
};
const workspaceDiff: DaemonHook["workspaceDiff"] = {
  owner: {},
  sessionId: undefined,
  supported: false,
  isCurrent: () => false,
  query: unavailableAsync("workspaceDiff.query"),
};
const fileSuggestions: DaemonHook["fileSuggestions"] = {
  owner: {},
  supported: false,
  isCurrent: () => false,
  query: unavailableAsync("fileSuggestions.query"),
};
const durableInputs = new Proxy(new TuiQueueSubmissions(new RamOutbox()), {
  get(target, property, receiver) {
    const value: unknown = Reflect.get(target, property, receiver);
    return typeof value === "function"
      ? () => unavailable("durableInputs." + String(property))
      : value;
  },
});
const unavailableRule = async (): Promise<never> => {
  const error = new Error("offline fixture: command rules unavailable");
  ruleFailures.push(error);
  throw error;
};
const unsupportedSkills = createUnsupportedSkillsPorts((label) => {
  const error = new Error("offline fixture: " + label);
  skillsFailures.push(error);
  throw error;
});
const unsupportedMcp = createUnsupportedMcpFacade((label) => {
  const error = new Error("offline fixture: " + label);
  mcpFailures.push(error);
  throw error;
});
afterEach(() => {
  expect(portFailures).toEqual([]);
  expect(mcpFailures).toEqual([]);
  expect(skillsFailures.splice(0)).toEqual([]);
  expect(computerFailures.splice(0)).toEqual([]);
  expect(ruleFailures.splice(0)).toEqual([]);
});

/** Complete offline boundary for lifecycle tests; never opens a socket. */
export function offlineDaemon(): DaemonHook {
  return {
    state: {
      status: "disconnected",
      sessionId: undefined,
      model: undefined,
      permissionMode: "confirm",
      busy: false,
      phase: undefined,
      contextRatio: undefined,
      reconnectAttempt: 0,
      elapsedMs: 0,
      usageTotals: { input: 0, output: 0, turns: 0 },
    },
    approval: undefined,
    inputQueue,
    durableInputs,
    workspaceDiff,
    fileSuggestions,
    rules: { list: unavailableRule, revoke: unavailableRule },
    computer: {
      state: { phase: "idle" },
      command: async () => {
        const error = new Error("offline fixture: computer unavailable");
        computerFailures.push(error);
        throw error;
      },
      submission: () => undefined,
      handedOff: () => undefined,
      close: async () => undefined,
    },
    submit: async () => undefined,
    submitParallel: async () => undefined,
    skills: unsupportedSkills.skills,
    submitSkill: unsupportedSkills.submitSkill,
    scheduler: {
      status: async () => {
        throw new Error("offline fixture: scheduler unavailable");
      },
      inspect: async () => ({
        status: "unsupported",
        source: "unavailable",
        reason: "offline fixture",
        observedAt: 0,
      }),
      evidence: async () => ({
        status: "unsupported",
        source: "unavailable",
        reason: "offline fixture",
        observedAt: 0,
      }),
    },
    respondApproval: () => undefined,
    showUsage: unavailableAsync("showUsage"),
    capacityCommand: unavailableAsync("capacityCommand"),
    interruptTurn: unavailableAsync("interruptTurn"),
    antMessage: unavailableAsync("antMessage"),
    networkStatus: unavailableAsync("networkStatus"),
    sandbox: {
      status: unavailableAsync("sandbox.status"),
      resources: unavailableAsync("sandbox.resources"),
    },
    history: {
      catalog: unavailableAsync("history.catalog"),
      capture: () => unavailable("history.capture"),
    },
    compactNow: async () => undefined,
    contextBreakdown: async () => undefined,
    memorySave: async () => undefined,
    memorySet: unavailableAsync("memorySet"),
    memory: {
      usage: unavailableAsync("memory.usage"),
      catalog: async () => ({ data: [], currentScope: "fixture-project" }),
      read: async () => null,
    },
    memoryForget: async () => false,
    memoryRollback: async () => undefined,
    skillsList: async () => [],
    skillsToggle: async () => false,
    mcpStatus: async () => [],
    mcp: unsupportedMcp,
    resumeSession: async () => false,
    newSession: async () => undefined,
    listSessions: async () => [],
    setMode: async () => undefined,
    refresh: async () => undefined,
    exitSession: async () => undefined,
    noteKeystroke: () => undefined,
    swarm: { ants: [], tasks: [], pheromones: [], seq: 0, loaded: false },
    refreshSwarm: async () => undefined,
  };
}
