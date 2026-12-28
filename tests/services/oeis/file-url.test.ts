/**
 * @fileoverview Unit tests for OEIS linked file URL allowlisting, canonicalization, userinfo
 * masking, b-file redirection, and linear-time validation.
 * @module tests/services/oeis/file-url.test
 */

import { describe, expect, it } from 'vitest';
import { maskUrlUserinfo, parseOeisFileUrl } from '@/services/oeis/file-url.js';
import { cpuMs } from '../../fixtures/cpu-time.js';

describe('parseOeisFileUrl', () => {
  describe('valid URLs and canonicalization', () => {
    it.each([
      [
        'canonical https URL',
        'https://oeis.org/A000105/a000105.py.txt',
        {
          ok: true,
          url: 'https://oeis.org/A000105/a000105.py.txt',
          aNumber: 'A000105',
          filename: 'a000105.py.txt',
          isHtmlPath: false,
        },
      ],
      [
        'trims whitespace, upgrades http + www, uppercases lowercase a-number, preserves filename case',
        '  HTTP://WWW.OEIS.ORG/a000105/A000105.Py.Txt  ',
        {
          ok: true,
          url: 'https://oeis.org/A000105/A000105.Py.Txt',
          aNumber: 'A000105',
          filename: 'A000105.Py.Txt',
          isHtmlPath: false,
        },
      ],
      [
        'accepts explicit default port 443 on https and drops it',
        'https://oeis.org:443/A000105/a000105.py.txt',
        {
          ok: true,
          url: 'https://oeis.org/A000105/a000105.py.txt',
          aNumber: 'A000105',
          filename: 'a000105.py.txt',
          isHtmlPath: false,
        },
      ],
      [
        'accepts explicit default port 80 on http and normalizes to https without port',
        'http://www.oeis.org:80/a000105/a000105.py.txt',
        {
          ok: true,
          url: 'https://oeis.org/A000105/a000105.py.txt',
          aNumber: 'A000105',
          filename: 'a000105.py.txt',
          isHtmlPath: false,
        },
      ],
      [
        'accepts 7-digit A-numbers',
        'https://oeis.org/a1234567/program.gp',
        {
          ok: true,
          url: 'https://oeis.org/A1234567/program.gp',
          aNumber: 'A1234567',
          filename: 'program.gp',
          isHtmlPath: false,
        },
      ],
      [
        'allows safe percent-encoded spaces, UTF-8, and literal percent sign (%25)',
        'https://oeis.org/A000105/100%25%20caf%C3%A9.txt',
        {
          ok: true,
          url: 'https://oeis.org/A000105/100%25%20caf%C3%A9.txt',
          aNumber: 'A000105',
          filename: '100%25%20caf%C3%A9.txt',
          isHtmlPath: false,
        },
      ],
      [
        'allows a different entry b-file filename or suffixed b-file variant',
        'https://oeis.org/A000105/b000045.txt',
        {
          ok: true,
          url: 'https://oeis.org/A000105/b000045.txt',
          aNumber: 'A000105',
          filename: 'b000045.txt',
          isHtmlPath: false,
        },
      ],
      [
        'allows suffixed b-file filename under the same A-number',
        'https://oeis.org/A000105/b000105_2.txt',
        {
          ok: true,
          url: 'https://oeis.org/A000105/b000105_2.txt',
          aNumber: 'A000105',
          filename: 'b000105_2.txt',
          isHtmlPath: false,
        },
      ],
      [
        'allows @ inside the filename when the authority has no userinfo',
        'https://oeis.org/A000105/note@v2.txt',
        {
          ok: true,
          url: 'https://oeis.org/A000105/note@v2.txt',
          aNumber: 'A000105',
          filename: 'note@v2.txt',
          isHtmlPath: false,
        },
      ],
    ])('%s', (_label, input, expected) => {
      expect(parseOeisFileUrl(input)).toEqual(expected);
    });

    it.each([
      ['a000108.html', true],
      ['a000108.HTML', true],
      ['page.htm', true],
      ['page.HTM', true],
      ['page.xhtml', true],
      ['page.XHTML', true],
      ['page.shtml', true],
      ['page.SHTML', true],
      ['a000108.html.txt', false],
      ['a000108.shtm', false],
      ['a000108.xhtm', false],
      ['a000108.sxhtml', false],
      ['a000108.html.', false],
      ['html', false],
      ['a000105.py.txt', false],
    ])('sets isHtmlPath=%s for filename %s', (filename, isHtmlPath) => {
      const result = parseOeisFileUrl(`https://oeis.org/A000108/${filename}`);
      expect(result).toMatchObject({ ok: true, isHtmlPath });
    });
  });

  describe('entry b-file rejection', () => {
    it.each([
      ['canonical lowercase b-file', 'https://oeis.org/A000105/b000105.txt', 'A000105'],
      [
        'uppercase filename + lowercase a-number + http/www',
        'http://www.oeis.org/a000105/B000105.TXT',
        'A000105',
      ],
      ['7-digit A-number b-file', 'https://oeis.org/A1234567/b1234567.txt', 'A1234567'],
      ['percent-encoded b letter (%62)', 'https://oeis.org/A000105/%62000105.txt', 'A000105'],
    ])('detects %s and returns kind: bfile', (_label, input, aNumber) => {
      expect(parseOeisFileUrl(input)).toEqual({
        ok: false,
        kind: 'bfile',
        aNumber,
        maskedUrl: input.trim(),
      });
    });

    it('rejects a credentialed b-file URL as invalid with masked userinfo, not kind: bfile', () => {
      const result = parseOeisFileUrl('https://alice:topsecret@oeis.org/A000105/b000105.txt');
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected rejection');
      expect(result.kind).toBe('invalid');
      expect(result.maskedUrl).not.toContain('alice');
      expect(result.maskedUrl).not.toContain('topsecret');
    });
  });

  describe('pre-fetch rejections', () => {
    it.each([
      ['empty string', ''],
      ['whitespace only', '   \t\n  '],
      ['non-OEIS host', 'https://example.com/A000105/a000105.py.txt'],
      ['host suffix spoof', 'https://oeis.org.evil.com/A000105/a000105.py.txt'],
      ['host prefix spoof', 'https://evil-oeis.org/A000105/a000105.py.txt'],
      ['other subdomain', 'https://files.oeis.org/A000105/a000105.py.txt'],
      ['trailing dot on host', 'https://oeis.org./A000105/a000105.py.txt'],
      ['ftp scheme', 'ftp://oeis.org/A000105/a000105.py.txt'],
      ['javascript scheme', 'javascript:alert(1)'],
      ['file scheme', 'file:///etc/passwd'],
      ['data URI', 'data:text/plain,hello'],
      ['missing scheme', 'oeis.org/A000105/a000105.py.txt'],
      ['scheme without double slash', 'https:oeis.org/A000105/a000105.py.txt'],
      ['triple slash after scheme', 'https:///oeis.org/A000105/a000105.py.txt'],
      ['non-default port 8080', 'https://oeis.org:8080/A000105/a000105.py.txt'],
      ['port 80 on https', 'https://oeis.org:80/A000105/a000105.py.txt'],
      ['port 443 on http', 'http://oeis.org:443/A000105/a000105.py.txt'],
      ['query string', 'https://oeis.org/A000105/a000105.py.txt?raw=1'],
      ['bare trailing question mark', 'https://oeis.org/A000105/a000105.py.txt?'],
      ['fragment', 'https://oeis.org/A000105/a000105.py.txt#L10'],
      ['bare trailing hash', 'https://oeis.org/A000105/a000105.py.txt#'],
      ['backslash in path', 'https://oeis.org/A000105\\a000105.py.txt'],
      ['backslash after host', 'https://oeis.org\\A000105/a000105.py.txt'],
      ['root path only', 'https://oeis.org/'],
      ['entry without filename', 'https://oeis.org/A000105'],
      ['entry directory trailing slash', 'https://oeis.org/A000105/'],
      ['double leading slash', 'https://oeis.org//A000105/a000105.py.txt'],
      ['double interior slash', 'https://oeis.org/A000105//a000105.py.txt'],
      ['nested subdirectory', 'https://oeis.org/A000105/sub/a000105.py.txt'],
      ['non-A-number prefix', 'https://oeis.org/index/a000105.py.txt'],
      ['5-digit A-number', 'https://oeis.org/A00105/a000105.py.txt'],
      ['8-digit A-number', 'https://oeis.org/A00000105/a000105.py.txt'],
      ['single dot filename', 'https://oeis.org/A000105/.'],
      ['double dot filename', 'https://oeis.org/A000105/..'],
      ['dot traversal inside path', 'https://oeis.org/A000105/sub/../a000105.py.txt'],
      ['current-dir segment in path', 'https://oeis.org/A000105/./a000105.py.txt'],
      ['leading traversal segment', 'https://oeis.org/foo/../A000105/a000105.py.txt'],
      ['encoded dot %2e', 'https://oeis.org/A000105/%2e'],
      ['encoded uppercase dot %2E inside name', 'https://oeis.org/A000105/a%2Etxt'],
      ['encoded double dot %2e%2e', 'https://oeis.org/A000105/%2e%2e'],
      ['encoded slash %2f', 'https://oeis.org/A000105/a%2fb.txt'],
      ['encoded uppercase slash %2F', 'https://oeis.org/A000105/a%2Fb.txt'],
      ['encoded backslash %5c', 'https://oeis.org/A000105/a%5cb.txt'],
      ['encoded uppercase backslash %5C', 'https://oeis.org/A000105/a%5Cb.txt'],
      ['encoded NUL %00', 'https://oeis.org/A000105/a%00.txt'],
      ['encoded LF %0a', 'https://oeis.org/A000105/a%0a.txt'],
      ['encoded control %1f', 'https://oeis.org/A000105/a%1f.txt'],
      ['encoded DEL %7f', 'https://oeis.org/A000105/a%7f.txt'],
      ['double-encoded dot %252e', 'https://oeis.org/A000105/a%252e.txt'],
      ['double-encoded slash %252f', 'https://oeis.org/A000105/a%252fb.txt'],
      ['double-encoded backslash %255c', 'https://oeis.org/A000105/a%255cb.txt'],
      ['double-encoded NUL %2500', 'https://oeis.org/A000105/a%2500.txt'],
      ['malformed bare percent', 'https://oeis.org/A000105/a%.txt'],
      ['truncated percent escape', 'https://oeis.org/A000105/a%2'],
      ['non-hex percent escape', 'https://oeis.org/A000105/a%ZZ.txt'],
      ['invalid UTF-8 percent sequence', 'https://oeis.org/A000105/a%c0%af.txt'],
      ['raw NUL control character', 'https://oeis.org/A000105/a\u0000.txt'],
      ['raw tab control character', 'https://oeis.org/A000105/a\t.txt'],
      ['raw LF control character', 'https://oeis.org/A000105/a\n.txt'],
      ['raw CR control character', 'https://oeis.org/A000105/a\r.txt'],
      ['raw DEL control character', 'https://oeis.org/A000105/a\u007f.txt'],
      ['bare @ empty userinfo', 'https://@oeis.org/A000105/a000105.py.txt'],
    ])('rejects %s', (_label, input) => {
      const result = parseOeisFileUrl(input);
      expect(result.ok).toBe(false);
      if (result.ok || result.kind !== 'invalid') throw new Error('expected invalid rejection');
      expect(result.detail.length).toBeGreaterThan(0);
    });
  });

  describe('userinfo masking and leak prevention', () => {
    it.each([
      [
        'standard user:pass',
        'https://alice:S3cr3tPass@oeis.org/A000105/a000105.py.txt',
        ['alice', 'S3cr3tPass'],
        'https://REDACTED@oeis.org/A000105/a000105.py.txt',
      ],
      [
        'password containing @',
        'https://alice:p@ssw0rd@oeis.org/A000105/a000105.py.txt',
        ['alice', 'p@ssw0rd', 'ssw0rd'],
        'https://REDACTED@oeis.org/A000105/a000105.py.txt',
      ],
      [
        'password containing /',
        'https://alice:sec/ret/pw@oeis.org/A000105/a000105.py.txt',
        ['alice', 'sec', 'ret', 'pw'],
        'https://REDACTED@oeis.org/A000105/a000105.py.txt',
      ],
      [
        'password containing backslash',
        'https://alice:sec\\ret\\pw@oeis.org/A000105/a000105.py.txt',
        ['alice', 'sec', 'ret', 'pw', '\\'],
        'https://REDACTED@oeis.org/A000105/a000105.py.txt',
      ],
      [
        'password containing ? precedes @ (masks remainder too)',
        'https://alice:sec?ret=1@oeis.org/A000105/a000105.py.txt',
        ['alice', 'sec', 'ret=1', '?'],
        'https://REDACTED@REDACTED',
      ],
      [
        'password containing # precedes @ (masks remainder too)',
        'https://alice:sec#frag@oeis.org/A000105/a000105.py.txt',
        ['alice', 'sec', 'frag', '#'],
        'https://REDACTED@REDACTED',
      ],
      [
        'query containing @ after userinfo (? precedes last @ — masks trailing secret too)',
        'https://alice:topsecret@oeis.org/A000105/a000105.py.txt?token=foo@barsecret',
        ['alice', 'topsecret', 'token', 'foo', 'barsecret'],
        'https://REDACTED@REDACTED',
      ],
      [
        'password containing control char',
        'https://alice:sec\tret@oeis.org/A000105/a000105.py.txt',
        ['alice', 'sec', 'ret', '\t'],
        'https://REDACTED@oeis.org/A000105/a000105.py.txt',
      ],
      [
        'unschemed user:pass@host does not keep user: as fake scheme',
        'alice:S3cr3tPass@oeis.org/A000105/a000105.py.txt',
        ['alice', 'S3cr3tPass'],
        'REDACTED@oeis.org/A000105/a000105.py.txt',
      ],
      [
        'protocol-relative //user:pass@host',
        '//alice:S3cr3tPass@oeis.org/A000105/a000105.py.txt',
        ['alice', 'S3cr3tPass'],
        '//REDACTED@oeis.org/A000105/a000105.py.txt',
      ],
      [
        'https: without double slash',
        'https:alice:S3cr3tPass@oeis.org/A000105/a000105.py.txt',
        ['alice', 'S3cr3tPass'],
        'https:REDACTED@oeis.org/A000105/a000105.py.txt',
      ],
    ])(
      'masks %s without leaking secrets into maskedUrl or detail',
      (_label, input, secrets, expectedMasked) => {
        expect(maskUrlUserinfo(input)).toBe(expectedMasked);
        const result = parseOeisFileUrl(input);
        expect(result.ok).toBe(false);
        if (result.ok || result.kind !== 'invalid') throw new Error('expected invalid rejection');
        expect(result.maskedUrl).toBe(expectedMasked);
        // Rejection detail is derived from the masked URL, never revealing special chars inside passwords.
        expect(result.detail).toContain('credentials');
        for (const secret of secrets) {
          expect(result.maskedUrl).not.toContain(secret);
          expect(result.detail).not.toContain(secret);
        }
      },
    );
  });

  describe('linear-time validation', () => {
    const SAMPLES = 3;
    const BOUND_MS = 250;
    const shapes: [string, (size: number) => string, number, number][] = [
      [
        'a long filename with percent-encoded spaces',
        (size) => `https://oeis.org/A000105/${'a%20'.repeat(size / 4)}.txt`,
        2_000,
        128_000,
      ],
      [
        'a long invalid URL with repeated @, /, ?, and #',
        (size) => `https://${'u:p/?#@'.repeat(size / 7)}oeis.org/A000105/a.txt`,
        2_000,
        128_000,
      ],
      [
        'a long filename repeating .html without a matching suffix',
        (size) => `https://oeis.org/A000105/${'.html'.repeat(size / 5)}x`,
        2_000,
        128_000,
      ],
    ];

    it.each(shapes)('validates %s in linear time', { timeout: 0 }, (_label, shape, from, to) => {
      const fastest = (size: number) => {
        const input = shape(size);
        let best = Number.POSITIVE_INFINITY;
        for (let sample = 0; sample < SAMPLES; sample++) {
          best = Math.min(
            best,
            cpuMs(() => parseOeisFileUrl(input)),
          );
        }
        return best;
      };

      const first = fastest(from);
      expect(first).toBeLessThan(BOUND_MS);
      let last = first;
      for (let size = from * 2; size <= to; size *= 2) {
        last = fastest(size);
        expect(last).toBeLessThan(BOUND_MS);
      }
      // 64x span: linear stays well under 256x; quadratic would be ~4096x.
      expect(last / Math.max(first, 0.05)).toBeLessThan(256);
    });
  });
});
