import js from "@eslint/js";
import tseslint from "typescript-eslint";
import eslintConfigPrettier from "eslint-config-prettier";

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "drizzle/**",
      "eslint.config.mjs",
      "vitest.config.ts",
      "drizzle.config.ts",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
    },
  },
  {
    files: ["src/domain/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?!\\./|\\.\\./)",
              message: "Domain layer must not import external packages or Node built-ins.",
            },
            {
              group: ["**/application/**", "**/infrastructure/**", "**/config/**", "**/main*"],
              message:
                "Domain layer must not import from application, infrastructure, config, or main.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/application/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?!\\./|\\.\\./)",
              message: "Application layer must not import external packages or Node built-ins.",
            },
            {
              group: ["**/infrastructure/**", "**/config/**", "**/main*"],
              message: "Application layer may only import from domain and application.",
            },
          ],
        },
      ],
    },
  },
  eslintConfigPrettier,
);
