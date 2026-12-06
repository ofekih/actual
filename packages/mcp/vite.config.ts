import fs from 'node:fs';
import path from 'node:path';

import { defineConfig } from 'vite';

const pkg = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, 'package.json'), 'utf-8'),
);

export default defineConfig({
  define: {
    __MCP_VERSION__: JSON.stringify(pkg.version),
  },
  ssr: {
    target: 'node',
    noExternal: ['@actual-app/core'],
    external: ['@actual-app/api', '@modelcontextprotocol/sdk', 'zod'],
  },
  build: {
    ssr: true,
    target: 'node22',
    outDir: path.resolve(import.meta.dirname, 'dist'),
    emptyOutDir: true,
    sourcemap: true,
    minify: false,
    rollupOptions: {
      input: {
        index: path.resolve(import.meta.dirname, 'src/index.ts'),
        stdio: path.resolve(import.meta.dirname, 'src/stdio.ts'),
      },
      output: {
        format: 'esm',
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        banner: chunk =>
          chunk.isEntry && chunk.name === 'stdio' ? '#!/usr/bin/env node' : '',
      },
    },
  },
  test: {
    globals: true,
    include: ['src/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 15_000,
  },
});
