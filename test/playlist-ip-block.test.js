import { describe, expect, test } from 'bun:test';

process.env.PLAYLIST_SECRET = 'test-secret-for-sealing-values';
process.env.DATABASE_URL = 'postgres://localhost:5432/unused';

const { looksIpBlocked } = await import('../packages/playlists/src/index.js');

/**
 * Which provider statuses mean "your datacenter IP is blocked" and so are worth
 * one retry through the residential egress -- versus an honest answer we leave
 * alone so a typo never drags a whole catalogue over a home uplink.
 *
 * The case this exists for: `4kmedia.us` answers `884` (a vendor-custom nginx
 * code) to our datacenter IP but serves the same line fine to a home connection.
 */
describe('looksIpBlocked: datacenter-block statuses, not honest answers', () => {
  test('a vendor-custom code above the HTTP range is a block (884)', () => {
    expect(looksIpBlocked(884)).toBe(true);
    expect(looksIpBlocked(600)).toBe(true);
  });

  test('the standard forbiddings are blocks', () => {
    expect(looksIpBlocked(403)).toBe(true);
    expect(looksIpBlocked(429)).toBe(true);
    expect(looksIpBlocked(451)).toBe(true);
  });

  test('honest answers are not retried', () => {
    // 404 wrong address, 401 bad credential, 500 the provider's own error: real
    // answers, and a residential IP would get the same, so no needless retry.
    for (const s of [200, 401, 404, 410, 500, 502, 599]) {
      expect(looksIpBlocked(s)).toBe(false);
    }
  });
});
