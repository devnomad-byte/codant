import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { WriteScopeRegistry } from "../src/ant/write-scope.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";

const root = resolve("unused-scope-fixture");
function fixture() {
  const scope = new WriteScopeRegistry();
  const authority = new WorkerWriteAuthority(
    new PheromoneBus(new FakeClock()),
    "worker",
    undefined,
    scope,
  );
  return { scope, authority };
}
describe("actual tool scope acquisition keeps all live ownership", () => {
  it("blocks a workspace-wide command when another task already holds a file", () => {
    const { scope, authority } = fixture();
    scope.acquire("first", 1, root, ["one.txt"]);
    expect(authority.scopeGate("second", 1, root, [], true)).toContain("所有权冲突");
    expect(scope.snapshot().map((entry) => entry.taskId)).toEqual(["first"]);
  });
  it("retains a task's earlier files after a later tool acquires more files", () => {
    const { scope, authority } = fixture();
    authority.scopeGate("first", 1, root, ["one.txt"], false);
    authority.scopeGate("first", 1, root, ["two.txt"], false);
    expect(scope.check(root, ["one.txt"], "second")?.taskId).toBe("first");
    expect(scope.check(root, ["two.txt"], "second")?.taskId).toBe("first");
  });
  it("keeps a wildcard until release even when the same task later writes one file", () => {
    const { scope, authority } = fixture();
    authority.scopeGate("first", 1, root, [], true);
    authority.scopeGate("first", 1, root, ["one.txt"], false);
    expect(scope.check(root, ["unrelated.txt"], "second")?.taskId).toBe("first");
    scope.release("first");
    expect(scope.check(root, ["unrelated.txt"], "second")).toBeUndefined();
  });
  it("allows a task to expand its own scope and keeps generation replacement semantics", () => {
    const { scope, authority } = fixture();
    scope.acquire("first", 1, root, ["old.txt"]);
    expect(authority.scopeGate("first", 1, root, [], true)).toBeUndefined();
    expect(scope.snapshot()[0]?.wildcard).toBe(true);
    scope.acquire("first", 2, root, ["new.txt"]);
    expect(scope.check(root, ["old.txt"], "second")).toBeUndefined();
    expect(scope.check(root, ["new.txt"], "second")?.taskId).toBe("first");
  });
});
