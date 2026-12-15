import { describe, expect, it } from 'vitest';

import { rotateAccounts } from '../../src/engine/sync-batching.js';

describe('sync account batching', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];

  it('returns a bounded batch after the cursor and wraps once', () => {
    expect(rotateAccounts(ids, 0, 2)).toEqual(['a', 'b']);
    expect(rotateAccounts(ids, 2, 2)).toEqual(['c', 'd']);
    expect(rotateAccounts(ids, 4, 2)).toEqual(['e', 'a']);
  });

  it('treats an out-of-range cursor as zero and handles empty input', () => {
    expect(rotateAccounts(ids, 99, 2)).toEqual(['a', 'b']);
    expect(rotateAccounts([], 0, 3)).toEqual([]);
  });
});
