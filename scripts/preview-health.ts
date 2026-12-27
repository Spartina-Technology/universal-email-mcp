import { setTimeout as delay } from 'node:timers/promises';
import { createVercelEdgeFetch } from './vercel-edge-fetch.mjs';

type ProbeOptions = {
  request?: typeof fetch;
  pause?: (milliseconds: number) => Promise<void>;
  report?: (message: string) => void;
};

// Do not log the request URL, response body or exception text from a remote service.
function failureCode(error: unknown): string {
  if (error instanceof Error && error.name === 'TimeoutError') return 'TIMEOUT';
  if (error instanceof SyntaxError) return 'INVALID_JSON';
  const cause = error instanceof Error ? error.cause : undefined;
  const causeCode = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
  const directCode = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const code = typeof causeCode === 'string' ? causeCode : directCode;
  return typeof code === 'string' && /^(?:E[A-Z]+|UND_ERR_[A-Z_]+)$/.test(code) ? code : 'REQUEST_FAILED';
}

export async function checkPreviewHealth(origin: string, options: ProbeOptions = {}): Promise<void> {
  const { request = createVercelEdgeFetch(), pause = delay, report = console.error } = options;
  if (!/^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin)) {
    throw new Error('Expected an HTTPS Vercel preview origin');
  }
  const probe = (path: string) => request(origin + path, {
    signal: AbortSignal.timeout(30_000),
    redirect: 'manual',
    headers: { 'cache-control': 'no-store' },
  });

  // Boot only diagnoses module loading. It cannot stand in for application health.
  try {
    const boot = await probe('/api/v1/boot');
    report('boot HTTP ' + boot.status);
    await boot.body?.cancel();
  } catch (error) {
    report('boot ' + failureCode(error));
  }

  for (let attempt = 1; attempt <= 12; attempt++) {
    const prefix = 'health attempt ' + attempt + ': ';
    try {
      const response = await probe('/api/v1/health');
      if (response.status === 200) {
        const body: unknown = await response.json();
        if (body && typeof body === 'object' && 'status' in body && body.status === 'ok') {
          report(prefix + 'HTTP 200 OK');
          return;
        }
        report(prefix + 'unexpected health payload');
      } else {
        report(prefix + 'HTTP ' + response.status);
        await response.body?.cancel();
      }
    } catch (error) {
      report(prefix + failureCode(error));
    }
    if (attempt < 12) await pause(10_000);
  }
  throw new Error('Preview /api/v1/health failed all 12 attempts');
}
