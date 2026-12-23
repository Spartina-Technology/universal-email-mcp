import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

class FakeImapClient extends EventEmitter {
  usable = true;
  mailbox: false | { path: string; uidValidity: bigint; uidNext: number; exists: number } = false;
  closeCalls = 0;
  logoutCalls = 0;

  async connect(): Promise<void> {}

  async list(): Promise<Array<{ path: string; name: string; delimiter: string; specialUse?: string; flags: Set<string> }>> {
    return [{ path: 'INBOX', name: 'INBOX', delimiter: '/', specialUse: '\\Inbox', flags: new Set() }];
  }

  async logout(): Promise<void> {
    this.logoutCalls += 1;
    this.usable = false;
    this.emit('close');
  }

  close(): void {
    this.closeCalls += 1;
    this.usable = false;
    this.emit('close');
  }
}

const createdClients: FakeImapClient[] = [];

vi.mock('imapflow', () => ({
  ImapFlow: class MockImapFlow extends FakeImapClient {
    constructor() {
      super();
      createdClients.push(this);
    }
  },
}));

const { ImapFlowTransport } = await import('../../src/providers/imap-smtp/imap-transport.js');

describe('ImapFlowTransport lifecycle hardening', () => {
  beforeEach(() => {
    createdClients.length = 0;
  });

  it('swallows async socket timeout error events and reconnects cleanly', async () => {
    const transport = new ImapFlowTransport({
      host: '93.184.216.34', port: 993, secure: true, requireTls: true,
      username: 'sales@example.com', password: 'redacted', allowPrivateHosts: false,
    });

    await transport.listMailboxes();
    expect(createdClients).toHaveLength(1);
    const first = createdClients[0]!;
    expect(first.listenerCount('error')).toBeGreaterThanOrEqual(1);
    expect(() => first.emit('error', new Error('Socket timeout'))).not.toThrow();
    expect(first.closeCalls).toBe(1);

    await transport.listMailboxes();
    expect(createdClients).toHaveLength(2);
    await transport.close();
    expect(createdClients[1]!.logoutCalls).toBe(1);
  });

  it('tears down an erroring client during connect without caching a dead socket', async () => {
    const transport = new ImapFlowTransport({
      host: '93.184.216.34', port: 993, secure: true, requireTls: true,
      username: 'sales@example.com', password: 'redacted', allowPrivateHosts: false,
    });

    const originalConnect = FakeImapClient.prototype.connect;
    FakeImapClient.prototype.connect = async function () {
      // Simulate ImapFlow resolving AFTER emitting socket error (EGM finding #3).
      this.emit('error', new Error('Socket timeout'));
    };
    try {
      await expect(transport.listMailboxes()).rejects.toThrow(/closed during connect/i);
      expect(createdClients[0]?.closeCalls).toBe(1);
    } finally {
      FakeImapClient.prototype.connect = originalConnect;
    }
  });

  it('rejects and closes in-flight connect cleanly when transport close() is called concurrently', async () => {
    const transport = new ImapFlowTransport({
      host: '93.184.216.34', port: 993, secure: true, requireTls: true,
      username: 'sales@example.com', password: 'redacted', allowPrivateHosts: false,
    });

    let releaseConnect!: () => void;
    const gate = new Promise<void>((resolve) => { releaseConnect = resolve; });
    const originalConnect = FakeImapClient.prototype.connect;
    FakeImapClient.prototype.connect = async function () {
      await gate;
    };
    try {
      const listing = transport.listMailboxes();
      await new Promise((r) => setImmediate(r));
      const closing = transport.close();
      releaseConnect();
      await expect(listing).rejects.toThrow(/closed during connect/i);
      await closing;
      expect(createdClients[0]?.closeCalls).toBe(1);
    } finally {
      FakeImapClient.prototype.connect = originalConnect;
    }
  });

  it('refuses new connections after close() has been called', async () => {
    const transport = new ImapFlowTransport({
      host: '93.184.216.34', port: 993, secure: true, requireTls: true,
      username: 'sales@example.com', password: 'redacted', allowPrivateHosts: false,
    });
    await transport.close();
    await expect(transport.listMailboxes()).rejects.toThrow(/closed/i);
    expect(createdClients).toHaveLength(0);
  });

  it('calls client.close() when client.logout() rejects during transport close', async () => {
    const transport = new ImapFlowTransport({
      host: '93.184.216.34', port: 993, secure: true, requireTls: true,
      username: 'sales@example.com', password: 'redacted', allowPrivateHosts: false,
    });
    await transport.listMailboxes();
    const client = createdClients[0]!;
    client.logout = async () => { throw new Error('socket dropped'); };
    await transport.close();
    expect(client.closeCalls).toBeGreaterThanOrEqual(1);
    expect(client.usable).toBe(false);
  });
});
