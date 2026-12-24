export function previewResult(result, tool) {
  const content = result?.content;
  if (result?.isError || !Array.isArray(content) || content.length !== 1 ||
      content[0]?.type !== 'text' || typeof content[0].text !== 'string') {
    throw new Error(tool + ' returned an error or unexpected content');
  }
  let data;
  try {
    data = JSON.parse(content[0].text);
  } catch {
    throw new Error(tool + ' returned invalid JSON');
  }
  if (tool === 'email_system_health') {
    if (typeof data?.database !== 'string' || data.database.split('@')[0] !== 'email_engine_preview' ||
        data.policy?.global_send_enabled !== false) {
      throw new Error('MCP preview database or send policy mismatch');
    }
    return 'preview database confirmed, sending disabled';
  }
  if (tool === 'email_accounts_list' && Array.isArray(data?.accounts)) {
    return 'accounts: ' + data.accounts.length;
  }
  throw new Error(tool + ' returned an unexpected result');
}
