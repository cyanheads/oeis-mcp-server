/**
 * @fileoverview Lifecycle guidance for withdrawn (`dead`), reserved (`allocated`), and recycled
 * (`recycled`) OEIS entries, shared across tools that read a sequence record.
 * @module mcp-server/shared/lifecycle-notice
 */

import { isReservedEntry } from '@/services/oeis/normalize-record.js';

/** Guidance for withdrawn, reserved, and recycled A-numbers. */
export function lifecycleNotice(keywords: readonly string[]): string | undefined {
  if (keywords.includes('dead')) {
    return 'This entry is withdrawn (keyword dead); its name gives the reason and usually the replacement A-number — pass that to oeis_get_sequence.';
  }
  if (isReservedEntry(keywords)) {
    return 'This A-number is reserved or recycled and has no published sequence yet.';
  }
  return;
}
