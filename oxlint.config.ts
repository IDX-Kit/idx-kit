import { defineConfig } from "oxlint";

const clientSource = {
  regex: "^(\\./|\\.\\./)(.*/)?client(/|$)",
  message: "Import the client by its package name, @idx-kit/client.",
};

export default defineConfig({
  options: { typeAware: true },
  categories: { correctness: "error" },
  ignorePatterns: [
    "**/dist/**",
    "**/dist-worker/**",
    "**/.wrangler/**",
    "**/.astro/**",
    ".generated/**",
    "coverage/**",
    "test-results/**",
    "playwright-report/**",
    "fixtures/**",
    "packages/client/src/generated.ts",
  ],
  rules: {
    "no-restricted-imports": ["error", { patterns: [clientSource] }],
    "typescript/no-require-imports": "error",
    "typescript/no-floating-promises": [
      "error",
      {
        allowForKnownSafeCalls: [
          {
            from: "package",
            package: "node:test",
            name: ["test", "it", "describe", "suite"],
          },
        ],
      },
    ],
    "typescript/no-misused-promises": "error",
  },
  overrides: [
    {
      files: ["examples/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              clientSource,
              {
                regex: "(^|/)packages/engine(/|$)|^@idx-kit/engine(/|$)",
                message: "Use the public API through @idx-kit/client.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              clientSource,
              {
                regex: "(^|/)examples(/|$)|^@idx-kit/demo-site(/|$)",
                message: "Keep websites out of packages.",
              },
            ],
          },
        ],
      },
    },
  ],
});
