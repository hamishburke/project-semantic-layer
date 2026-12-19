import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  globalIgnores(["node_modules", "dist", "main.js", "esbuild.config.mjs", "esbuild.cli.mjs", "version-bump.mjs", "vitest.config.ts", "tests/**", "scripts/**", "src/cli/**"]),
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ["eslint.config.*"] },
      },
    },
  },
  {
    // The TS/JS parser walks Babel's AST generically (a union of ~250 node types whose shapes changed
    // between Babel 7 and 8). Nodes are typed loosely on purpose and every access is guarded at runtime;
    // parser tests cover the behaviour. Type-safety rules about `any` are relaxed for this file only.
    files: ["src/core/parsers/typescript.ts"],
    rules: {
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
]);
