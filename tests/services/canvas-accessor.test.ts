/**
 * @fileoverview Tests for the DataCanvas module accessor, lenient `CANVAS_PROVIDER_TYPE` env gate,
 * `OEIS_TERMS_SCHEMA`, and real DuckDB table registration on the explicit schema.
 * @module tests/services/canvas-accessor.test
 */

import { createCanvasService, type DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { parseConfig } from '@cyanheads/mcp-ts-core/config';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getCanvas,
  isCanvasConfigured,
  OEIS_TERMS_SCHEMA,
  setCanvas,
} from '@/services/canvas-accessor.js';

describe('canvas-accessor', () => {
  afterEach(() => {
    setCanvas(undefined);
    vi.unstubAllEnvs();
  });

  describe('setCanvas / getCanvas', () => {
    it('returns undefined before wiring and after clearing', () => {
      expect(getCanvas()).toBeUndefined();

      const fakeCanvas = { acquire: vi.fn() } as unknown as DataCanvas;
      setCanvas(fakeCanvas);
      expect(getCanvas()).toBe(fakeCanvas);

      setCanvas(undefined);
      expect(getCanvas()).toBeUndefined();
    });
  });

  describe('isCanvasConfigured', () => {
    it('returns false when CANVAS_PROVIDER_TYPE is unset', () => {
      vi.stubEnv('CANVAS_PROVIDER_TYPE', undefined);
      expect(isCanvasConfigured()).toBe(false);
    });

    it.each([
      ['none', 'none'],
      ['empty string', ''],
      ['whitespace only', '   '],
      ['unsubstituted placeholder', `\${CANVAS_PROVIDER_TYPE}`],
      ['unknown provider', 'bogus'],
      ['uppercase variant rejected by strict config', 'DUCKDB'],
    ])('returns false without throwing for %s (%j)', (_label, value) => {
      vi.stubEnv('CANVAS_PROVIDER_TYPE', value);
      expect(isCanvasConfigured()).toBe(false);
    });

    it('returns true when CANVAS_PROVIDER_TYPE is duckdb', () => {
      vi.stubEnv('CANVAS_PROVIDER_TYPE', 'duckdb');
      expect(isCanvasConfigured()).toBe(true);
    });

    it('reads live environment updates without stale module caching', () => {
      vi.stubEnv('CANVAS_PROVIDER_TYPE', 'none');
      expect(isCanvasConfigured()).toBe(false);

      vi.stubEnv('CANVAS_PROVIDER_TYPE', 'duckdb');
      expect(isCanvasConfigured()).toBe(true);

      vi.stubEnv('CANVAS_PROVIDER_TYPE', 'invalid');
      expect(isCanvasConfigured()).toBe(false);
    });
  });

  describe('OEIS_TERMS_SCHEMA', () => {
    it('declares non-null BIGINT n and non-null VARCHAR value columns', () => {
      expect(OEIS_TERMS_SCHEMA).toEqual([
        { name: 'n', type: 'BIGINT', nullable: false },
        { name: 'value', type: 'VARCHAR', nullable: false },
      ]);
    });

    it('registers exact multi-digit decimal strings and 0-row tables in real DuckDB', async () => {
      const ctx = createMockContext();
      const canvas = createCanvasService(
        parseConfig({ CANVAS_PROVIDER_TYPE: 'duckdb', CANVAS_SWEEPER_INTERVAL_MS: '0' }),
      );
      expect(canvas).toBeDefined();
      if (!canvas) throw new Error('Expected DuckDB canvas service');

      try {
        setCanvas(canvas);
        const active = getCanvas();
        if (!active) throw new Error('Expected wired DataCanvas');
        const instance = await active.acquire(undefined, ctx);

        const big = '12345678901234567890123456789012345678901234567890';
        const staged = await instance.registerTable(
          'a000045',
          [
            { n: 0, value: '0' },
            { n: 1, value: '-1' },
            { n: 2, value: big },
          ],
          { schema: [...OEIS_TERMS_SCHEMA] },
        );
        expect(staged).toEqual({ tableName: 'a000045', rowCount: 3, columns: ['n', 'value'] });

        const empty = await instance.registerTable('a397217', [], {
          schema: [...OEIS_TERMS_SCHEMA],
        });
        expect(empty).toEqual({ tableName: 'a397217', rowCount: 0, columns: ['n', 'value'] });

        const described = await instance.describe({ tableName: 'a000045' });
        expect(described).toHaveLength(1);
        expect(described[0]?.columns).toMatchObject([
          { name: 'n', type: 'BIGINT', engineType: 'BIGINT', nullable: false },
          { name: 'value', type: 'VARCHAR', engineType: 'VARCHAR', nullable: false },
        ]);

        const queried = await instance.query('SELECT n, value FROM a000045 ORDER BY n');
        expect(queried.rows).toEqual([
          { n: '0', value: '0' },
          { n: '1', value: '-1' },
          { n: '2', value: big },
        ]);
      } finally {
        await canvas.shutdown(ctx);
      }
    });
  });
});
