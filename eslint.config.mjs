import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "docs/**", "DDD/**"] },
  ...tseslint.configs.strict,
  {
    files: ["**/*.{ts,tsx}"],
    rules: {
      "no-console": "error",
      "no-empty": ["error", { allowEmptyCatch: false }],
      "@typescript-eslint/consistent-type-imports": "error",
    },
  },
  {
    files: ["packages/{cli,ui,sdk}/**/*.{ts,tsx}"],
    ignores: ["packages/cli/src/tui/root.tsx"],
    rules: {
      "no-restricted-imports": ["error", { patterns: ["@codant/core", "@codant/core/*"] }],
    },
  },
);
