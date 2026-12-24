import { previewResult } from './preview-result.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

/**
 * Real MCP client validation against the deployed Remote MCP endpoint.
 * Full Streamable HTTP handshake: initialize → notifications/initialized →
 * tools/list → tools/call. Used by the deploy workflow's smoke step so the
 * evidence is a protocol-compliant MCP client session, not raw curl.
 */
const url = process.env.MCP_URL;
const token = process.env.API_TOKEN;
if (!url || !token) {
  console.error('MCP_URL / API_TOKEN required');
  process.exit(1);
}

const client = new Client({ name: 'ci-mcp-client', version: '0.0.0' });
try {
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );

  const tools = await client.listTools();
  console.log(`client tools/list: ${tools.tools.length} tools`);
  if (tools.tools.length !== 27) {
    throw new Error(`expected 27 tools, got ${tools.tools.length}`);
  }
  const names = new Set(tools.tools.map((t) => t.name));
  for (const required of ['email_accounts_list', 'email_system_health', 'email_folders_list', 'email_mailbox_list']) {
    if (!names.has(required)) throw new Error(`missing realtime tool ${required}`);
  }

  for (const name of ['email_system_health', 'email_accounts_list']) {
    const result = await client.callTool({ name, arguments: {} });
    console.log(name, previewResult(result, name));
  }
} finally {
  await client.close();
}
console.log('MCP client session OK (initialize → tools/list → 2 tool calls → close)');
