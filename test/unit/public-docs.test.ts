import { describe, expect, it } from 'vitest';

import { PUBLIC_DOC_NAMES, renderDocPage } from '../../src/http/docs.js';

/**
 * /docs/<NAME>.md — public documentation pages (V0.4 acceptance: the ChatGPT
 * setup guide referenced by AS/PRM service_documentation must resolve instead
 * of 404). The route is a strict whitelist: no traversal, no directory
 * listing, nothing outside PUBLIC_DOC_NAMES is ever served.
 */
describe('public documentation pages', () => {
  it('renders the ChatGPT setup guide as an HTML page', () => {
    const page = renderDocPage('CHATGPT_SETUP_CN.md');
    expect(page).not.toBeNull();
    expect(page?.status).toBe(200);
    expect(page?.headers?.['content-type']).toContain('text/html');
    expect(String(page?.body)).toContain('ChatGPT');
    expect(String(page?.body)).toContain('</html>');
  });

  it('exposes CHATGPT_SETUP_CN.md in the whitelist', () => {
    expect(PUBLIC_DOC_NAMES).toContain('CHATGPT_SETUP_CN.md');
  });

  it('exposes the Jinhong integration contract in the whitelist', () => {
    expect(PUBLIC_DOC_NAMES).toContain('JINHONG_INTEGRATION_CONTRACT_CN.md');
    const page = renderDocPage('JINHONG_INTEGRATION_CONTRACT_CN.md');
    expect(page?.status).toBe(200);
    expect(String(page?.body)).toContain('jinhong-sales-01');
  });

  it('returns null for unknown names, traversal and non-whitelisted repo files', () => {
    expect(renderDocPage('ARCHITECTURE.md')).toBeNull();
    expect(renderDocPage('UNKNOWN.md')).toBeNull();
    expect(renderDocPage('../package.json')).toBeNull();
    expect(renderDocPage('..%2F..%2Fpackage.json')).toBeNull();
    expect(renderDocPage('.')).toBeNull();
    expect(renderDocPage('')).toBeNull();
  });
});
