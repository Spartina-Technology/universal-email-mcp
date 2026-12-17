import { afterEach, describe, expect, it, vi } from 'vitest';
import handler from '../../api/index.js';

vi.mock('../../src/runtime/serverless.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/runtime/serverless.js')>()),
  createServerlessRuntime: vi.fn(async () => ({})),
}));

const endpoint = () => handler(new Request('https://fixture.invalid/api/v1/health'));
const exact = 'e10abf269dd5dace21894638407d58c2f5d71d20';
afterEach(() => vi.unstubAllEnvs());

describe('public Vercel health revision', () => {
  it('returns exact trusted Vercel SHA in addition to existing health fields', async () => {
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', exact);
    vi.stubEnv('CRON_SECRET', 'synthetic-never-in-response');
    const reply = await endpoint();
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ status:'ok', ts:expect.any(String), git_commit_sha:exact });
  });

  it.each([undefined, '', 'e10abf2', 'g'.repeat(40), exact + '\n', 'synthetic-not-a-sha'])(
    'omits revision when absent or malformed: %s',
    async candidate => {
      vi.stubEnv('VERCEL_GIT_COMMIT_SHA', candidate);
      vi.stubEnv('GITHUB_SHA', exact);
      const reply = await endpoint();
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ status:'ok', ts:expect.any(String) });
    },
  );
});
