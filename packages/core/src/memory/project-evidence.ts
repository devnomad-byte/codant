import type { NeutralMessage } from "../model/types.js";
import { projectMemoryScopes } from "./project-scope.js";

export type MemoryScopeObservation = (
  current: string,
  used: readonly (string | undefined)[],
) => void;

const terminalProofs = new WeakMap<
  NeutralMessage,
  { readonly owner: object; readonly scope: string }
>();

/** One original worker turn. A later successful lookup cannot erase earlier uncertainty. */
export class ProjectMemoryEvidence {
  #eligible = true;
  #finished: NeutralMessage | undefined;

  private constructor(
    private readonly workspaceRoot: string,
    private readonly scope: string,
  ) {}

  static begin(workspaceRoot: string): ProjectMemoryEvidence | undefined {
    const [scope, legacy] = projectMemoryScopes(workspaceRoot);
    return legacy === undefined ? undefined : new ProjectMemoryEvidence(workspaceRoot, scope);
  }

  readonly observe: MemoryScopeObservation = (current, used) => {
    if (current !== this.scope || used.some((scope) => scope !== this.scope && scope !== "user"))
      this.disqualify();
  };

  disqualify(): void {
    this.#eligible = false;
  }

  finish(message: NeutralMessage | undefined): void {
    if (this.#eligible && message?.role === "assistant") this.#finished = message;
  }

  confirmedScope(): string | undefined {
    return this.#eligible && projectMemoryScopes(this.workspaceRoot)[0] === this.scope
      ? this.scope
      : undefined;
  }

  confirm(message: NeutralMessage, owner: object): void {
    if (this.#finished !== message) return;
    const scope = this.confirmedScope();
    if (scope !== undefined) terminalProofs.set(message, { owner, scope });
  }
}

export function sharedMemoryProofOf(message: NeutralMessage, owner: object): string | undefined {
  const proof = terminalProofs.get(message);
  return proof?.owner === owner ? proof.scope : undefined;
}

export async function readObservedMemorySummary(
  memory:
    | { summaryFor(root: string, observe?: MemoryScopeObservation): Promise<string | undefined> }
    | undefined,
  root: string,
  evidence?: ProjectMemoryEvidence,
): Promise<string | undefined> {
  if (evidence === undefined) return memory?.summaryFor(root);
  let observed = false;
  try {
    return await memory?.summaryFor(root, (current, used) => {
      observed = true;
      evidence.observe(current, used);
    });
  } finally {
    if (!observed) evidence.disqualify();
  }
}
