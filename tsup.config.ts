import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/cli.ts'],
  format: ['esm'],
  target: 'node20',
  clean: true,
  dts: { entry: 'src/index.ts' },
  sourcemap: true,
  // The MCP server and the Mirth client are imported only when a command needs them; splitting keeps them out of every start (issue #87).
  splitting: true,
  shims: true,
});
