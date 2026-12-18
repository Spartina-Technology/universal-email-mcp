import { describe, expect, it } from 'vitest';

import {
  createSessionToken,
  renderLoginPage,
  verifyConsoleIdentity,
  verifySessionToken,
} from '../../src/http/session.js';
import {
  clientIpFromHeaders,
  isTrustedClientIp,
  parseTrustedIpList,
} from '../../src/http/trusted-ip.js';

describe('console identity login (Owner requirement: unified account `yingda`)', () => {
  it('accepts the matching username and password', () => {
    expect(verifyConsoleIdentity('yingda', 'correct-horse-1', 'yingda', 'correct-horse-1')).toBe(true);
  });

  it('is case-insensitive and trims the username, but never the password', () => {
    expect(verifyConsoleIdentity('  YINGDA ', 'pw-1234567890ab', 'yingda', 'pw-1234567890ab')).toBe(true);
    expect(verifyConsoleIdentity('yingda', ' pw-1234567890ab ', 'yingda', 'pw-1234567890ab')).toBe(false);
  });

  it('defaults the configured username to yingda when unset', () => {
    expect(verifyConsoleIdentity('yingda', 'pw-1234567890ab', '', 'pw-1234567890ab')).toBe(true);
    expect(verifyConsoleIdentity('someone-else', 'pw-1234567890ab', '', 'pw-1234567890ab')).toBe(false);
  });

  it('rejects a wrong username even with the right password', () => {
    expect(verifyConsoleIdentity('admin', 'pw-1234567890ab', 'yingda', 'pw-1234567890ab')).toBe(false);
  });

  it('rejects a wrong password even with the right username', () => {
    expect(verifyConsoleIdentity('yingda', 'wrong-password', 'yingda', 'pw-1234567890ab')).toBe(false);
  });

  it('rejects empty credentials', () => {
    expect(verifyConsoleIdentity('', '', 'yingda', 'pw-1234567890ab')).toBe(false);
    expect(verifyConsoleIdentity('yingda', '', 'yingda', 'pw-1234567890ab')).toBe(false);
  });

  it('renders a username field alongside the password field', () => {
    const page = renderLoginPage(null);
    expect(page).toContain('name="username"');
    expect(page).toContain('name="password"');
    expect(page).toContain('autocomplete="username"');
  });

  it('keeps the session token usable with a named subject', () => {
    const token = createSessionToken('secret-1', 'yingda');
    expect(verifySessionToken('secret-1', token)?.sub).toBe('yingda');
    expect(verifySessionToken('secret-2', token)).toBeNull();
  });
});

describe('trusted network console access (disabled by default)', () => {
  it('parses a comma-separated IP/CIDR list', () => {
    expect(parseTrustedIpList(' 10.0.0.5 , 192.168.1.0/24 , ::1 , , bogus ')).toEqual([
      '10.0.0.5',
      '192.168.1.0/24',
      '::1',
    ]);
    expect(parseTrustedIpList('')).toEqual([]);
  });

  it('matches exact IPs and IPv4 CIDR ranges', () => {
    const list = parseTrustedIpList('10.0.0.5, 192.168.1.0/24, ::1');
    expect(isTrustedClientIp('10.0.0.5', list)).toBe(true);
    expect(isTrustedClientIp('192.168.1.66', list)).toBe(true);
    expect(isTrustedClientIp('192.168.2.66', list)).toBe(false);
    expect(isTrustedClientIp('10.0.0.6', list)).toBe(false);
    expect(isTrustedClientIp('::1', list)).toBe(true);
  });

  it('normalizes IPv4-mapped IPv6 clients', () => {
    const list = parseTrustedIpList('10.0.0.5');
    expect(isTrustedClientIp('::ffff:10.0.0.5', list)).toBe(true);
    expect(isTrustedClientIp('::ffff:10.0.0.6', list)).toBe(false);
  });

  it('never trusts anything when the list is empty or unset', () => {
    expect(isTrustedClientIp('10.0.0.5', parseTrustedIpList(''))).toBe(false);
    expect(isTrustedClientIp('10.0.0.5', undefined)).toBe(false);
  });

  it('extracts the client IP from proxy headers', () => {
    expect(clientIpFromHeaders({ 'x-forwarded-for': '203.0.113.7, 10.0.0.1' })).toBe('203.0.113.7');
    expect(clientIpFromHeaders({ 'x-real-ip': '198.51.100.4' })).toBe('198.51.100.4');
    expect(clientIpFromHeaders({})).toBeNull();
  });
});
