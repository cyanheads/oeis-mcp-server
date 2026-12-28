/**
 * @fileoverview Tests for record normalization: Zod validation failures, absent sections as `[]`,
 * the Maple / Mathematica / `(Lang)` program split, link decoding, `bFileUrl`, and linear-time
 * parsing of long contributor lines.
 * @module tests/services/oeis/normalize-record.test
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import { bFileLine } from '@/mcp-server/shared/markdown.js';
import {
  buildSequenceOutput,
  oeisGetSequence,
} from '@/mcp-server/tools/definitions/oeis-get-sequence.tool.js';
import { normalizeRecord, toANumber } from '@/services/oeis/normalize-record.js';
import { cpuMs } from '../../fixtures/cpu-time.js';
import {
  capturedBFileLinkCases,
  capturedBFileRangeCases,
  capturedProgramSections,
  fibonacciRecordJson,
  minimalRecordJson,
  type RawRecord,
  recordWith,
  reservedRecordJson,
} from '../../fixtures/oeis-upstream.js';

function normalizeError(body: RawRecord): McpError {
  try {
    normalizeRecord(body);
  } catch (error) {
    if (error instanceof McpError) return error;
    throw error;
  }
  throw new Error('Expected normalizeRecord to throw.');
}

describe('toANumber', () => {
  it('zero-pads to six digits and never truncates', () => {
    expect(toANumber(7)).toBe('A000007');
    expect(toANumber(45)).toBe('A000045');
    expect(toANumber(999999)).toBe('A999999');
    expect(toANumber(1234567)).toBe('A1234567');
  });
});

describe('normalizeRecord', () => {
  describe('core fields', () => {
    it('maps a full record', () => {
      const record = normalizeRecord(fibonacciRecordJson);
      expect(record).toMatchObject({
        aNumber: 'A000045',
        name: 'Fibonacci numbers: F(n) = F(n-1) + F(n-2) with F(0) = 0 and F(1) = 1.',
        offset: '0,4',
        firstIndex: 0,
        keywords: ['nonn', 'core', 'nice', 'easy', 'hear', 'changed'],
        author: '_N. J. A. Sloane_, Apr 30 1991',
        legacyIds: ['M0692', 'N0256'],
        referenceCount: 6162,
        revision: 902,
        created: '1991-04-30T03:00:00-04:00',
        modified: '2026-09-23T16:08:09-04:00',
        url: 'https://oeis.org/A000045',
      });
      expect(record.terms.slice(0, 6)).toEqual(['0', '1', '1', '2', '3', '5']);
    });

    it('keeps terms as strings, signs included, and skips the trailing comma and spaces', () => {
      const record = normalizeRecord(recordWith({ data: ' 1, -1,-1 ,0, 99999999999999999999,' }));
      expect(record.terms).toEqual(['1', '-1', '-1', '0', '99999999999999999999']);
    });

    it('reads empty data as no terms and an empty keyword string as no keywords', () => {
      const record = normalizeRecord(recordWith({ data: '', keyword: '' }));
      expect(record.terms).toEqual([]);
      expect(record.keywords).toEqual([]);
    });

    it('omits optional core fields the record lacks', () => {
      const record = normalizeRecord(minimalRecordJson);
      for (const key of ['author', 'legacyIds', 'bFileUrl']) expect(record).not.toHaveProperty(key);
      expect(record.aNumber).toBe('A388000');
      expect(record.firstIndex).toBe(1);
    });

    it('omits a blank author, a blank legacy id, and a blank time field', () => {
      const record = normalizeRecord(recordWith({ author: '   ', id: '', time: '', created: '' }));
      for (const key of ['author', 'legacyIds', 'modified', 'created']) {
        expect(record).not.toHaveProperty(key);
      }
    });

    it('trims the author', () => {
      expect(normalizeRecord(recordWith({ author: '  _Jane_  ' })).author).toBe('_Jane_');
    });

    it('pads the A-number from the numeric field', () => {
      expect(normalizeRecord(recordWith({ number: 7 })).aNumber).toBe('A000007');
      expect(normalizeRecord(recordWith({ number: 7 })).url).toBe('https://oeis.org/A000007');
    });
  });

  describe('absent sections', () => {
    it('reads every missing section as an empty array', () => {
      const record = normalizeRecord(minimalRecordJson);
      expect(record).toMatchObject({
        comments: [],
        formulas: [],
        examples: [],
        programs: [],
        references: [],
        links: [],
        crossReferences: [],
        extensions: [],
      });
    });

    it('maps each upstream section field to its section', () => {
      const record = normalizeRecord(fibonacciRecordJson);
      expect(record.comments).toHaveLength(2);
      expect(record.formulas).toEqual([
        'G.f.: x/(1 - x - x^2).',
        'a(n) = a(n-1) + a(n-2) for n >= 2.',
      ]);
      expect(record.examples).toEqual(['F(5) = 5 = F(4) + F(3) = 3 + 2.']);
      expect(record.references).toHaveLength(1);
      expect(record.crossReferences).toEqual(['Cf. A000032, A001045.', 'Row sums of A011973.']);
      expect(record.extensions).toEqual(['Extended by _Jane Doe_, Jan 01 2020.']);
    });
  });

  describe('validation failures', () => {
    it.each(['number', 'data', 'name', 'keyword', 'offset', 'references', 'revision'])(
      'rejects a record missing %s as non-retryable upstream_unparseable naming the field',
      (field) => {
        const error = normalizeError(recordWith({ [field]: undefined }));
        expect(error.data).toMatchObject({ reason: 'upstream_unparseable', retryable: false });
        expect(error.message).toContain(field);
      },
    );

    it('lists every failing field once', () => {
      const error = normalizeError({});
      for (const field of ['number', 'data', 'name', 'keyword', 'references', 'revision']) {
        expect(error.message).toContain(field);
      }
    });

    it('rejects wrong types: a string number, a fractional count, a string section', () => {
      expect(normalizeError(recordWith({ number: '45' })).message).toContain('number');
      expect(normalizeError(recordWith({ references: 1.5 })).message).toContain('references');
      expect(normalizeError(recordWith({ comment: 'one line' })).message).toContain('comment');
    });

    it('rejects a negative number', () => {
      expect(normalizeError(recordWith({ number: -1 })).data).toMatchObject({
        reason: 'upstream_unparseable',
        retryable: false,
      });
    });

    it.each(['', 'x,2', ','])('rejects the unreadable offset %j as non-retryable', (offset) => {
      const error = normalizeError(recordWith({ offset }));
      expect(error.data).toMatchObject({ reason: 'upstream_unparseable', retryable: false });
      expect(error.message).toContain('A000045');
    });

    it('keeps an unreadable offset out of the message', () => {
      const error = normalizeError(recordWith({ offset: 'see <a href="x">here</a>' }));
      expect(error.message).toBe('OEIS returned A000045 with an unreadable offset.');
      expect(JSON.stringify(error.data)).not.toContain('here');
    });
  });

  describe('reserved and recycled entries', () => {
    it.each(['allocated', 'recycled'])(
      'normalizes a %s record with no offset, leaving offset and firstIndex absent',
      (keyword) => {
        const record = normalizeRecord(recordWith({ keyword }, reservedRecordJson));
        expect(record).toMatchObject({
          aNumber: 'A397217',
          name: 'allocated for Jane Doe',
          terms: [],
          keywords: [keyword],
          url: 'https://oeis.org/A397217',
        });
        expect(record).not.toHaveProperty('offset');
        expect(record).not.toHaveProperty('firstIndex');
      },
    );

    it('still rejects an ordinary record with no offset as non-retryable upstream_unparseable', () => {
      const error = normalizeError(recordWith({ keyword: 'nonn,new' }, reservedRecordJson));
      expect(error.data).toMatchObject({ reason: 'upstream_unparseable', retryable: false });
      expect(error.message).toContain('offset');
    });

    it('keeps the offset of a reserved record that carries one', () => {
      const record = normalizeRecord(recordWith({ offset: '0,1' }, reservedRecordJson));
      expect(record).toMatchObject({ offset: '0,1', firstIndex: 0 });
    });
  });

  describe('programs', () => {
    it('puts Maple and Mathematica first, as labeled blocks with lines joined by newline', () => {
      const record = normalizeRecord(
        recordWith({ maple: ['f := n -> n;', 'f(3);'], mathematica: ['Range[10]'], program: [] }),
      );
      expect(record.programs).toEqual([
        { language: 'Maple', code: 'f := n -> n;\nf(3);' },
        { language: 'Mathematica', code: 'Range[10]' },
      ]);
    });

    it('splits the program field into one block per (Lang) tag, stripping the tag', () => {
      const record = normalizeRecord(
        recordWith({
          maple: undefined,
          mathematica: undefined,
          program: [
            '(PARI) a(n) = n',
            '(Python)',
            'def a(n):',
            '    return n',
            '(Haskell) a n = n',
          ],
        }),
      );
      expect(record.programs).toEqual([
        { language: 'PARI', code: 'a(n) = n' },
        { language: 'Python', code: 'def a(n):\n    return n' },
        { language: 'Haskell', code: 'a n = n' },
      ]);
    });

    it('orders Maple, Mathematica, then the tagged blocks', () => {
      const record = normalizeRecord(fibonacciRecordJson);
      expect(record.programs.map((p) => p.language)).toEqual([
        'Maple',
        'Mathematica',
        'PARI',
        'Python',
      ]);
      expect(record.programs[3]?.code).toBe(
        'from sympy import fibonacci\ndef a(n): return fibonacci(n)',
      );
    });

    it('gives untagged leading lines a block with no language', () => {
      const record = normalizeRecord(
        recordWith({
          maple: undefined,
          mathematica: undefined,
          program: ['x := 1;', '(PARI) a(n) = n'],
        }),
      );
      expect(record.programs[0]).toEqual({ code: 'x := 1;' });
      expect(record.programs[0]).not.toHaveProperty('language');
      expect(record.programs[1]).toEqual({ language: 'PARI', code: 'a(n) = n' });
    });

    it('keeps a tag-only block as an empty code string', () => {
      const record = normalizeRecord(
        recordWith({ maple: undefined, mathematica: undefined, program: ['(SageMath)'] }),
      );
      expect(record.programs).toEqual([{ language: 'SageMath', code: '' }]);
    });

    it('does not emit a spurious leading whitespace line when a tag-only line has 2+ trailing spaces', () => {
      const record = normalizeRecord(
        recordWith({
          maple: undefined,
          mathematica: undefined,
          program: ['(Python)  ', 'def a(n):', '    return n'],
        }),
      );
      expect(record.programs).toEqual([{ language: 'Python', code: 'def a(n):\n    return n' }]);
    });

    it('does not read a parenthesis that is not a language tag as one', () => {
      const record = normalizeRecord(
        recordWith({
          maple: undefined,
          mathematica: undefined,
          program: [
            '(PARI) f(n) = 1',
            '(1+x)^2 is the generating polynomial',
            '(Foo)x = 1',
            '(A)x = 1',
          ],
        }),
      );
      expect(record.programs).toHaveLength(1);
      expect(record.programs[0]?.code).toBe(
        'f(n) = 1\n(1+x)^2 is the generating polynomial\n(Foo)x = 1\n(A)x = 1',
      );
    });

    it('accepts multi-word and symbol language tags', () => {
      const record = normalizeRecord(
        recordWith({
          maple: undefined,
          mathematica: undefined,
          program: ['(Python 3) print(1)', '(C++) int a(int n);', '(F#) let a n = n'],
        }),
      );
      expect(record.programs.map((p) => p.language)).toEqual(['Python 3', 'C++', 'F#']);
    });

    it('preserves indentation after a single separator space, strips a tab separator, and keeps non-tag parenthesized code inside its block', () => {
      const nonTags = [
        '(2*n)!*polcoeff(1/(1-x), n)',
        '(n-k)!',
        "(require 'factor)",
        '(define (p n) 1)',
        '(1 to 100).map(_ + 1)',
        '(0..n).each { |k| puts k }',
        '(s)',
        '(lo + hi) / 2.',
        '(A : x in S)',
        '(R)*2',
        '(R)^2',
        '(R)+1',
        '(R)-1',
        '(R)/2',
        '(R),',
        '(R);',
        '(R))',
        '(R)]',
        '(R)=1',
        '(R).foo',
        '(bc)*2',
        '(Foo)x = 1',
      ];
      const record = normalizeRecord(
        recordWith({
          maple: undefined,
          mathematica: undefined,
          program: ['(PARI)   indented', ...nonTags, '(PARI)\ta(n) = n', '(PARI) '],
        }),
      );
      expect(record.programs).toEqual([
        { language: 'PARI', code: ['  indented', ...nonTags].join('\n') },
        { language: 'PARI', code: 'a(n) = n' },
        { language: 'PARI', code: '' },
      ]);
    });

    it('yields no program blocks when all three fields are empty', () => {
      const record = normalizeRecord(recordWith({ maple: [], mathematica: [], program: [] }));
      expect(record.programs).toEqual([]);
    });

    it('opens blocks on live-captured no-space and lowercase program tags and renders headings with codeSpan', () => {
      const a035328 = normalizeRecord(
        recordWith({
          number: 35328,
          maple: undefined,
          mathematica: [...capturedProgramSections.A035328.mathematica],
          program: [...capturedProgramSections.A035328.program],
        }),
      );
      expect(a035328.programs).toEqual([
        {
          language: 'Mathematica',
          code: 'Table[n(2n-1)(2n+1),{n,0,40}] (* _Harvey P. Dale_, Jan 11 2014 *)',
        },
        {
          language: 'Magma',
          code: '[n*(2*n-1)*(2*n+1): n in [0..40]]; // _Vincenzo Librandi_, Jun 07 2011',
        },
        {
          language: 'PARI',
          code: 'vector(100,n,(n-1)*(2*n-1)*(2*n-3)) \\\\ _Derek Orr_, Jan 29 2015',
        },
      ]);

      const a091690 = normalizeRecord(
        recordWith({
          number: 91690,
          maple: undefined,
          mathematica: undefined,
          program: [...capturedProgramSections.A091690.program],
        }),
      );
      expect(a091690.programs.map((p) => p.language)).toEqual(['PARI', 'PARI', 'sh']);
      expect(a091690.programs[2]?.code).toMatch(/^i=2; c=1; while \[ \$i -le 20000 \];/);

      const a195825 = normalizeRecord(
        recordWith({
          number: 195825,
          maple: undefined,
          mathematica: undefined,
          program: [...capturedProgramSections.A195825.program],
        }),
      );
      expect(a195825.programs).toHaveLength(1);
      expect(a195825.programs[0]?.language).toBe('GW-BASIC');
      expect(a195825.programs[0]?.code.split('\n')[0]).toBe(
        "' A program (with two A-numbers) for the table of example section.",
      );
      expect(a195825.programs[0]?.code.split('\n')).toHaveLength(18);

      const a104521 = normalizeRecord(
        recordWith({
          number: 104521,
          maple: undefined,
          mathematica: undefined,
          program: [...capturedProgramSections.A104521.program],
        }),
      );
      expect(a104521.programs).toEqual([
        {
          language: 'zsh',
          code: capturedProgramSections.A104521.program.slice(1).join('\n'),
        },
      ]);

      const a119611 = normalizeRecord(
        recordWith({
          number: 119611,
          maple: undefined,
          mathematica: undefined,
          program: [...capturedProgramSections.A119611.program],
        }),
      );
      expect(a119611.programs).toEqual([
        { language: 'GAP', code: '# See the Code Golf Stack Exchange link.' },
        { language: 'bc', code: '/* See the Code Golf Stack Exchange link. */' },
        { language: 'C', code: '// See the Code Golf Stack Exchange link.' },
      ]);

      const a003094 = normalizeRecord(
        recordWith({
          number: 3094,
          maple: undefined,
          mathematica: undefined,
          program: [...capturedProgramSections.A003094.program],
        }),
      );
      expect(a003094.programs[0]?.language).toBe('nauty');

      const a187927 = normalizeRecord(
        recordWith({
          number: 187927,
          maple: undefined,
          mathematica: undefined,
          program: [...capturedProgramSections.A187927.program],
        }),
      );
      expect(a187927.programs[0]?.language).toBe('plantri');

      const a390670 = normalizeRecord(
        recordWith({
          number: 390670,
          maple: undefined,
          mathematica: undefined,
          program: [...capturedProgramSections.A390670.program],
        }),
      );
      expect(a390670.programs).toEqual([
        { language: 'Python', code: '# see links' },
        { language: 'clingo', code: '% see links' },
      ]);

      const formatted = oeisGetSequence.format!(buildSequenceOutput(a195825, { outline: false }))
        .map((b) => ('text' in b ? b.text : ''))
        .join('\n');
      expect(formatted).toContain('### `GW-BASIC`');
      expect(formatted).toContain(
        "' A program (with two A-numbers) for the table of example section.",
      );
    });

    it('opens all ten multi-char no-space tags in no-space, spaced, indented, and EOL forms without losing characters', () => {
      const cases: readonly [string, string][] = [
        ['Magma', '[n: n in [1..10]];'],
        ['PARI', '\\\\ comment'],
        ['SageMath', '[n for n in range(5)]'],
        ['GW-BASIC', "' comment"],
        ['ARIBAS', '(* comment *)'],
        ['Maxima', 'makelist(n,n,1,5);'],
        ['Python', 'x = 1'],
        ['GAP', 'List([1..5], n->n);'],
        ['C#', '// comment'],
        ['Haskell', '-- comment'],
      ];
      for (const [lang, body] of cases) {
        const record = normalizeRecord(
          recordWith({
            maple: undefined,
            mathematica: undefined,
            program: [`(${lang})${body}`, `(${lang}) ${body}`, `(${lang})   ${body}`, `(${lang})`],
          }),
        );
        expect(record.programs).toEqual([
          { language: lang, code: body },
          { language: lang, code: body },
          { language: lang, code: `  ${body}` },
          { language: lang, code: '' },
        ]);
      }

      const csharpRecord = normalizeRecord(
        recordWith({
          maple: undefined,
          mathematica: undefined,
          program: ['(C#)// comment', '(sh) echo 1'],
        }),
      );
      const rendered = oeisGetSequence.format!(
        buildSequenceOutput(csharpRecord, { outline: false }),
      )
        .map((b) => ('text' in b ? b.text : ''))
        .join('\n');
      expect(rendered).toContain('### `C#`');
      expect(rendered).toContain('### `sh`');
    });

    it('opens (R) on whitespace, EOL, and statement starters while rejecting continuation punctuation', () => {
      const starters = [
        'a<-1:10',
        'Z <- 1',
        '1:100',
        '_x',
        '# comment',
        '[1]',
        '(1+2)',
        '{ x <- 1 }',
        "'str'",
        '"str"',
      ];
      const record = normalizeRecord(
        recordWith({
          maple: undefined,
          mathematica: undefined,
          program: ['(R) 1:10', '(R)   indented', '(R)', ...starters.map((s) => `(R)${s}`)],
        }),
      );
      expect(record.programs).toEqual([
        { language: 'R', code: '1:10' },
        { language: 'R', code: '  indented' },
        { language: 'R', code: '' },
        ...starters.map((code) => ({ language: 'R', code })),
      ]);

      const continuations = [
        '(R)*2',
        '(R)^2',
        '(R)+1',
        '(R)-1',
        '(R)/2',
        '(R),',
        '(R);',
        '(R))',
        '(R)]',
        '(R)=1',
        '(R).foo',
      ];
      const kept = normalizeRecord(
        recordWith({
          maple: undefined,
          mathematica: undefined,
          program: ['(PARI) x = 1', ...continuations],
        }),
      );
      expect(kept.programs).toEqual([
        { language: 'PARI', code: ['x = 1', ...continuations].join('\n') },
      ]);
    });

    it('opens all six lowercase tags only on whitespace or EOL and rejects no-space forms', () => {
      const lowerTags = ['nauty', 'bc', 'sh', 'plantri', 'clingo', 'zsh'] as const;
      for (const lang of lowerTags) {
        const record = normalizeRecord(
          recordWith({
            maple: undefined,
            mathematica: undefined,
            program: [
              `(${lang}) cmd`,
              `(${lang})   indented`,
              `(${lang})\ttabbed`,
              `(${lang})`,
              `(${lang})x`,
              `(${lang})*2`,
              `(${lang}).foo`,
            ],
          }),
        );
        expect(record.programs).toEqual([
          { language: lang, code: 'cmd' },
          { language: lang, code: '  indented' },
          { language: lang, code: 'tabbed' },
          { language: lang, code: `(${lang})x\n(${lang})*2\n(${lang}).foo` },
        ]);
      }
    });
  });

  describe('links', () => {
    it('makes relative hrefs absolute against oeis.org and strips the tags', () => {
      const [first] = normalizeRecord(fibonacciRecordJson).links;
      expect(first).toEqual({
        text: 'Table of n, a(n) for n = 0..2000',
        urls: ['https://oeis.org/A000045/b000045.txt'],
      });
    });

    it('decodes entities in the text and in the href, and keeps absolute hrefs as they are', () => {
      const second = normalizeRecord(fibonacciRecordJson).links[1];
      expect(second?.text).toBe('Wikipedia, Fibonacci number & linear recurrences');
      expect(second?.urls).toEqual([
        'https://en.wikipedia.org/wiki/Fibonacci_number?x=1&y=2',
        'https://oeis.org/wiki/Index_entries_for_linear_recurrences',
      ]);
    });

    it('decodes named, decimal and hex entities and leaves unknown or invalid ones intact', () => {
      const [link] = normalizeRecord(
        recordWith({
          link: [
            '&lt;b&gt; &quot;q&quot; &#39;s&#39; &#x27;h&#x27; &apos;a&apos; &nbsp; &#1114112; &AMP;',
          ],
        }),
      ).links;
      expect(link?.text).toBe("<b> \"q\" 's' 'h' 'a' &nbsp; &#1114112; &");
    });

    it('returns a link line without an anchor as text with no URLs', () => {
      const [link] = normalizeRecord(recordWith({ link: ['Plain text line, no anchor.'] })).links;
      expect(link).toEqual({ text: 'Plain text line, no anchor.', urls: [] });
    });

    it('collects every anchor on a line and matches the tag case-insensitively', () => {
      const [link] = normalizeRecord(
        recordWith({
          link: ['<A HREF="/A000032">Lucas</A> and <a class="x" href="/A001045">Jacobsthal</a>'],
        }),
      ).links;
      expect(link?.urls).toEqual(['https://oeis.org/A000032', 'https://oeis.org/A001045']);
      expect(link?.text).toBe('Lucas and Jacobsthal');
    });

    it('skips an empty href', () => {
      const [link] = normalizeRecord(recordWith({ link: ['<a href="">nothing</a>'] })).links;
      expect(link?.urls).toEqual([]);
    });

    it('reads an href only inside the anchor tag that carries it', () => {
      const [link] = normalizeRecord(
        recordWith({ link: ['<a x <img href="https://example.org/i.png">image</a>'] }),
      ).links;
      expect(link?.urls).toEqual([]);
    });

    describe('URL schemes', () => {
      const linkOf = (line: string) => normalizeRecord(recordWith({ link: [line] })).links[0];

      it.each([
        ['javascript:', '<a href="javascript:alert(1)">run</a>'],
        ['JAVASCRIPT: in upper case', '<a href="JAVASCRIPT:alert(1)">run</a>'],
        ['JavaScript: in mixed case', '<a href="JavaScript:alert(1)">run</a>'],
        ['javascript: after leading whitespace', '<a href="  javascript:alert(1)">run</a>'],
        ['javascript: with a tab inside the scheme', '<a href="java&#9;script:alert(1)">run</a>'],
        ['javascript: written as an entity', '<a href="&#106;avascript:alert(1)">run</a>'],
        ['javascript: written as a hex entity', '<a href="&#x6A;avascript:alert(1)">run</a>'],
        ['data:', '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">run</a>'],
        ['DATA: in upper case', '<a href="DATA:text/plain,hi">run</a>'],
        ['mailto:', '<a href="mailto:someone@example.org">run</a>'],
        ['MAILTO: in upper case', '<a href="MAILTO:someone@example.org">run</a>'],
        ['ftp:', '<a href="ftp://example.org/file">run</a>'],
        ['file:', '<a href="file:///etc/passwd">run</a>'],
        ['vbscript:', '<a href="vbscript:msgbox(1)">run</a>'],
      ])('drops a %s href and keeps the link text', (_label, line) => {
        expect(linkOf(line)).toEqual({ text: 'run', urls: [] });
      });

      it('keeps http: and https: hrefs, in any case of the scheme', () => {
        const link = linkOf(
          '<a href="HTTPS://example.org/a">a</a> <a href="Http://example.org/b">b</a> <a href="http://example.org/c">c</a>',
        );
        expect(link?.urls).toEqual([
          'https://example.org/a',
          'http://example.org/b',
          'http://example.org/c',
        ]);
      });

      it('keeps a protocol-relative href as https', () => {
        expect(linkOf('<a href="//example.org/x">x</a>')?.urls).toEqual(['https://example.org/x']);
      });

      it('keeps the safe hrefs of a line and drops the others', () => {
        const link = linkOf(
          '<a href="javascript:a()">one</a> <a href="/A000032">two</a> <a href="data:x,y">three</a> <a href="https://example.org/ok">four</a> <a href="mailto:a@b.c">five</a>',
        );
        expect(link).toEqual({
          text: 'one two three four five',
          urls: ['https://oeis.org/A000032', 'https://example.org/ok'],
        });
      });

      it('yields urls: [] with the text kept when the only href is dropped', () => {
        expect(linkOf('See <a href="javascript:void(0)">the page</a> for details.')).toEqual({
          text: 'See the page for details.',
          urls: [],
        });
      });

      it('does not take a dropped href as the b-file URL', () => {
        const record = normalizeRecord(
          recordWith({ link: ['<a href="javascript:/A000045/b000045.txt">b</a>'] }),
        );
        expect(record.bFileUrl).toBeUndefined();
      });
    });
  });

  describe('bFileUrl', () => {
    const withLink = (link: string, base: RawRecord = fibonacciRecordJson) =>
      normalizeRecord(recordWith({ link: [link] }, base));

    it('is the absolute canonical URL when a link points at the entry b-file', () => {
      const record = normalizeRecord(fibonacciRecordJson);
      expect(record.bFileUrl).toBe('https://oeis.org/A000045/b000045.txt');
      expect(record.bFileRange).toEqual({ first: 0, last: 2000 });
    });

    it('accepts an absolute oeis.org or www.oeis.org href and normalizes it to https://oeis.org', () => {
      expect(withLink('<a href="https://oeis.org/A000045/b000045.txt">b</a>').bFileUrl).toBe(
        'https://oeis.org/A000045/b000045.txt',
      );
      expect(withLink('<a href="http://www.oeis.org/A000045/b000045.txt">b</a>').bFileUrl).toBe(
        'https://oeis.org/A000045/b000045.txt',
      );
    });

    it("is absent when the link is another entry's b-file, another host, or another path", () => {
      expect(withLink('<a href="/A000046/b000046.txt">b</a>').bFileUrl).toBeUndefined();
      expect(
        withLink('<a href="https://example.org/A000045/b000045.txt">b</a>').bFileUrl,
      ).toBeUndefined();
      expect(withLink('<a href="/A000045/list">list</a>').bFileUrl).toBeUndefined();
    });

    it('is absent when the record has no links', () => {
      expect(normalizeRecord(recordWith({ link: undefined })).bFileUrl).toBeUndefined();
    });

    it('uses the seven-digit form for a seven-digit A-number', () => {
      const record = normalizeRecord(
        recordWith({ number: 1234567, link: ['<a href="/A1234567/b1234567.txt">b</a>'] }),
      );
      expect(record.aNumber).toBe('A1234567');
      expect(record.bFileUrl).toBe('https://oeis.org/A1234567/b1234567.txt');
      expect(record).not.toHaveProperty('bFileRange');
    });

    it.each(capturedBFileLinkCases)(
      'parses captured %s b-file link to its expected bFileRange',
      (aNumber, line, expectedRange) => {
        const record = normalizeRecord(
          recordWith({ number: Number(aNumber.slice(1)), link: [line] }),
        );
        expect(record.bFileUrl).toBe(`https://oeis.org/${aNumber}/b${aNumber.slice(1)}.txt`);
        expect(record.bFileRange).toEqual(expectedRange);
      },
    );

    it('parses negative-to-negative ranges and HTML tags inside the b-file link text', () => {
      expect(
        normalizeRecord(
          recordWith({
            data: '0,1,1,2,3,5,8,13,21,34',
            link: ['<a href="/A000045/b000045.txt">Table of n, a(n) for n = -10..-1</a>'],
          }),
        ).bFileRange,
      ).toEqual({ first: -10, last: -1 });
      expect(
        withLink('<a href="/A000045/b000045.txt">Table of <i>n</i> = 0..1000</a>').bFileRange,
      ).toEqual({ first: 0, last: 1000 });
    });

    it.each([
      ['reversed bounds (first > last)', 'n = 100..50'],
      ['bound past MAX_SAFE_INTEGER', 'n = 0..9007199254740992'],
      ['comma-formatted upper bound', 'n = 0..10,000'],
      ['exponentiated upper bound', 'Table of n, a(n) for n = 0..10^4'],
      ['expression upper bound', 'Table of n, a(n) for n = 0..2^16-1'],
      ['product upper bound', 'Table of n, a(n) for n = 0..2*10^4'],
      ['scientific-notation upper bound', 'Table of n, a(n) for n = 0..1e4'],
      ['underscore-grouped upper bound', 'Table of n, a(n) for n = 0..10_000'],
      ['decimal upper bound', 'Table of n, a(n) for n = 0..10.5'],
      ['sum upper bound', 'Table of n, a(n) for n = 0..100+50'],
      ['flattened triangle row range (A084938)', 'Rows n = 0..100 of triangle, flattened'],
      ['flattened triangle row range (A156722)', 'Rows n = 0..30 of the triangle, flattened'],
      ['no range in text', 'The first 100000 terms'],
    ])('omits bFileRange while keeping bFileUrl for %s', (_label, text) => {
      const record = withLink(`<a href="/A000045/b000045.txt">${text}</a>`);
      expect(record.bFileUrl).toBe('https://oeis.org/A000045/b000045.txt');
      expect(record).not.toHaveProperty('bFileRange');
    });

    it('keeps a term-index range when a parenthetical row range follows it (A232633) or an author dash follows it', () => {
      const withRows = withLink(
        '<a href="/A000045/b000045.txt">Table of n, a(n) for n = 1..14000</a> (rows n = 1..300, flattened.)',
      );
      expect(withRows.bFileRange).toEqual({ first: 1, last: 14000 });

      const withDashAuthor = withLink(
        '<a href="/A000045/b000045.txt">Table of n, a(n) for n = 0..1000</a> - _N. J. A. Sloane_',
      );
      expect(withDashAuthor.bFileRange).toEqual({ first: 0, last: 1000 });

      // A malformed primary range must not fall through to a later parenthetical sub-range.
      const malformedPrimary = withLink(
        '<a href="/A000045/b000045.txt">Table of n, a(n) for n = 0..10^4</a> (first terms for n = 0..100)',
      );
      expect(malformedPrimary.bFileUrl).toBe('https://oeis.org/A000045/b000045.txt');
      expect(malformedPrimary).not.toHaveProperty('bFileRange');
    });

    it('never reads bFileRange from an unrelated link, another entry b-file, or a non-OEIS host', () => {
      const record = normalizeRecord(
        recordWith({
          link: [
            '<a href="https://example.org/table">Table for n = 0..100</a>',
            '<a href="/A000046/b000046.txt">Table for n = 0..500</a>',
            '<a href="https://example.org/A000045/b000045.txt">Table for n = 0..999</a>',
            '<a href="javascript:/A000045/b000045.txt">Table for n = 0..888</a>',
          ],
        }),
      );
      expect(record).not.toHaveProperty('bFileUrl');
      expect(record).not.toHaveProperty('bFileRange');

      const withRangeLessOwn = normalizeRecord(
        recordWith({
          link: [
            '<a href="https://example.org/table">Table for n = 0..100</a>',
            '<a href="/A000045/b000045.txt">The first 2000 terms</a>',
          ],
        }),
      );
      expect(withRangeLessOwn.bFileUrl).toBe('https://oeis.org/A000045/b000045.txt');
      expect(withRangeLessOwn).not.toHaveProperty('bFileRange');
    });

    it('takes the first valid range across multiple links pointing at the entry b-file', () => {
      const firstValid = normalizeRecord(
        recordWith({
          link: [
            '<a href="/A000045/b000045.txt">The first 2000 terms</a>',
            '<a href="/A000045/b000045.txt">Table of n, F(n) for n = 0..2000</a>',
            '<a href="/A000045/b000045.txt">Mirror for n = 0..5000</a>',
          ],
        }),
      );
      expect(firstValid.bFileUrl).toBe('https://oeis.org/A000045/b000045.txt');
      expect(firstValid.bFileRange).toEqual({ first: 0, last: 2000 });
    });

    it('keeps valid bFileRange values at boundary lengths, empty data, max safe bounds, and words merely ending in excluded nouns', () => {
      const zeroTerm = normalizeRecord(
        recordWith({
          data: '',
          link: ['<a href="/A000045/b000045.txt">Table of n, a(n) for n = 0..0</a>'],
        }),
      );
      expect(zeroTerm.bFileRange).toEqual({ first: 0, last: 0 });

      const oneTermExact = normalizeRecord(
        recordWith({
          data: '1',
          link: ['<a href="/A000045/b000045.txt">Table of n, a(n) for n = 5..5</a>'],
        }),
      );
      expect(oneTermExact.bFileRange).toEqual({ first: 5, last: 5 });

      const maxSafe = normalizeRecord(
        recordWith({
          data: '1,2,3',
          link: ['<a href="/A000045/b000045.txt">Table of n, a(n) for n = 0..9007199254740991</a>'],
        }),
      );
      expect(maxSafe.bFileRange).toEqual({ first: 0, last: Number.MAX_SAFE_INTEGER });

      for (const label of [
        'Table of n, a(n) for n = 1..8253 (rows for n = 1..985 flattened)',
        'Table of n, a(n) for n = 1..10011 (T(n,k) for n+k <= 142).',
        'First 100 rows, n = 0..5050',
        'Count of arrows n = 0..100',
        'Number of players n = 0..100',
        'Table of n, T(n) for n = 0..100',
      ]) {
        expect(withLink(`<a href="/A000045/b000045.txt">${label}</a>`).bFileRange).toBeDefined();
      }
    });

    it.each(capturedBFileRangeCases)(
      'evaluates captured %s (%d terms) to its expected bFileRange and renders both surfaces consistently',
      (aNumber, termCount, line, expectedRange) => {
        const data = Array.from({ length: termCount }, (_, i) => String(i)).join(',');
        const record = normalizeRecord(
          recordWith({ number: Number(aNumber.slice(1)), data, link: [line] }),
        );
        const expectedUrl = `https://oeis.org/${aNumber}/b${aNumber.slice(1)}.txt`;
        expect(record.bFileUrl).toBe(expectedUrl);
        if (expectedRange) {
          expect(record.bFileRange).toEqual(expectedRange);
          expect(bFileLine(record.bFileUrl, record.bFileRange)).toBe(
            `**b-file:** ${expectedUrl} (n = ${expectedRange.first}..${expectedRange.last})`,
          );
        } else {
          expect(record).not.toHaveProperty('bFileRange');
          expect(bFileLine(record.bFileUrl, record.bFileRange)).toBe(`**b-file:** ${expectedUrl}`);
        }
        const rendered = oeisGetSequence.format!(buildSequenceOutput(record, { outline: false }))
          .map((b) => ('text' in b ? b.text : ''))
          .join('\n');
        expect(rendered).toContain(bFileLine(record.bFileUrl, record.bFileRange)!);
      },
    );

    it.each([
      ['Antidiagonals n =', 'Antidiagonals n = 0..140, flattened'],
      ['Antidiagonals for n =', 'Antidiagonals for n = 0..200, flattened'],
      ['Antidiagonal n for n =', 'Antidiagonal n for n = 0..200'],
      ['Anti-diagonals n =', 'Anti-diagonals n = 0..140, flattened'],
      ['lowercase antidiagonals for', 'antidiagonals for n = 0..140'],
      ['Diagonals n =', 'Diagonals n = 0..200, flattened'],
      ['Diagonals for n =', 'Diagonals for n = 0..200'],
      ['Diagonal n for n =', 'Diagonal n for n = 0..200'],
      ['Rows for n =', 'Rows for n = 0..100'],
      ['Row n for n =', 'Row n for n = 0..100.'],
      ['Rows range for n =', 'Rows 1..36 for n = 1..100 and k = 1..n flattened'],
      ['Rows dash-range for n =', 'Rows 0-50 for n = 0..100'],
      ['Rows with HTML tag', 'Row <i>n</i> for <i>n</i> = 0..100'],
      ['Rows with CRLF whitespace', 'Rows\r\nfor\r\nn = 0..100'],
      ['Columns n =', 'Columns n = 0..500, flattened'],
      ['Columns for n =', 'Columns for n = 0..500'],
      ['Column n for n =', 'Column n for n = 0..500'],
      ['Triangles n =', 'Triangles n = 1..100, flattened'],
      ['Triangles for n =', 'Triangles for n = 1..100'],
      ['Triangle n for n =', 'Triangle n for n = 1..100'],
      ['Layers n =', 'Layers n = 0..100, flattened'],
      ['Layers for n =', 'Layers for n = 0..100'],
      ['Layer n for n =', 'Layer n for n = 0..100'],
      ['Table of T(n,k) for', 'Table of T(n,k) for n = 1..100'],
      ['Table of T(n, k) for', 'Table of T(n, k) for n = 1..100'],
      ['Table of T(n,k), n =', 'Table of T(n,k), n = 1..100'],
      ['Table of T(n,k) n =', 'Table of T(n,k) n = 1..100'],
      ['Table of A(n,k) for', 'Table of A(n,k) for n = 0..100'],
      ['Table of A(n, k), for', 'Table of A(n, k), for n = 0..100'],
      ['Table of a(n,k) for', 'Table of a(n,k) for n = 0..100'],
    ])(
      'omits bFileRange for non-index wording (%s) even when span >= terms.length',
      (_label, text) => {
        const record = withLink(`<a href="/A000045/b000045.txt">${text}</a>`);
        expect(record.bFileUrl).toBe('https://oeis.org/A000045/b000045.txt');
        expect(record).not.toHaveProperty('bFileRange');
      },
    );

    it('omits bFileRange when last - first + 1 < terms.length and keeps exact equality boundaries', () => {
      const withTerms = (count: number, range: string) =>
        normalizeRecord(
          recordWith({
            data: Array.from({ length: count }, (_, i) => String(i)).join(','),
            link: [`<a href="/A000045/b000045.txt">Table of n, a(n) for n = ${range}</a>`],
          }),
        );

      expect(withTerms(10, '-10..-1').bFileRange).toEqual({ first: -10, last: -1 });
      expect(withTerms(11, '-10..-1')).not.toHaveProperty('bFileRange');
      expect(withTerms(20, '5..23')).not.toHaveProperty('bFileRange');
      expect(withTerms(20, '5..24').bFileRange).toEqual({ first: 5, last: 24 });
      expect(withTerms(100, '1..99')).not.toHaveProperty('bFileRange');
      expect(withTerms(100, '1..100').bFileRange).toEqual({ first: 1, last: 100 });
      expect(withTerms(2, '0..0')).not.toHaveProperty('bFileRange');
      expect(withTerms(2, '0..1').bFileRange).toEqual({ first: 0, last: 1 });
    });

    it('does not fall through from a rejected primary range to a parenthetical range, but checks later own-b-file links', () => {
      const wordingWithParen = withLink(
        '<a href="/A000045/b000045.txt">Antidiagonals n = 0..140</a> (terms n = 0..10000)',
      );
      expect(wordingWithParen.bFileUrl).toBe('https://oeis.org/A000045/b000045.txt');
      expect(wordingWithParen).not.toHaveProperty('bFileRange');

      const shortWithParen = withLink(
        '<a href="/A000045/b000045.txt">Table of n, a(n) for n = 0..5</a> (extra n = 0..10000)',
      );
      expect(shortWithParen.bFileUrl).toBe('https://oeis.org/A000045/b000045.txt');
      expect(shortWithParen).not.toHaveProperty('bFileRange');

      const secondLinkValid = normalizeRecord(
        recordWith({
          link: [
            '<a href="/A000045/b000045.txt">Antidiagonals n = 0..140, flattened</a>',
            '<a href="/A000045/b000045.txt">Table of n, a(n) for n = 0..10010</a>',
          ],
        }),
      );
      expect(secondLinkValid.bFileRange).toEqual({ first: 0, last: 10010 });
    });
  });

  describe('hrefs in contributor text', () => {
    it('removes every non-web href from every text section, in any quoting, and keeps the rest verbatim', () => {
      const unsafe = [
        'See <a href="javascript:alert(1)">A000032</a>.',
        "See <a href='data:text/html,<b>x</b>'>A000032</a>.",
        'See <a HREF=javascript:alert(2)>A000032</a>.',
        'See <a href="&#106;avascript:alert(3)">A000032</a>.',
      ];
      const record = normalizeRecord(
        recordWith({
          name: unsafe[0],
          author: unsafe[1],
          comment: unsafe,
          formula: unsafe,
          example: unsafe,
          reference: unsafe,
          xref: unsafe,
          ext: unsafe,
          maple: unsafe,
          mathematica: unsafe,
          program: unsafe,
        }),
      );
      expect(JSON.stringify(record)).not.toMatch(/javascript|data:|&#106;/i);
      expect(record.crossReferences).toEqual(Array(4).fill('See <a>A000032</a>.'));
      expect(record.name).toBe('See <a>A000032</a>.');
    });

    it('keeps web hrefs, relative ones included, exactly as written', () => {
      const lines = [
        'Cf. <a href="/A000032" title="Lucas">A000032</a>, <a href=\'https://example.org/x\'>x</a>.',
      ];
      expect(normalizeRecord(recordWith({ xref: lines, comment: lines })).comments).toEqual(lines);
    });

    it('leaves comparison operators and program code without an href untouched', () => {
      const code = ['a(n) = if(0<a && b>c, 1<<n, n>>1); /* hrefs elsewhere */'];
      expect(normalizeRecord(recordWith({ program: code, formula: code })).formulas).toEqual(code);
    });

    it('removes an href that entity decoding exposes in link text', () => {
      const [link] = normalizeRecord(
        recordWith({ link: ['&lt;a href=&quot;javascript:x&quot;&gt;Evil&lt;/a&gt;'] }),
      ).links;
      expect(link?.text).toBe('<a>Evil</a>');
    });

    it('removes the whole whitespace run before a dropped href', () => {
      const comment = ['<a \t href="javascript:x" title="t">A000032</a>'];
      expect(normalizeRecord(recordWith({ comment })).comments).toEqual([
        '<a title="t">A000032</a>',
      ]);
    });
  });

  describe('long contributor lines', () => {
    const MIB = 1024 * 1024;

    it.each([
      ['a whitespace run in a comment', { comment: [`${' '.repeat(MIB - 1)}x`] }],
      ['a run of "<" in a link line', { link: ['<'.repeat(MIB)] }],
      ['a run of "<a " in a link line', { link: ['<a '.repeat(MIB / 4)] }],
      [
        'repeated non-index prefixes before a b-file range',
        { link: [`<a href="/A000045/b000045.txt">${'rows '.repeat(MIB / 5)}n = 0..1000</a>`] },
      ],
      [
        'long whitespace between an excluded prefix and a b-file range',
        { link: [`<a href="/A000045/b000045.txt">Rows${' '.repeat(MIB)}n = 0..1000</a>`] },
      ],
      [
        'a long unclosed program tag opener',
        { program: [`(${'A'.repeat(MIB - 1)}`, `(R)${'*'.repeat(MIB - 3)}`] },
      ],
    ])('normalizes 1 MiB of %s in linear time', { timeout: 0 }, (_shape, override) => {
      const raw = recordWith(override);
      expect(cpuMs(() => normalizeRecord(raw))).toBeLessThan(1_000);
    });

    it('scales bFileRange prefix and range scanning linearly across a 64x size span on adversarial shapes', {
      timeout: 0,
    }, () => {
      const bLink = (body: string) => `<a href="/A000045/b000045.txt">${body}</a>`;
      const shapes: readonly {
        build: (chars: number) => string;
        expected: { first: number; last: number } | undefined;
      }[] = [
        // Repeated openers
        {
          build: (n) => bLink(`${'rows '.repeat(Math.floor(n / 5))}n = 0..1000`),
          expected: undefined,
        },
        {
          build: (n) => bLink(`${'Table of T(n,k) for '.repeat(Math.floor(n / 20))}n = 0..1000`),
          expected: undefined,
        },
        {
          build: (n) => bLink('n = 0.. '.repeat(Math.floor(n / 8))),
          expected: undefined,
        },
        // Nested openers
        {
          build: (n) => bLink(`${'('.repeat(n)}T(n,k) for n = 0..1000`),
          expected: undefined,
        },
        {
          build: (n) => bLink(`${'T('.repeat(Math.floor(n / 2))}n,k) for n = 0..1000`),
          expected: undefined,
        },
        // Overlapping prefixes
        {
          build: (n) => bLink(`${'Rows 1..2 for '.repeat(Math.floor(n / 14))}n = 0..1000`),
          expected: undefined,
        },
        {
          build: (n) => bLink(`${'antidiagonals '.repeat(Math.floor(n / 14))}x n = 0..1000`),
          expected: { first: 0, last: 1000 },
        },
        {
          build: (n) =>
            bLink(
              `rows ${'1'.repeat(Math.floor(n / 2))}-${'2'.repeat(Math.floor(n / 2))} x n = 0..1000`,
            ),
          expected: { first: 0, last: 1000 },
        },
        // Unclosed opener + long run
        {
          build: (n) => bLink(`Rows${' '.repeat(n)}n = 0..1000`),
          expected: undefined,
        },
        {
          build: (n) => bLink(`n = ${'0'.repeat(n)}x`),
          expected: undefined,
        },
        {
          build: (n) => bLink(`T(n,k${' '.repeat(n)}n = 0..1000`),
          expected: { first: 0, last: 1000 },
        },
        // Both line-break shapes
        {
          build: (n) => bLink(`${'rows '.repeat(Math.floor(n / 5))}\ny`),
          expected: undefined,
        },
        {
          build: (n) => bLink(`Rows${'  \r\n'.repeat(Math.floor(n / 4))}n = 0..1000`),
          expected: undefined,
        },
        {
          build: (n) => bLink('  \r\n'.repeat(Math.floor(n / 4))),
          expected: undefined,
        },
      ];

      // Keep total per-string size below Bun's ~80k regex switch while spanning 64x.
      const sizes = [1_000, 8_000, 64_000];
      const SPAN = 64;
      const SAMPLES = 5;
      const REPEAT = 5;
      const batches = sizes.map((n) =>
        shapes.map(({ build, expected }) => ({
          expected,
          raw: recordWith({ link: [build(n)] }),
        })),
      );

      for (const batch of batches) {
        for (const { expected, raw } of batch) {
          const record = normalizeRecord(raw);
          expect(record.bFileUrl).toBe('https://oeis.org/A000045/b000045.txt');
          if (expected) expect(record.bFileRange).toEqual(expected);
          else expect(record).not.toHaveProperty('bFileRange');
        }
      }

      const spent = sizes.map((): number[] => []);
      for (let sample = 0; sample < SAMPLES; sample++) {
        batches.forEach((batch, idx) => {
          spent[idx]?.push(
            cpuMs(() => {
              for (let r = 0; r < REPEAT; r++) {
                for (const { raw } of batch) normalizeRecord(raw);
              }
            }),
          );
        });
      }

      const fastest = spent.map((s) => Math.min(...s));
      const smallest = fastest[0] ?? Number.NaN;
      const largest = fastest.at(-1) ?? Number.NaN;
      expect(largest / Math.max(smallest, 0.05)).toBeLessThan(SPAN * 4);
      expect(largest / REPEAT).toBeLessThan(150);
    });

    it('scales program tag matching linearly across a 64x size span on adversarial shapes', {
      timeout: 0,
    }, () => {
      const shapes: readonly {
        build: (chars: number) => string[];
        verify: (programs: ReturnType<typeof normalizeRecord>['programs'], chars: number) => void;
      }[] = [
        // Repeated openers (single line and multi-line)
        {
          build: (n) => ['(PARI)a'.repeat(Math.floor(n / 7))],
          verify: (programs, n) => {
            const count = Math.floor(n / 7);
            expect(programs).toEqual([
              { language: 'PARI', code: `a${'(PARI)a'.repeat(count - 1)}` },
            ]);
          },
        },
        {
          build: (n) => Array.from({ length: Math.floor(n / 10) }, () => '(Magma)[1]'),
          verify: (programs, n) => {
            const count = Math.floor(n / 10);
            expect(programs).toHaveLength(count);
            expect(programs[0]).toEqual({ language: 'Magma', code: '[1]' });
            expect(programs.at(-1)).toEqual({ language: 'Magma', code: '[1]' });
          },
        },
        // Nested openers
        {
          build: (n) => [`${'('.repeat(n)}Magma)x`],
          verify: (programs, n) => {
            expect(programs).toEqual([{ code: `${'('.repeat(n)}Magma)x` }]);
          },
        },
        {
          build: (n) => [`${'(('.repeat(Math.floor(n / 2))}R)a`],
          verify: (programs, n) => {
            expect(programs).toEqual([{ code: `${'(('.repeat(Math.floor(n / 2))}R)a` }]);
          },
        },
        // Overlapping prefixes
        {
          build: (n) => [`${'(Magma'.repeat(Math.floor(n / 6))})x`],
          verify: (programs, n) => {
            expect(programs).toEqual([{ code: `${'(Magma'.repeat(Math.floor(n / 6))})x` }]);
          },
        },
        {
          build: (n) => [`${'(GW-BASIC'.repeat(Math.floor(n / 9))})x`],
          verify: (programs, n) => {
            expect(programs).toEqual([{ code: `${'(GW-BASIC'.repeat(Math.floor(n / 9))})x` }]);
          },
        },
        {
          build: (n) => [`${'(plantri'.repeat(Math.floor(n / 8))}) `],
          verify: (programs, n) => {
            expect(programs).toEqual([{ code: `${'(plantri'.repeat(Math.floor(n / 8))}) ` }]);
          },
        },
        // Unclosed opener + long run
        {
          build: (n) => [`(${'A'.repeat(n)}`],
          verify: (programs, n) => {
            expect(programs).toEqual([{ code: `(${'A'.repeat(n)}` }]);
          },
        },
        {
          build: (n) => [`(R)${'*'.repeat(n)}`],
          verify: (programs, n) => {
            expect(programs).toEqual([{ code: `(R)${'*'.repeat(n)}` }]);
          },
        },
        // Both line-break shapes
        {
          build: (n) => [`${'(Magma) '.repeat(Math.floor(n / 8))}\ny`],
          verify: (programs, n) => {
            const count = Math.floor(n / 8);
            expect(programs).toEqual([
              { language: 'Magma', code: `${'(Magma) '.repeat(count - 1)}\ny` },
            ]);
          },
        },
        {
          build: (n) => ['  \r\n'.repeat(Math.floor(n / 4))],
          verify: (programs, n) => {
            expect(programs).toEqual([{ code: '  \r\n'.repeat(Math.floor(n / 4)) }]);
          },
        },
      ];

      const sizes = [1_000, 8_000, 64_000];
      const SPAN = 64;
      const SAMPLES = 5;
      const REPEAT = 5;
      const batches = sizes.map((n) =>
        shapes.map(({ build, verify }) => ({
          n,
          raw: recordWith({ maple: undefined, mathematica: undefined, program: build(n) }),
          verify,
        })),
      );

      for (const batch of batches) {
        for (const { n, raw, verify } of batch) {
          verify(normalizeRecord(raw).programs, n);
        }
      }

      const spent = sizes.map((): number[] => []);
      for (let sample = 0; sample < SAMPLES; sample++) {
        batches.forEach((batch, idx) => {
          spent[idx]?.push(
            cpuMs(() => {
              for (let r = 0; r < REPEAT; r++) {
                for (const { raw } of batch) normalizeRecord(raw);
              }
            }),
          );
        });
      }

      const fastest = spent.map((s) => Math.min(...s));
      const smallest = fastest[0] ?? Number.NaN;
      const largest = fastest.at(-1) ?? Number.NaN;
      expect(largest / Math.max(smallest, 0.05)).toBeLessThan(SPAN * 4);
      expect(largest / REPEAT).toBeLessThan(150);
    });
  });
});
