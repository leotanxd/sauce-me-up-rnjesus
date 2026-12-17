// ESLint flat config: recommended JS + TS sets, plus the classic
// React Hooks rule pair for the client.
import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

const unusedVars = [
  "error",
  { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
];

export default tseslint.config(
  { ignores: ["dist", "test-results", "playwright-report", "node_modules"] },
  {
    files: ["src/client/**/*.{ts,tsx}"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: { ecmaVersion: 2024, globals: globals.browser },
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      "@typescript-eslint/no-unused-vars": unusedVars,
    },
  },
  {
    files: [
      "src/server/**/*.ts",
      "src/shared/**/*.ts",
      "tests/**/*.ts",
      "e2e/**/*.ts",
      "scripts/**/*.ts",
      "*.config.ts",
      "eslint.config.js",
    ],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: { ecmaVersion: 2024, globals: globals.node },
    rules: { "@typescript-eslint/no-unused-vars": unusedVars },
  },
);
