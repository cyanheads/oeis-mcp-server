/**
 * @fileoverview Module-level accessor for the optional DataCanvas service, its lenient
 * environment gate for module-scope tool registration, and the explicit table schema for
 * staged OEIS term tables.
 * @module services/canvas-accessor
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { ColumnSchema, DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

const CanvasGateSchema = z.object({
  providerType: z.enum(['none', 'duckdb']).catch('none'),
});

/**
 * Explicit schema for staged OEIS term tables. Enforces `value` as `VARCHAR` so terms beyond
 * 64-bit integers never infer as `BIGINT` or lose precision.
 */
export const OEIS_TERMS_SCHEMA: readonly ColumnSchema[] = [
  { name: 'n', type: 'BIGINT', nullable: false },
  { name: 'value', type: 'VARCHAR', nullable: false },
];

let _canvas: DataCanvas | undefined;

/** Wires or clears the process-wide DataCanvas instance. Called from `setup()` and `teardown()`. */
export function setCanvas(canvas: DataCanvas | undefined): void {
  _canvas = canvas;
}

/** Returns the active DataCanvas instance, or `undefined` when canvas is disabled or not initialized. */
export function getCanvas(): DataCanvas | undefined {
  return _canvas;
}

/**
 * Returns the active DataCanvas instance, throwing `ServiceUnavailable` when DataCanvas is
 * disabled or not initialized.
 */
export function requireCanvas(): DataCanvas {
  if (!_canvas) {
    throw serviceUnavailable('DataCanvas is not enabled. Set CANVAS_PROVIDER_TYPE=duckdb.');
  }
  return _canvas;
}

/**
 * Lenient env gate for module-scope tool registration: returns `true` only when
 * `CANVAS_PROVIDER_TYPE` is `'duckdb'`. Unset, blank, placeholder, and invalid values fall back
 * to `false` without throwing so `createApp()`'s strict config parse still prints the startup
 * configuration banner on bad values.
 */
export function isCanvasConfigured(): boolean {
  return (
    parseEnvConfig(CanvasGateSchema, {
      providerType: 'CANVAS_PROVIDER_TYPE',
    }).providerType === 'duckdb'
  );
}
