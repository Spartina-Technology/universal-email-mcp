/** Return up to `limit` account IDs starting at `cursor`, wrapping at the end. */
export function rotateAccounts(ids: readonly string[], cursor: number, limit: number): string[] {
  if (ids.length === 0 || limit <= 0) {
    return [];
  }
  const start = Number.isSafeInteger(cursor) && cursor >= 0 && cursor < ids.length ? cursor : 0;
  const size = Math.min(limit, ids.length);
  return Array.from({ length: size }, (_, index) => ids[(start + index) % ids.length]!);
}
