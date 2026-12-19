import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

interface VercelBuildEntry {
  src: string;
  use: string;
  config?: {
    maxDuration?: number;
    memory?: number;
    includeFiles?: string[];
  };
}

interface VercelConfig {
  version: number;
  builds?: VercelBuildEntry[];
  routes?: Array<{ src: string; dest: string }>;
}

describe('Vercel serverless bundle configuration and handler loading', () => {
  it('declares includeFiles for api/serverless.cjs in vercel.json', () => {
    const raw = readFileSync(resolve(REPO_ROOT, 'vercel.json'), 'utf8');
    const cfg = JSON.parse(raw) as VercelConfig;
    expect(cfg.version).toBe(2);
    const handlerBuild = cfg.builds?.find((b) => b.src === 'api/handler.cjs');
    expect(handlerBuild).toBeDefined();
    expect(handlerBuild?.use).toBe('@vercel/node');
    expect(handlerBuild?.config?.includeFiles).toContain('api/serverless.cjs');
  });

  it('exposes build:serverless, vercel-build, and VERCEL-gated postinstall in package.json', () => {
    const pkg = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8'),
    ) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.['build:serverless']).toBe('node scripts/build-serverless-bundle.mjs');
    expect(pkg.scripts?.['vercel-build']).toContain('build-serverless-bundle.mjs');
    expect(pkg.scripts?.['postinstall']).toContain('VERCEL');
    expect(pkg.scripts?.['postinstall']).toContain('build-serverless-bundle.mjs');
  });

  it('builds api/serverless.cjs and serves /api/v1/health without BUNDLE_LOAD_FAILED', async () => {
    execFileSync(process.execPath, [resolve(REPO_ROOT, 'scripts/build-serverless-bundle.mjs')], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
    const bundlePath = resolve(REPO_ROOT, 'api/serverless.cjs');
    expect(existsSync(bundlePath)).toBe(true);

    const req = createRequire(import.meta.url);
    const handlerPath = resolve(REPO_ROOT, 'api/handler.cjs');
    delete req.cache[handlerPath];
    delete req.cache[bundlePath];

    const handler = req(handlerPath) as (request: Request) => Promise<Response>;
    expect(typeof handler).toBe('function');

    const bootResponse = await handler(new Request('https://preview.local/api/v1/boot'));
    expect(bootResponse.status).toBe(200);
    const bootText = await bootResponse.text();
    expect(bootText).not.toContain('BUNDLE_LOAD_FAILED');

    const healthResponse = await handler(new Request('https://preview.local/api/v1/health'));
    const healthText = await healthResponse.text();
    expect(healthText).not.toContain('BUNDLE_LOAD_FAILED');
    expect([200, 503]).toContain(healthResponse.status);

    // Public docs route: the ChatGPT setup guide (referenced by the OAuth
    // service_documentation metadata) must resolve, not 404.
    const docsResponse = await handler(new Request('https://preview.local/docs/CHATGPT_SETUP_CN.md'));
    expect(docsResponse.status).toBe(200);
    expect(docsResponse.headers.get('content-type') ?? '').toContain('text/html');
    const docsText = await docsResponse.text();
    expect(docsText).toContain('ChatGPT');
    expect(docsText).not.toContain('BUNDLE_LOAD_FAILED');
  });
});
