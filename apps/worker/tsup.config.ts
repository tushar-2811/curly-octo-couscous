import { defineConfig } from 'tsup';

// Workflow code is bundled separately by Temporal (scripts/bundle-workflows.ts) because it
// runs in Temporal's deterministic sandbox; this bundle is the worker process itself.
export default defineConfig({
  entry: ['src/worker.ts', 'src/figma-mcp.ts'],
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  sourcemap: true,
  clean: true,
  noExternal: [/^@aiw\//],
  // Bundled CommonJS packages (pg and others) call require(): give the ESM bundle one.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});
