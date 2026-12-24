import { describe, expect, it, vi } from 'vitest';

import { checkPreviewHealth } from '../../scripts/preview-health.js';

const origin = 'https://fixture.vercel.app';

function setup() {
  const request = vi.fn<typeof fetch>();
  const pause = vi.fn(async () => {});
  const report = vi.fn();
  const run = (url = origin) => checkPreviewHealth(url, { request, pause, report });
  return { request, pause, report, run };
}

describe('preview liveness', () => {
  it('does not accept a previous successful body when the next run fails before HTTP', async () => {
    const { request, pause, report, run } = setup();
    request.mockResolvedValueOnce(new Response()).mockResolvedValueOnce(Response.json({ status: 'ok' }));
    await run();
    request.mockRejectedValue(new TypeError('private details', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }));
    await expect(run()).rejects.toThrow('failed all 12 attempts');
    expect(request).toHaveBeenCalledTimes(2 + 1 + 12);
    expect(pause).toHaveBeenCalledTimes(11);
    expect(pause).toHaveBeenCalledWith(10_000);
    expect(report).toHaveBeenCalledWith('health attempt 12: UND_ERR_CONNECT_TIMEOUT');
    expect(JSON.stringify(report.mock.calls)).not.toContain('private details');
  });

  it('requires valid health JSON from this origin and never follows a redirect', async () => {
    const { request, report, run } = setup();
    request.mockResolvedValueOnce(Response.json({ status: 'ok' }))
      .mockResolvedValueOnce(new Response('private body', { status: 302 }))
      .mockResolvedValueOnce(new Response('private body'))
      .mockResolvedValueOnce(Response.json({ status: 'unhealthy' }))
      .mockResolvedValueOnce(Response.json({ status: 'ok' }));
    await run();
    expect(request).toHaveBeenCalledTimes(5);
    for (const [url, opts] of request.mock.calls.slice(1)) {
      expect(url).toBe(origin + '/api/v1/health');
      expect(opts).toMatchObject({ redirect: 'manual', headers: { 'cache-control': 'no-store' } });
      expect(opts?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(report).toHaveBeenCalledWith('health attempt 2: INVALID_JSON');
    expect(report).toHaveBeenCalledWith('health attempt 4: HTTP 200 OK');
    expect(JSON.stringify(report.mock.calls)).not.toContain('private body');
  });

  it('rejects an unexpected origin before probing', async () => {
    const { request, run } = setup();
    await expect(run(origin + '.example')).rejects.toThrow('Expected an HTTPS');
    expect(request).not.toHaveBeenCalled();
  });
});
