/**
 * @fileoverview Tests for the shared tool schemas: blank-as-unset, A-number normalization and
 * validation, the paging `start` field, and the enrichment block.
 * @module tests/shared/oeis-schemas.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { describe, expect, it } from 'vitest';
import {
  ANumberSchema,
  BFileRangeSchema,
  blankAsUnset,
  MAX_START,
  normalizeANumber,
  PAGE_SIZE,
  pagedListEnrichment,
  pageStartSchema,
  SequenceSummarySchema,
} from '@/mcp-server/shared/oeis-schemas.js';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { cpuMs } from '../fixtures/cpu-time.js';

const MIB = 1024 * 1024;

describe('constants', () => {
  it('fixes the page size at 10 and the reachable start at 100', () => {
    expect(PAGE_SIZE).toBe(10);
    expect(MAX_START).toBe(100);
  });
});

describe('blankAsUnset', () => {
  const sort = blankAsUnset(z.enum(['relevance', 'number']).default('relevance'));
  const limit = blankAsUnset(z.number().int().min(1).max(50).default(10));
  const optionalText = blankAsUnset(z.string().optional());

  it('reads an empty or whitespace-only string as unset so the default applies', () => {
    expect(sort.parse('')).toBe('relevance');
    expect(sort.parse('   ')).toBe('relevance');
    expect(sort.parse('\t\n')).toBe('relevance');
    expect(limit.parse('')).toBe(10);
  });

  it('applies the default for undefined and passes real values through', () => {
    expect(sort.parse(undefined)).toBe('relevance');
    expect(sort.parse('number')).toBe('number');
    expect(limit.parse(25)).toBe(25);
  });

  it('leaves an optional field undefined when blank', () => {
    expect(optionalText.parse('')).toBeUndefined();
    expect(optionalText.parse('x')).toBe('x');
  });

  it('does not treat a non-string as blank: 0 stays 0 and null stays invalid', () => {
    expect(blankAsUnset(z.number().default(5)).parse(0)).toBe(0);
    expect(limit.safeParse(null).success).toBe(false);
  });

  it('still validates a non-blank value against the inner schema', () => {
    expect(sort.safeParse('bogus').success).toBe(false);
    expect(sort.safeParse('Relevance').success).toBe(false);
    expect(limit.safeParse(0).success).toBe(false);
    expect(limit.safeParse('0').success).toBe(false);
    expect(limit.safeParse('51').success).toBe(false);
    expect(limit.safeParse('abc').success).toBe(false);
  });

  it('works inside an object with several blank fields, as a form client sends them', () => {
    const schema = z.object({ sort, start: pageStartSchema, note: optionalText });
    expect(schema.parse({ sort: '', start: '', note: '' })).toEqual({
      sort: 'relevance',
      start: 0,
      note: undefined,
    });
  });

  it('repairs canonical safe integer strings, exact booleans, and lone non-list array strings', () => {
    const signedInt = blankAsUnset(z.number().int().optional());
    const flag = blankAsUnset(z.boolean().default(false));
    const sections = blankAsUnset(z.array(z.enum(['formulas', 'programs'])).optional());
    const pos = blankAsUnset(
      z.object({ section: z.enum(['formulas']), index: z.number().int().min(0) }).optional(),
    );

    expect(limit.parse('50')).toBe(50);
    expect(limit.parse(' 5 ')).toBe(5);
    expect(signedInt.parse('-5')).toBe(-5);
    expect(signedInt.parse('0')).toBe(0);
    expect(signedInt.parse('9007199254740991')).toBe(9007199254740991);

    expect(flag.parse('true')).toBe(true);
    expect(flag.parse('false')).toBe(false);
    expect(flag.parse(' true ')).toBe(true);

    expect(sections.parse('formulas')).toEqual(['formulas']);
    expect(pos.parse('')).toBeUndefined();
    expect(pos.safeParse('{"section":"formulas","index":0}').success).toBe(false);
  });

  it.each(['-0', '+5', '05', '50.5', '1e2', 'abc', '9007199254740992', '9007199254740993'])(
    'rejects non-canonical or non-safe numeric string %j',
    (value) => {
      const signedInt = blankAsUnset(z.number().int().optional());
      expect(signedInt.safeParse(value).success).toBe(false);
    },
  );

  it.each(['TRUE', 'False', '1', '0', 'yes'])('rejects non-exact boolean string %j', (value) => {
    const flag = blankAsUnset(z.boolean().default(false));
    expect(flag.safeParse(value).success).toBe(false);
  });

  it('keeps JSON-opening strings and comma/newline strings unwrapped on array schemas, while wrapping lone invalid strings to fail the inner enum', () => {
    const sections = blankAsUnset(z.array(z.enum(['formulas', 'programs'])).optional());
    for (const raw of [
      '["formulas","programs"]',
      '{"section":"formulas"}',
      'formulas,programs',
      'formulas\nprograms',
      'formulas\rprograms',
      'formulas\u2028programs',
      'formulas\u2029programs',
    ]) {
      const res = sections.safeParse(raw);
      expect(res.success, raw).toBe(false);
      expect(res.error?.issues[0]?.code, raw).toBe('invalid_type');
    }
    for (const badItem of ['bogus', ' formulas ']) {
      const res = sections.safeParse(badItem);
      expect(res.success, badItem).toBe(false);
      expect(res.error?.issues[0]?.code, badItem).toBe('invalid_value');
      expect(res.error?.issues[0]?.path, badItem).toEqual([0]);
    }
  });

  it('unwraps nested ZodOptional / ZodDefault / ZodNullable / ZodReadonly wrappers and leaves advertised JSON Schema unchanged', () => {
    const nested = blankAsUnset(z.number().int().readonly().nullable().optional().default(1));
    expect(nested.parse('42')).toBe(42);
    expect(nested.parse('')).toBe(1);

    for (const def of allToolDefinitions) {
      const advertised = z.toJSONSchema(def.input, { io: 'input', unrepresentable: 'any' });
      expect(advertised.type, def.name).toBe('object');
      expect(advertised.properties, def.name).toBeDefined();
    }
    expect(z.toJSONSchema(pageStartSchema, { io: 'input', unrepresentable: 'any' })).toEqual(
      z.toJSONSchema(z.number().int().min(0).max(MAX_START).multipleOf(PAGE_SIZE).default(0), {
        io: 'input',
        unrepresentable: 'any',
      }),
    );
  });
});

describe('normalizeANumber', () => {
  it.each([
    ['A000045', 'A000045'],
    ['a000045', 'A000045'],
    ['A45', 'A000045'],
    ['a45', 'A000045'],
    ['45', 'A000045'],
    ['  A45  ', 'A000045'],
    ['A0000045', 'A000045'],
    ['0000045', 'A000045'],
    ['A1234567', 'A1234567'],
    ['1234567', 'A1234567'],
    ['A0', 'A000000'],
    ['https://oeis.org/A000045', 'A000045'],
    ['http://oeis.org/A000045', 'A000045'],
    ['HTTPS://OEIS.ORG/A45', 'A000045'],
    ['https://www.oeis.org/a45', 'A000045'],
    ['oeis.org/A000045', 'A000045'],
    ['www.oeis.org/A000045', 'A000045'],
    ['oeis.org/A000045/b000045.txt', 'A000045'],
    ['https://oeis.org/A000045?fmt=json', 'A000045'],
    ['https://oeis.org/A000045#comments', 'A000045'],
    ['https://oeis.org/A000045/', 'A000045'],
    ['https://oeis.org/A000045#x\ny', 'A000045'],
  ])('maps %j to %j', (input, expected) => {
    expect(normalizeANumber(input)).toBe(expected);
  });

  it.each([
    ['a slash run before a line break', `${'/'.repeat(MIB - 2)}\nx`],
    ['the percent-encoded form a resource URI carries', `${'%2F'.repeat((MIB - 4) / 3)}%0Ax`],
  ])('reads 1 MiB of %s in linear time', (_shape, input) => {
    let parsed: ReturnType<typeof ANumberSchema.safeParse> | undefined;
    expect(cpuMs(() => (parsed = ANumberSchema.safeParse(input)))).toBeLessThan(1_000);
    expect(parsed?.success).toBe(false);
  });

  it.each([
    'M1459',
    'N0577',
    '',
    'A',
    'abc',
    '12345678',
    'A12345678',
    'A-45',
    'https://oeis.org/search?q=1,2,3',
    'https://example.org/A000045',
  ])('passes %j through unchanged so validation rejects it', (input) => {
    expect(normalizeANumber(input)).toBe(input);
  });

  it('passes a non-string through unchanged', () => {
    expect(normalizeANumber(45)).toBe(45);
    expect(normalizeANumber(null)).toBeNull();
    expect(normalizeANumber(undefined)).toBeUndefined();
  });
});

describe('ANumberSchema', () => {
  it.each(['A000045', 'a000045', 'A45', '45', 'https://oeis.org/A000045/b000045.txt', 'A1234567'])(
    'accepts %j',
    (input) => {
      expect(ANumberSchema.safeParse(input).success).toBe(true);
    },
  );

  it('returns the zero-padded canonical form', () => {
    expect(ANumberSchema.parse('a45')).toBe('A000045');
    expect(ANumberSchema.parse('0000045')).toBe('A000045');
  });

  it.each(['M1459', 'A12345678', 'abc', '', 'A', 45, null, undefined, {}])(
    'rejects %j',
    (input) => {
      expect(ANumberSchema.safeParse(input).success).toBe(false);
    },
  );

  it('carries a description for the advertised schema', () => {
    expect(ANumberSchema.description).toContain('A000045');
    expect(ANumberSchema.description).toContain('M1459');
  });

  it('advertises a plain string, so the short forms its description accepts are valid', () => {
    const advertised = z.toJSONSchema(ANumberSchema, { io: 'input', unrepresentable: 'any' });
    expect(advertised).toMatchObject({ type: 'string' });
    expect(advertised).not.toHaveProperty('pattern');
  });

  const messagesFor = (input: string) =>
    ANumberSchema.safeParse(input).error?.issues.map((issue) => issue.message);

  it.each(['M1459', 'N0577', ' m1459 ', 'N1'])(
    'routes the legacy book number %j to oeis_search_sequences without echoing it',
    (input) => {
      expect(messagesFor(input)).toEqual([
        'a legacy M/N book number is not an A-number; search it as a word with oeis_search_sequences to find the entry.',
      ]);
    },
  );

  it.each(['abc', 'A12345678', '', 'M12345'])('names the accepted forms for %j', (input) => {
    expect(messagesFor(input)).toEqual([
      'expected an OEIS A-number such as A000045 (A45, 45, and an oeis.org sequence URL are also accepted).',
    ]);
  });
});

describe('pageStartSchema', () => {
  it('defaults to 0 when omitted or blank', () => {
    expect(pageStartSchema.parse(undefined)).toBe(0);
    expect(pageStartSchema.parse('')).toBe(0);
    expect(pageStartSchema.parse('  ')).toBe(0);
  });

  it.each([0, 10, 50, 100])('accepts %i', (start) => {
    expect(pageStartSchema.parse(start)).toBe(start);
  });

  it.each([
    ['0', 0],
    ['20', 20],
    [' 100 ', 100],
  ])('accepts canonical integer string %j as %i', (start, expected) => {
    expect(pageStartSchema.parse(start)).toBe(expected);
  });

  it.each([
    5,
    15,
    '15',
    '-10',
    '110',
    '-0',
    '+10',
    '010',
    '10.0',
    '1e1',
    110,
    200,
    -10,
    1.5,
    Number.NaN,
    null,
  ])('rejects %j', (start) => {
    expect(pageStartSchema.safeParse(start).success).toBe(false);
  });
});

describe('SequenceSummarySchema', () => {
  const row = {
    aNumber: 'A000108',
    name: 'Catalan numbers',
    terms: ['1', '1', '2'],
    offset: '0,3',
    firstIndex: 0,
    keywords: ['core', 'nonn'],
    url: 'https://oeis.org/A000108',
  };

  it('accepts a complete row', () => {
    expect(SequenceSummarySchema.parse(row)).toEqual(row);
  });

  it.each(Object.keys(row).filter((key) => key !== 'offset' && key !== 'firstIndex'))(
    'requires %s',
    (field) => {
      expect(SequenceSummarySchema.safeParse({ ...row, [field]: undefined }).success).toBe(false);
    },
  );

  it('accepts a reserved row without offset and firstIndex', () => {
    const { offset: _offset, firstIndex: _firstIndex, ...reserved } = row;
    expect(SequenceSummarySchema.parse({ ...reserved, keywords: ['allocated'] })).toEqual({
      ...reserved,
      keywords: ['allocated'],
    });
  });

  it('keeps terms as strings: a numeric term is rejected', () => {
    expect(SequenceSummarySchema.safeParse({ ...row, terms: [1, 1, 2] }).success).toBe(false);
  });

  it('accepts optional bFileUrl and bFileRange and documents bFileRange as contributor-labeled', () => {
    const withBFile = {
      ...row,
      bFileUrl: 'https://oeis.org/A000108/b000108.txt',
      bFileRange: { first: 0, last: 1000 },
    };
    expect(SequenceSummarySchema.parse(withBFile)).toEqual(withBFile);
    expect(BFileRangeSchema.description).toContain('oeis_get_terms');
    expect(BFileRangeSchema.safeParse({ first: 0.5, last: 10 }).success).toBe(false);
  });
});

describe('pagedListEnrichment', () => {
  const schema = z.object(pagedListEnrichment);

  it('requires truncated, shown and cap', () => {
    expect(schema.safeParse({ truncated: false, shown: 0, cap: 10 }).success).toBe(true);
    for (const missing of ['truncated', 'shown', 'cap']) {
      const base: Record<string, unknown> = { truncated: false, shown: 0, cap: 10 };
      delete base[missing];
      expect(schema.safeParse(base).success).toBe(false);
    }
  });

  it('treats totalCount, effectiveQuery and notice as optional', () => {
    const parsed = schema.parse({
      truncated: true,
      shown: 10,
      cap: 10,
      totalCount: 26,
      effectiveQuery: 'seq:1,2,5',
      notice: 'Narrow the query.',
    });
    expect(parsed.totalCount).toBe(26);
  });
});
