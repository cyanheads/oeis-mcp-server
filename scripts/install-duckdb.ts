#!/usr/bin/env bun
/**
 * @fileoverview Installs the `@duckdb/node-api` optional peer dependency into
 * a production dependency tree — the Dockerfile's DataCanvas step.
 *
 * Reads the `@duckdb/node-api` version range from the project's own
 * `package.json` `peerDependencies`, falling back to
 * `@cyanheads/mcp-ts-core/package.json` `peerDependencies` if absent. Moves
 * `@duckdb/node-api` into `dependencies` and removes it from
 * `peerDependencies`, `peerDependenciesMeta`, and `devDependencies`, while
 * preserving all other entries in `dependencies` (including OpenTelemetry
 * packages installed earlier in the same stage). Then runs
 * `bun install --omit=dev --omit=peer --ignore-scripts` with every argument
 * given to this script appended, under the project's `bunfig.toml`, and exits
 * with its status code.
 *
 * @example
 * // In a Dockerfile stage on $BUILDPLATFORM, cross-installing for the target:
 * // bun scripts/install-duckdb.ts --os=linux --cpu=x64 --libc=glibc
 * @module scripts/install-duckdb
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, unknown>;
}

const DUCKDB_PACKAGE = '@duckdb/node-api';

/**
 * Resolves the `@duckdb/node-api` range from the project manifest's
 * `peerDependencies`, falling back to the framework manifest's
 * `peerDependencies`.
 */
export function duckdbRange(manifest: Manifest, framework?: Manifest): string | undefined {
  return (
    manifest.peerDependencies?.[DUCKDB_PACKAGE] ?? framework?.peerDependencies?.[DUCKDB_PACKAGE]
  );
}

function main(args: string[]): number {
  const manifestPath = join(process.cwd(), 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;

  let sourcePath = manifestPath;
  let range = duckdbRange(manifest);
  if (!range) {
    sourcePath = createRequire(manifestPath).resolve('@cyanheads/mcp-ts-core/package.json');
    const framework = JSON.parse(readFileSync(sourcePath, 'utf8')) as Manifest;
    range = duckdbRange(manifest, framework);
  }
  if (!range) {
    console.error(
      `install-duckdb: neither ${manifestPath} nor ${sourcePath} declares ${DUCKDB_PACKAGE} in peerDependencies — nothing to install.`,
    );
    return 1;
  }

  manifest.dependencies = { ...manifest.dependencies, [DUCKDB_PACKAGE]: range };
  delete manifest.peerDependencies?.[DUCKDB_PACKAGE];
  delete manifest.peerDependenciesMeta?.[DUCKDB_PACKAGE];
  delete manifest.devDependencies?.[DUCKDB_PACKAGE];
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`install-duckdb: ${DUCKDB_PACKAGE}@${range} from ${sourcePath}`);

  const install = spawnSync(
    'bun',
    ['install', '--omit=dev', '--omit=peer', '--ignore-scripts', ...args],
    { stdio: 'inherit' },
  );
  if (install.error) {
    console.error(`install-duckdb: could not run bun install: ${install.error.message}`);
    return 1;
  }
  return install.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
