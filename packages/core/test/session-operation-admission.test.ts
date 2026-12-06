import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionOperations } from "../src/ant/session-operations.js";
import { SessionOperationAdmission } from "../src/ant/session-operation-admission.js";
import type { SessionEntry } from "../src/ant/session-types.js";

const retained = new Set<{ cleanupCause: unknown }>();
beforeEach(() => {
  if (retained.size)
    throw new AggregateError(
      [...retained].map((owner) => owner.cleanupCause),
      "Original admission owner retained",
    );
});

function fixture(physicalCompletion?: () => Promise<unknown> | undefined) {
  const shutdown = new AbortController();
  // Only object identity is consumed here; lifecycle decisions are explicit RAM ports.
  const entry = {} as SessionEntry;
  const entries = new Map([["session", entry]]),
    exits = new Map<string, Promise<void>>();
  const state = {
    sealed: false,
    lifecycleCause: undefined as Error | undefined,
    legacyCause: undefined as Error | undefined,
    reenter: undefined as (() => void) | undefined,
    recover: undefined as
      ((entry: SessionEntry, assertCurrent: () => void) => Promise<void>) | undefined,
  };
  const failures: unknown[] = [],
    promises: Promise<unknown>[] = [];
  const operations = new SessionOperations(
    shutdown.signal,
    (cause) => failures.push(cause),
    physicalCompletion,
  );
  const recover = vi.fn(async (entry: SessionEntry, assertCurrent: () => void) => {
    assertCurrent();
    await state.recover?.(entry, assertCurrent);
    assertCurrent();
  });
  const legacy = vi.fn(() => {
    state.reenter?.();
    if (state.legacyCause !== undefined) throw state.legacyCause;
  });
  const admission = new SessionOperationAdmission(
    operations,
    {
      signal: shutdown.signal,
      entries,
      exits,
      closed: () => state.sealed,
      assertReady: () => {
        if (state.lifecycleCause !== undefined) throw state.lifecycleCause;
      },
      recover,
    },
    legacy,
  );
  const owner = {
    shutdown,
    entry,
    entries,
    exits,
    state,
    failures,
    promises,
    operations,
    admission,
    legacy,
    recover,
    business: vi.fn(() => "ran"),
    cleanupCause: undefined as unknown,
  };
  retained.add(owner);
  return owner;
}

async function close(owner: ReturnType<typeof fixture>): Promise<void> {
  try {
    owner.shutdown.abort(new Error("Admission fixture cleanup"));
    owner.operations.stopPending();
    await Promise.allSettled(owner.promises);
    const draining = owner.operations.drain();
    owner.promises.push(draining);
    await draining;
    expect(owner.operations.active).toBe(0);
    expect(owner.operations.hasQueued("session")).toBe(false);
    retained.delete(owner);
  } catch (cause) {
    owner.cleanupCause = cause;
    throw cause; // Do not release the original owner when settlement is unknown.
  }
}

describe("SessionOperationAdmission original-node guards", () => {
  it.each(["shutdown", "entry", "lifecycle", "legacy"] as const)(
    "rejects %s changed after registration and before business starts",
    async (kind) => {
      const owner = fixture();
      try {
        const original = owner.admission.admit("session", owner.business);
        owner.promises.push(original.result, original.done);
        expect(owner.operations.active).toBe(1);
        const cause = new Error("original " + kind);
        if (kind === "shutdown") owner.shutdown.abort(cause);
        if (kind === "entry") owner.entries.set("session", {} as SessionEntry);
        if (kind === "lifecycle") owner.state.lifecycleCause = cause;
        if (kind === "legacy") owner.state.legacyCause = cause;
        const observed = await original.result.then(
          () => undefined,
          (error: unknown) => error,
        );
        if (kind === "entry")
          expect(observed).toMatchObject({ message: "原受理会话归属已变化：session" });
        else expect(observed).toBe(cause);
        await original.done;
        expect(owner.failures).toEqual([observed]);
        expect(owner.business).not.toHaveBeenCalled();
        expect(owner.operations.active).toBe(0);
      } finally {
        await close(owner);
      }
    },
  );

  it("rejects exit reentered from the legacy guard before registering a node", async () => {
    const owner = fixture();
    try {
      owner.state.reenter = () => {
        const exiting = Promise.resolve();
        owner.promises.push(exiting);
        owner.exits.set("session", exiting); // RAM host lifecycle marker, not physical-close proof.
        owner.state.sealed = true;
      };
      expect(() => {
        const original = owner.admission.admit("session", owner.business);
        owner.promises.push(original.result, original.done);
      }).toThrow("会话正在退出");
      expect(owner.legacy).toHaveBeenCalledOnce();
      expect(owner.operations.active).toBe(0);
      expect(owner.operations.hasQueued("session")).toBe(false);
      expect(owner.business).not.toHaveBeenCalled();
      expect(owner.failures).toEqual([]);
    } finally {
      await close(owner);
    }
  });

  it("rejects fresh admit and restore after the original receiver was sealed", async () => {
    const owner = fixture();
    try {
      owner.state.sealed = true;
      expect(() => {
        const original = owner.admission.admit("session", owner.business);
        owner.promises.push(original.result, original.done);
      }).toThrow("接收者已封口");
      const restoring = owner.admission.restore("session", owner.business);
      owner.promises.push(restoring);
      await expect(restoring).rejects.toThrow("接收者已封口");
      expect(owner.legacy).not.toHaveBeenCalled();
      expect(owner.business).not.toHaveBeenCalled();
      expect(owner.operations.active).toBe(0);
      expect(owner.failures).toEqual([]);
    } finally {
      await close(owner);
    }
  });
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function track<T>(owner: ReturnType<typeof fixture>, promise: Promise<T>): Promise<T> {
  owner.promises.push(promise);
  void promise.catch(() => undefined);
  return promise; // Observe this original Promise; do not substitute another completion gate.
}

function completion(promise: Promise<unknown>) {
  const observed = { settled: false };
  void promise.then(
    () => {
      observed.settled = true;
    },
    () => {
      observed.settled = true;
    },
  );
  return observed;
}

async function withRecoveryOwner(
  physical: Promise<void>,
  body: (owner: ReturnType<typeof fixture>) => Promise<void>,
): Promise<void> {
  const owner = fixture(() => physical);
  // Identity-only RAM host contracts; this layer does not claim a real history writer or turn.
  owner.entry.session = {} as SessionEntry["session"];
  owner.entry.historyWriter = {} as NonNullable<SessionEntry["historyWriter"]>;
  let bodyFailed = false,
    bodyCause: unknown;
  try {
    await body(owner);
  } catch (cause) {
    bodyFailed = true;
    bodyCause = cause;
  }
  try {
    if (owner.operations.active !== 0 || owner.operations.hasQueued("session"))
      throw new Error(
        "Original recovery owner remains; no cleanup resolves its business/storage/physical gates",
      );
    await close(owner);
  } catch (cleanupCause) {
    owner.cleanupCause = cleanupCause;
    if (bodyFailed)
      throw new AggregateError(
        [bodyCause, cleanupCause],
        "Restore body and original cleanup failed",
        {
          cause: bodyCause,
        },
      );
    throw cleanupCause;
  }
  if (bodyFailed) throw bodyCause;
}

describe("WIKI048 restore recovery original owner", () => {
  it("WIKI048 restore recovery waits business and physical completion without replaying paused business", async () => {
    const business = gate(),
      started = gate(),
      physical = gate(),
      storage = gate(),
      recovering = gate(),
      confirmed = gate();
    await withRecoveryOwner(physical.promise, async (owner) => {
      const originalBusiness = vi.fn(async () => {
        started.resolve();
        await business.promise;
        return "original result";
      });
      const original = owner.operations.admit("session", originalBusiness);
      track(owner, original.result);
      track(owner, original.done);
      const originalDone = completion(original.done);
      await started.promise;
      const pausedBusiness = vi.fn(() => "must remain paused");
      const paused = owner.operations.admit("session", pausedBusiness, { paused: true });
      track(owner, paused.result);
      track(owner, paused.done);
      owner.state.recover = async (entry, assertCurrent) => {
        expect(entry).toBe(owner.entry);
        assertCurrent();
        recovering.resolve();
        await storage.promise;
        assertCurrent();
        confirmed.resolve();
      };
      const preflight = vi.fn((entry: SessionEntry, assertCurrent: () => void) => {
        expect(entry).toBe(owner.entry);
        assertCurrent();
      });
      const restoringBusiness = vi.fn(() => "restored");
      const restoring = track(
        owner,
        owner.admission.restore("session", restoringBusiness, preflight),
      );
      await Promise.resolve();
      expect(preflight).toHaveBeenCalledOnce();
      expect(owner.recover).not.toHaveBeenCalled();
      expect(restoringBusiness).not.toHaveBeenCalled();
      expect(originalDone.settled).toBe(false);
      business.resolve();
      await expect(original.result).resolves.toBe("original result");
      await recovering.promise;
      expect(originalDone.settled).toBe(false);
      expect(owner.recover).toHaveBeenCalledOnce();
      storage.resolve();
      await confirmed.promise;
      expect(originalDone.settled).toBe(false);
      expect(restoringBusiness).not.toHaveBeenCalled();
      expect(paused.state).toBe("paused");
      physical.resolve(); // Original RAM physical completion, separate from storage confirmation.
      await expect(restoring).resolves.toBe("restored");
      await original.done;
      expect(original.state).toBe("settled");
      expect(originalBusiness).toHaveBeenCalledOnce();
      expect(restoringBusiness).toHaveBeenCalledOnce();
      expect(pausedBusiness).not.toHaveBeenCalled();
      expect(paused.state).toBe("paused");
      const withdrawn = new Error("original paused input withdrawn by its owner");
      expect(paused.withdraw(withdrawn)).toBe(true);
      await expect(paused.result).rejects.toBe(withdrawn);
      await paused.done;
      await owner.operations.drain();
      expect(owner.failures).toEqual([]);
    });
  });

  it.each(["cwd", "entry", "session", "writer", "withdraw"] as const)(
    "WIKI048 restore recovery rejects %s preflight without poisoning healthy original completion",
    async (kind) => {
      const business = gate(),
        started = gate(),
        physical = gate(),
        preflight = gate();
      await withRecoveryOwner(physical.promise, async (owner) => {
        const originalBusiness = vi.fn(async () => {
          started.resolve();
          await business.promise;
        });
        const original = owner.operations.admit("session", originalBusiness);
        track(owner, original.result);
        track(owner, original.done);
        const originalDone = completion(original.done);
        await started.promise;
        const session = owner.entry.session,
          writer = owner.entry.historyWriter;
        if (writer === undefined) throw new Error("Original RAM writer identity missing");
        const cause = new Error("original wrong cwd");
        const restoringBusiness = vi.fn();
        const restoring = track(
          owner,
          owner.admission.restore("session", restoringBusiness, async () => {
            await preflight.promise;
            if (kind === "cwd") throw cause;
          }),
        );
        if (kind === "entry") owner.entries.set("session", {} as SessionEntry);
        if (kind === "session") owner.entry.session = {} as SessionEntry["session"];
        if (kind === "writer")
          owner.entry.historyWriter = {} as NonNullable<SessionEntry["historyWriter"]>;
        if (kind === "withdraw") owner.operations.stopPending();
        preflight.resolve();
        if (kind === "cwd") await expect(restoring).rejects.toBe(cause);
        else
          await expect(restoring).rejects.toThrow(
            kind === "withdraw" ? "原恢复控制已撤回" : "原恢复会话或历史owner已变化",
          );
        expect(owner.recover).not.toHaveBeenCalled();
        expect(restoringBusiness).not.toHaveBeenCalled();
        expect(originalDone.settled).toBe(false);
        // Rejoin original host identity; no recovery call or new storage confirmation is needed.
        owner.entries.set("session", owner.entry);
        owner.entry.session = session;
        owner.entry.historyWriter = writer;
        business.resolve();
        await original.result;
        physical.resolve();
        await original.done;
        await owner.operations.drain();
        expect(original.state).toBe("settled");
        expect(originalBusiness).toHaveBeenCalledOnce();
        expect(owner.recover).not.toHaveBeenCalled();
        expect(owner.failures).toEqual([]);
      });
    },
  );

  it.each(["storage", "physical"] as const)(
    "WIKI048 restore recovery retains original %s failure until explicit same-owner confirmation",
    async (kind) => {
      const physical = gate(),
        confirming = gate(),
        confirmed = gate();
      await withRecoveryOwner(physical.promise, async (owner) => {
        const originalBusiness = vi.fn(() => "original returned");
        const original = owner.operations.admit("session", originalBusiness);
        track(owner, original.result);
        track(owner, original.done);
        const originalDone = completion(original.done);
        await original.result;
        const cause = new Error("original " + kind + " failure");
        const failure =
          kind === "physical"
            ? new AggregateError([cause], "original physical settlement unconfirmed", { cause })
            : cause;
        owner.state.recover = async () => {
          throw failure;
        };
        const restoringBusiness = vi.fn(() => "restored after original confirmation");
        const failed = track(owner, owner.admission.restore("session", restoringBusiness));
        await expect(failed).rejects.toBe(failure);
        expect(original.state).toBe("blocked");
        expect(originalDone.settled).toBe(false);
        expect(owner.operations.hasQueued("session")).toBe(true);
        expect(restoringBusiness).not.toHaveBeenCalled();
        physical.resolve();
        await physical.promise;
        await Promise.resolve();
        expect(originalDone.settled).toBe(false); // Physical return alone cannot clear recoveryFailed.
        expect(original.state).toBe("blocked");
        owner.state.recover = async (entry, assertCurrent) => {
          expect(entry).toBe(owner.entry);
          assertCurrent();
          confirming.resolve();
          await confirmed.promise;
          assertCurrent();
        };
        const retry = track(owner, owner.admission.restore("session", restoringBusiness));
        await confirming.promise;
        expect(originalDone.settled).toBe(false);
        expect(restoringBusiness).not.toHaveBeenCalled();
        confirmed.resolve(); // Body explicitly confirms the original storage/settlement attempt.
        await expect(retry).resolves.toBe("restored after original confirmation");
        await original.done;
        await owner.operations.drain();
        expect(original.state).toBe("settled");
        expect(originalBusiness).toHaveBeenCalledOnce();
        expect(restoringBusiness).toHaveBeenCalledOnce();
        expect(owner.recover).toHaveBeenCalledTimes(2);
        expect(owner.failures).toEqual([]);
      });
    },
  );
});
