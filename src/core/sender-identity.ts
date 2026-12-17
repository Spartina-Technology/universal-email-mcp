/** Optional envelope assertion; never used to override a transport's From. */
export interface ExpectedSender {
  account_id: string;
  project_id: string;
  address: string;
}

export function readExpectedSender(value: unknown): ExpectedSender | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { account_id, project_id, address } = value as Record<string, unknown>;
  if (typeof account_id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(account_id)
    || typeof project_id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(project_id)
    || typeof address !== 'string' || address.length > 254
    || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(address)) return null;
  const at = address.lastIndexOf('@');
  // Domains are case-insensitive; don't treat different local parts as equal.
  return { account_id, project_id, address: address.slice(0, at + 1) + address.slice(at + 1).toLowerCase() };
}

/**
 * Operator enables API advertisement only after the worker fleet supports bound jobs.
 * Worker-side enforcement remains unconditional for already-bound jobs.
 */
export function senderIdentityBindingEnabled(): boolean {
  return (process.env.EMAIL_SENDER_IDENTITY_BINDING_ENABLED ?? '').trim().toLowerCase() === 'true';
}

export function sameSender(expected: unknown, actual: unknown): boolean {
  const a = readExpectedSender(expected);
  const b = readExpectedSender(actual);
  return a !== null && b !== null && a.account_id === b.account_id && a.project_id === b.project_id && a.address === b.address;
}
