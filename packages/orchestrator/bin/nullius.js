#!/usr/bin/env node
// pnpm links workspace commands at install time, before the TypeScript build.
import { existsSync } from 'node:fs';

if (!existsSync(new URL('../dist/cli.js', import.meta.url))) {
  console.error('Build the workspace with pnpm -r build before running nullius.');
  process.exitCode = 1;
} else {
  const { main } = await import('../dist/cli.js');
  await main();
}
