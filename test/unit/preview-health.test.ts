import { describe, expect, it, vi } from 'vitest';

import { checkPreviewHealth } from '../../scripts/preview-health.js';
import {
  createVercelEdgeFetch,
  isVercelPreviewHostname,
  resolveVercelEdgeIpv4s,
} from '../../scripts/vercel-edge-fetch.mjs';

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

  it('reports direct Node network error codes without leaking exception text', async () => {
    const { request, report, run } = setup();
    const directErr = Object.assign(new Error('secret host details'), { code: 'ENETUNREACH' });
    request.mockRejectedValueOnce(directErr).mockResolvedValueOnce(Response.json({ status: 'ok' }));
    await run();
    expect(report).toHaveBeenCalledWith('boot ENETUNREACH');
    expect(JSON.stringify(report.mock.calls)).not.toContain('secret host details');
  });
});

describe('Vercel preview IPv4 edge fallback', () => {
  it('identifies only single-label .vercel.app preview hostnames', () => {
    expect(isVercelPreviewHostname('universal-email-abc123-spartina-tech.vercel.app')).toBe(true);
    expect(isVercelPreviewHostname('evil.vercel.app.example.com')).toBe(false);
    expect(isVercelPreviewHostname('a.b.vercel.app')).toBe(false);
    expect(isVercelPreviewHostname('email.spartina.tech')).toBe(false);
  });

  it('deduplicates and validates IPv4 edge candidates from cname.vercel-dns.com', async () => {
    const resolve4 = vi.fn(async (host: string) => {
      if (host === 'cname.vercel-dns.com') return ['66.33.60.34', 'not-an-ip', '76.76.21.164'];
      return ['76.76.21.164', '76.76.21.61'];
    });
    const ips = await resolveVercelEdgeIpv4s(resolve4);
    expect(ips).toEqual(['66.33.60.34', '76.76.21.164', '76.76.21.61']);
  });

  it('uses direct fetch when reachable without invoking edge fallback', async () => {
    const baseFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ status: 'ok' }));
    const ipv4Fetch = vi.fn();
    const resolveEdgeIps = vi.fn(async () => ['66.33.60.34']);
    const edgeFetch = createVercelEdgeFetch({ baseFetch, ipv4Fetch, resolveEdgeIps, edgeIpv4: '' });

    const res = await edgeFetch(origin + '/api/v1/health');
    expect(res.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(resolveEdgeIps).not.toHaveBeenCalled();
    expect(ipv4Fetch).not.toHaveBeenCalled();
  });

  it('falls back to Vercel edge IPv4 on ENETUNREACH/ETIMEDOUT and caches the working IP', async () => {
    const aggregateCause = Object.assign(new Error('connect failed'), {
      code: 'ENETUNREACH',
      errors: [{ code: 'ETIMEDOUT' }, { code: 'ENETUNREACH' }],
    });
    const baseFetch = vi.fn<typeof fetch>().mockRejectedValueOnce(
      new TypeError('fetch failed', { cause: aggregateCause }),
    );
    const ipv4Fetch = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } }))
      .mockResolvedValueOnce(Response.json({ status: 'ok' }))
      .mockResolvedValueOnce(Response.json({ status: 'ok' }));
    const resolveEdgeIps = vi.fn(async () => ['66.33.60.34', '76.76.21.164']);
    const edgeFetch = createVercelEdgeFetch({ baseFetch, ipv4Fetch, resolveEdgeIps, edgeIpv4: '' });

    const first = await edgeFetch(origin + '/api/v1/boot');
    const second = await edgeFetch(origin + '/api/v1/health');
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(resolveEdgeIps).toHaveBeenCalledTimes(1);
    expect(ipv4Fetch).toHaveBeenNthCalledWith(1, origin + '/api/v1/boot', undefined, '66.33.60.34');
    expect(ipv4Fetch).toHaveBeenNthCalledWith(2, origin + '/api/v1/boot', undefined, '76.76.21.164');
    expect(ipv4Fetch).toHaveBeenNthCalledWith(3, origin + '/api/v1/health', undefined, '76.76.21.164');
  });

  it('routes directly when explicit VERCEL_PREVIEW_EDGE_IPV4 is valid and rejects invalid values', async () => {
    const baseFetch = vi.fn<typeof fetch>();
    const ipv4Fetch = vi.fn().mockResolvedValueOnce(Response.json({ status: 'ok' }));
    const resolveEdgeIps = vi.fn(async () => []);
    const edgeFetch = createVercelEdgeFetch({
      baseFetch,
      ipv4Fetch,
      resolveEdgeIps,
      edgeIpv4: '76.76.21.164',
    });

    const res = await edgeFetch(origin + '/api/v1/health');
    expect(res.status).toBe(200);
    expect(baseFetch).not.toHaveBeenCalled();
    expect(resolveEdgeIps).not.toHaveBeenCalled();
    expect(ipv4Fetch).toHaveBeenCalledWith(origin + '/api/v1/health', undefined, '76.76.21.164');

    expect(() => createVercelEdgeFetch({ edgeIpv4: 'not-an-ip' })).toThrow('Invalid VERCEL_PREVIEW_EDGE_IPV4');
  });

  it('never uses Vercel edge fallback for non-Vercel hosts or TLS certificate failures', async () => {
    const netErr = new TypeError('fetch failed', { cause: { code: 'ENETUNREACH' } });
    const baseFetch = vi.fn<typeof fetch>().mockRejectedValueOnce(netErr);
    const ipv4Fetch = vi.fn();
    const resolveEdgeIps = vi.fn(async () => ['66.33.60.34']);
    const edgeFetch = createVercelEdgeFetch({ baseFetch, ipv4Fetch, resolveEdgeIps, edgeIpv4: '' });

    await expect(edgeFetch('https://example.com/api/v1/health')).rejects.toBe(netErr);
    expect(resolveEdgeIps).not.toHaveBeenCalled();
    expect(ipv4Fetch).not.toHaveBeenCalled();

    const tlsErr = new TypeError('fetch failed', { cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } });
    const tlsBase = vi.fn<typeof fetch>().mockRejectedValueOnce(tlsErr);
    const tlsEdge = createVercelEdgeFetch({ baseFetch: tlsBase, ipv4Fetch, resolveEdgeIps, edgeIpv4: '' });
    await expect(tlsEdge(origin + '/api/v1/health')).rejects.toBe(tlsErr);
    expect(resolveEdgeIps).not.toHaveBeenCalled();
  });
});
