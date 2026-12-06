// Fixed public leaves from source-pinned barrels. Bodies remain original; no runtime fallback.
import assert from "node:assert/strict";

const selections = new Map([
  [
    "packages/api/src/protocol.ts",
    [
      "ATTACH_PROTOCOL_VERSION",
      "DAILY_PROTOCOL_VERSION",
      "EXEC_PROTOCOL_VERSION",
      "HISTORY_PROTOCOL_VERSION",
      "HUNT_PROTOCOL_VERSION",
      "IMAGE_PROTOCOL_VERSION",
      "MCP_PROTOCOL_VERSION",
      "MEMORY_PROTOCOL_VERSION",
      "NETWORK_PROTOCOL_VERSION",
      "PROTOCOL_VERSION",
      "SCHEDULER_PROTOCOL_VERSION",
      "SHUTDOWN_PROTOCOL_VERSION",
      "SKILLS_PROTOCOL_VERSION",
      "busStateParamsSchema",
      "busSubscribeParamsSchema",
      "busSubscribeResponseSchema",
      "initializeResponseSchema",
      "initializeV10ResponseSchema",
      "initializeV11ResponseSchema",
      "initializeV12ResponseSchema",
      "initializeV13ResponseSchema",
      "initializeV2ResponseSchema",
      "initializeV3ResponseSchema",
      "initializeV4ResponseSchema",
      "initializeV5ResponseSchema",
      "initializeV6ResponseSchema",
      "initializeV7ResponseSchema",
      "initializeV8ResponseSchema",
      "initializeV9ResponseSchema",
      "mcpStatusParamsSchema",
      "memoryCatalogParamsSchema",
      "memoryCatalogResponseSchema",
      "memoryForgetParamsSchema",
      "memoryListParamsSchema",
      "memoryReadParamsSchema",
      "memoryReadResponseSchema",
      "memoryRollbackParamsSchema",
      "memorySaveParamsSchema",
      "memorySetParamsSchema",
      "memorySetResponseSchema",
      "memoryShowParamsSchema",
      "pingParamsSchema",
      "requestSchema",
      "sessionAttachParamsSchema",
      "sessionAttachResponseSchema",
      "sessionCatalogParamsSchema",
      "sessionCatalogResponseSchema",
      "sessionEventV13NotificationSchema",
      "sessionExitParamsSchema",
      "sessionHistoryCloseParamsSchema",
      "sessionHistoryCloseResponseSchema",
      "sessionHistoryOpenParamsSchema",
      "sessionHistoryOpenResponseSchema",
      "sessionHistoryReadParamsSchema",
      "sessionHistoryReadResponseSchema",
      "sessionRefreshParamsSchema",
      "sessionResumeV4ParamsSchema",
      "sessionSendParamsSchema",
      "sessionStartParamsSchema",
      "sessionStateNotificationSchema",
      "sessionTaskAcceptedNotificationSchema",
      "shutdownParamsSchema",
      "skillsListResponseSchema",
      "swarmInterruptParamsSchema",
      "swarmMessageParamsSchema",
      "swarmSubscribeParamsSchema",
      "taskCancelParamsSchema",
      "taskGetParamsSchema",
      "taskListParamsSchema",
    ],
  ],
  ["packages/core/src/mcp/manager-inspection.ts", ["McpInspectionError"]],
  ["packages/core/src/mcp/manager-management.ts", ["McpManagementError"]],
  ["packages/core/src/ant/history-manager.ts", ["messageOfEnvelope", "envelope", "envelopesOf"]],
  ["packages/core/src/ant/session-init-owner.ts", ["sessionInitialization"]],
  ["packages/core/src/ant/session-history.ts", ["sessionsDir"]],
  ["packages/core/src/skills/github-package.ts", ["GithubSkillImportInputSchema"]],
  [
    "packages/core/src/skills/index.ts",
    [
      "discoverSkills",
      "invalidateSkillCache",
      "buildSkillIndexSection",
      "buildSkillInjections",
      "loadSkillBody",
      "matchSkills",
      "matchExplicit",
      "matchImplicit",
      "builtinBody",
      "builtinSkills",
      "parseSkillMd",
      "projectSkillsDir",
      "userSkillsDir",
      "SCOPE_PRECEDENCE",
      "SKILL_BODY_MAX_TOKENS",
      "SKILL_IMPLICIT_THRESHOLD",
      "SKILL_INDEX_MAX_TOKENS",
      "SKILL_L2_TOTAL_MAX_TOKENS",
      "SKILL_MAX_ACTIVE",
    ],
  ],
  ["packages/ui/src/index.ts", ["createSkillClient"]],
  ["packages/sdk/src/index.ts", ["createSkillClient"]],
]);

/** Select declarations and their lexical dependencies, never synthesize business implementations. */
export function selectSkillsSource(ts, relative, raw) {
  const selected = selections.get(relative);
  if (selected === undefined) return raw;
  const file = ts.createSourceFile(relative, raw, ts.ScriptTarget.ES2022, true);
  const definitions = new Map(),
    imports = new Map(),
    exports = new Map();
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (clause?.isTypeOnly) continue;
      if (clause?.name) imports.set(clause.name.text, statement);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements)
          if (!element.isTypeOnly) imports.set(element.name.text, statement);
      } else if (bindings && ts.isNamespaceImport(bindings))
        imports.set(bindings.name.text, statement);
    } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      if (statement.exportClause && ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements)
          if (!element.isTypeOnly) exports.set(element.name.text, { statement, element });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) definitions.set(declaration.name.text, statement);
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name
    ) {
      definitions.set(statement.name.text, statement);
    }
  }
  const retained = new Set(),
    names = new Set(),
    exportNames = new Map();
  const visitName = (name) => {
    if (names.has(name)) return;
    names.add(name);
    const exported = exports.get(name);
    if (exported) {
      const values = exportNames.get(exported.statement) ?? [];
      values.push(exported.element.getText(file));
      exportNames.set(exported.statement, values);
      if (exported.statement.moduleSpecifier) return;
      if (exported.element.propertyName) visitName(exported.element.propertyName.text);
    }
    const statement = definitions.get(name);
    if (!statement || retained.has(statement)) return;
    retained.add(statement);
    const visit = (node) => {
      if (ts.isTypeNode(node)) return;
      if (ts.isIdentifier(node)) visitName(node.text);
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(statement, visit);
  };
  for (const name of selected) {
    assert.ok(
      definitions.has(name) || exports.has(name),
      `Missing selected original export: ${relative}:${name}`,
    );
    visitName(name);
  }
  const output = [];
  for (const statement of file.statements) {
    if (retained.has(statement)) output.push(statement.getText(file));
    if (ts.isImportDeclaration(statement)) {
      const used = [...names].filter((name) => imports.get(name) === statement);
      if (!used.length) continue;
      const clause = statement.importClause;
      const parts = [];
      if (clause.name && used.includes(clause.name.text)) parts.push(clause.name.text);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        const elements = bindings.elements.filter((element) => used.includes(element.name.text));
        if (elements.length)
          parts.push(`{ ${elements.map((element) => element.getText(file)).join(", ")} }`);
      } else if (bindings && used.includes(bindings.name.text))
        parts.push(`* as ${bindings.name.text}`);
      output.push(`import ${parts.join(", ")} from ${statement.moduleSpecifier.getText(file)};`);
    }
    if (exportNames.has(statement))
      output.push(
        `export { ${exportNames.get(statement).join(", ")} }${statement.moduleSpecifier ? ` from ${statement.moduleSpecifier.getText(file)}` : ""};`,
      );
  }
  return output.join("\n");
}
