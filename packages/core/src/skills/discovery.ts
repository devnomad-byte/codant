import { join } from "node:path";

import { ToolReadFailure } from "../ant/tool-read.js";
import { dataRoot } from "../platform.js";
import { builtinSkills } from "./builtin.js";
import { SCOPE_PRECEDENCE, projectSkillsDir, userSkillsDir } from "./model.js";
import type { SkillRecord, SkillScope } from "./model.js";
import { parseSkillDocument } from "./parser.js";
import {
  assertSkillRead,
  readSkillDocument,
  readSkillNames,
  SkillReadError,
  SkillReadInterruption,
} from "./read.js";
import type { SkillReadContext } from "./read.js";
import { readSkillPublications } from "./publication-state.js";

export interface SkillDiagnostic {
  readonly scope: SkillScope;
  readonly phase: "enumerate" | "metadata" | "coverage";
  readonly code: string;
  readonly path: string;
  readonly name?: string;
}

export interface DiscoveryResult {
  readonly skills: readonly SkillRecord[];
  readonly all: readonly SkillRecord[];
  readonly skipped: number;
  readonly diagnostics: readonly SkillDiagnostic[];
  readonly complete: boolean;
  readonly namespaces: readonly { scope: SkillScope; enumerated: boolean }[];
}

/** Compatibility adapter: every request reads current facts; no mutable cache remains. */
export function invalidateSkillCache(): void {}

function diagnosticCode(error: unknown): string {
  if (error instanceof SkillReadError) return error.code;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return "missing";
  if (code === "EACCES" || code === "EPERM") return "permission";
  return "io";
}

export async function discoverSkills(
  workspaceRoot: string,
  options: {
    enabled: boolean;
    disabled?: readonly string[];
    dataDirectory?: string;
    readContext?: SkillReadContext;
  } = { enabled: true },
): Promise<DiscoveryResult> {
  const empty: DiscoveryResult = {
    skills: [],
    all: [],
    skipped: 0,
    diagnostics: [],
    complete: true,
    namespaces: [],
  };
  if (!options.enabled) return empty;
  const context = options.readContext;
  if (context === undefined) throw new SkillReadError("read-owner-required");
  const scopes: {
    scope: "project" | "user";
    root: string;
    anchor: string;
    enumerated: boolean;
    blocked: Set<string>;
    publicationComplete: boolean;
    publicationBlocked: Set<string>;
  }[] = [
    {
      scope: "project",
      root: projectSkillsDir(workspaceRoot),
      anchor: workspaceRoot,
      enumerated: false,
      blocked: new Set(),
      publicationComplete: true,
      publicationBlocked: new Set(),
    },
    {
      scope: "user",
      root: userSkillsDir(options.dataDirectory),
      anchor: dataRoot(options.dataDirectory),
      enumerated: false,
      blocked: new Set(),
      publicationComplete: true,
      publicationBlocked: new Set(),
    },
  ];
  const all: SkillRecord[] = [];
  const diagnostics: SkillDiagnostic[] = [];
  const budget = { remainingBytes: 4 * 1024 * 1024 };
  let skipped = 0;
  try {
    for (const scope of scopes) {
      assertSkillRead(context);
      const publication = await readSkillPublications(scope.root, scope.anchor, context, budget);
      scope.publicationComplete = publication.complete;
      scope.publicationBlocked = publication.blocked;
      for (const name of publication.blocked) {
        scope.blocked.add(name);
        diagnostics.push({
          scope: scope.scope,
          phase: "metadata",
          code: "publication-unconfirmed",
          path: join(scope.root, name),
          name,
        });
      }
      if (!publication.complete)
        diagnostics.push({
          scope: scope.scope,
          phase: "coverage",
          code: "publication-state-incomplete",
          path: scope.root,
        });
      let names: string[];
      try {
        const scanned = await readSkillNames(scope.root, scope.anchor, context);
        scope.enumerated = scanned.enumerated && publication.complete;
        names = scanned.names;
        if (!scanned.enumerated)
          diagnostics.push({
            scope: scope.scope,
            phase: "enumerate",
            code: "incomplete",
            path: scope.root,
          });
      } catch (error) {
        if (error instanceof ToolReadFailure || error instanceof SkillReadInterruption) throw error;
        const code = diagnosticCode(error);
        scope.enumerated = code === "missing" && publication.complete;
        if (code !== "missing")
          diagnostics.push({
            scope: scope.scope,
            phase: "enumerate",
            code,
            path: scope.root,
          });
        continue;
      }
      for (const name of names) {
        const path = join(scope.root, name, "SKILL.md");
        scope.blocked.add(name);
        try {
          const file = await readSkillDocument(path, scope.anchor, context, budget, true);
          const parsed = parseSkillDocument(file.text);
          if (!parsed.ok || parsed.value.name !== name) {
            skipped++;
            diagnostics.push({
              scope: scope.scope,
              phase: "metadata",
              code: parsed.ok ? "name-mismatch" : parsed.issue.code,
              path,
              name,
            });
            continue;
          }
          const { body: _body, ...metadata } = parsed.value;
          all.push({
            ...metadata,
            name,
            bodyPath: path,
            scope: scope.scope,
            source: file.source,
          });
          if (!scope.publicationBlocked.has(name)) scope.blocked.delete(name);
        } catch (error) {
          if (error instanceof ToolReadFailure || error instanceof SkillReadInterruption)
            throw error;
          skipped++;
          diagnostics.push({
            scope: scope.scope,
            phase: "metadata",
            code: diagnosticCode(error),
            path,
            name,
          });
        }
      }
    }
    all.push(...builtinSkills());
    all.sort((left, right) =>
      left.name < right.name
        ? -1
        : left.name > right.name
          ? 1
          : SCOPE_PRECEDENCE[right.scope] - SCOPE_PRECEDENCE[left.scope],
    );
    const effective = new Map<string, SkillRecord>();
    for (const skill of all) {
      const uncertain = scopes.some(
        (scope) =>
          (scope.scope === skill.scope &&
            (!scope.publicationComplete || scope.publicationBlocked.has(skill.name))) ||
          (SCOPE_PRECEDENCE[scope.scope] > SCOPE_PRECEDENCE[skill.scope] &&
            (!scope.enumerated || scope.blocked.has(skill.name))),
      );
      if (uncertain) {
        diagnostics.push({
          scope: skill.scope,
          phase: "coverage",
          code: "override-unconfirmed",
          path: skill.bodyPath,
          name: skill.name,
        });
      } else if (!effective.has(skill.name)) effective.set(skill.name, skill);
    }
    assertSkillRead(context);
    const disabled = new Set(options.disabled ?? []);
    return {
      skills: [...effective.values()].filter((skill) => !disabled.has(skill.name)),
      all,
      skipped,
      diagnostics,
      complete: diagnostics.length === 0,
      namespaces: [
        ...scopes.map(({ scope, enumerated }) => ({ scope, enumerated })),
        { scope: "builtin", enumerated: true },
      ],
    };
  } catch (error) {
    if (error instanceof SkillReadInterruption) throw error.cause;
    throw error;
  }
}
