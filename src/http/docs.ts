import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { RouteResult } from '../auth/oauth-routes.js';

/**
 * Public documentation pages served at GET /docs/<NAME>.md.
 *
 * The Vercel serverless lambda only uploads files explicitly listed in
 * vercel.json includeFiles, so every whitelist entry MUST also appear in
 * vercel.json's includeFiles — docs/CHATGPT_SETUP_CN.md is referenced by the
 * OAuth AS/PRM service_documentation metadata and must never 404.
 *
 * Security: strict whitelist only. No path traversal, no directory listing;
 * any other name yields null (caller maps that to a 404).
 */
export const PUBLIC_DOC_NAMES: readonly string[] = [
  'CHATGPT_SETUP_CN.md',
  'JINHONG_INTEGRATION_CONTRACT_CN.md',
];

function loadDoc(name: string): string | null {
  for (const base of [join(process.cwd(), 'docs'), join(process.cwd(), '..', 'docs')]) {
    try {
      return readFileSync(join(base, name), 'utf8');
    } catch {
      // try the next candidate root (cwd differs between Vercel and local)
    }
  }
  return null;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

function renderInline(text: string): string {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" rel="noopener">$1</a>');
}

/** Minimal markdown rendering: headings, fenced code, links, paragraphs. */
function renderDocHtml(md: string): string {
  const parts: string[] = [];
  let inCode = false;
  for (const line of md.split('\n')) {
    if (line.startsWith('```')) {
      parts.push(inCode ? '</code></pre>' : '<pre><code>');
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      parts.push(`${escapeHtml(line)}\n`);
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading !== null) {
      const level = heading[1]?.length ?? 1;
      parts.push(`<h${level}>${renderInline(heading[2] ?? '')}</h${level}>`);
      continue;
    }
    if (line.trim().length === 0) {
      continue;
    }
    parts.push(`<p>${renderInline(line)}</p>`);
  }
  if (inCode) {
    parts.push('</code></pre>');
  }
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Universal Email MCP · 文档</title>
<style>
  body { font: 14px/1.7 system-ui, -apple-system, sans-serif; max-width: 860px; margin: 40px auto; padding: 0 20px; color: #1c2733; }
  h1 { font-size: 22px; } h2 { font-size: 18px; border-bottom: 1px solid #e2e8f1; padding-bottom: 6px; }
  pre { background: #f6f8fb; border: 1px solid #e2e8f1; border-radius: 8px; padding: 12px 14px; overflow-x: auto; font-size: 12.5px; }
  code { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12.5px; background: #f6f8fb; padding: 1px 4px; border-radius: 4px; }
  pre code { background: none; padding: 0; }
  table { border-collapse: collapse; } td, th { border: 1px solid #d8dee8; padding: 4px 8px; font-size: 13px; }
  a { color: #1d4ed8; }
</style></head><body>
${parts.join('\n')}
</body></html>`;
}

/** Render a whitelisted doc page; null for unknown/missing docs (→ 404). */
export function renderDocPage(name: string): RouteResult | null {
  if (!PUBLIC_DOC_NAMES.includes(name)) {
    return null;
  }
  const md = loadDoc(name);
  if (md === null || md.length === 0) {
    return null;
  }
  return {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' },
    body: renderDocHtml(md),
  };
}
