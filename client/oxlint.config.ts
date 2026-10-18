import { defineConfig } from "oxlint";
import baseConfig from "../tools/oxlint/base-config.ts";

export default defineConfig({
  ...baseConfig,
  plugins: [...baseConfig.plugins, "react", "jsx-a11y", "nextjs"],
  env: {
    builtin: true,
    browser: true,
    node: true,
  },
  ignorePatterns: [
    ".next/**",
    ".vercel/**",
    ".stryker-tmp/**",
    "blob-report/**",
    "coverage/**",
    "node_modules/**",
    "next-env.d.ts",
    "playwright-report/**",
    "reports/**",
    "test-results/**",
  ],
  options: {
    typeAware: true,
  },
  rules: {
    ...baseConfig.rules,
    "import/no-unassigned-import": [
      "error",
      {
        allow: [
          "**/*.css",
          "server-only",
          "@fontsource-variable/geist",
          "@fontsource-variable/jetbrains-mono",
        ],
      },
    ],
    // Next.js uses the automatic JSX runtime, so JSX needs no React binding.
    "react/react-in-jsx-scope": "off",
    "react/jsx-key": "error",
    "react/jsx-no-target-blank": "error",
    "react/no-danger": "error",
    "react/rules-of-hooks": "error",
    "jsx-a11y/alt-text": "error",
    "jsx-a11y/anchor-has-content": "error",
    "jsx-a11y/anchor-is-valid": "error",
    "jsx-a11y/click-events-have-key-events": "error",
    "jsx-a11y/label-has-associated-control": "error",
    "jsx-a11y/no-static-element-interactions": "error",
    "nextjs/no-html-link-for-pages": "error",
    "nextjs/no-img-element": "error",
  },
});
