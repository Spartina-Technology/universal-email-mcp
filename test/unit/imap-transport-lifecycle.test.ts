import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

class FakeImapClient extends EventEmitter {
  usable = true;
  mailbox: false | { path: string; uidValidity: bigint; uidNext: number; exists: number } = false;
  closeCalls = 0;
  logoutCalls = 0;
  connectBehavior: () => Promise<void> = async () => undefined;

  async connect(): Promise<void> {
    await this.connectBehavior();
  }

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
      host: '93.184.216.34',
      port: 993,
      secure: true,
      requireTls: true,
      username: 'sales@example.com',
      password: 'redacted',
      allowPrivateHosts: false,
    });

    await transport.listMailboxes();
    expect(createdClients).toHaveLength(1);
    const first = createdClients[0]!;
    expect(first.listenerCount('error')).toBeGreaterThanOrEqual(1);

    // Must not throw uncaught 'error' event (previously crashed Vercel with exit status 129).
    expect(() => first.emit('error', new Error('Socket timeout'))).not.toThrow();
    expect(first.closeCalls).toBe(1);

    // Subsequent operation must open a fresh ImapFlow client cleanly.
    await transport.listMailboxes();
    expect(createdClients).toHaveLength(2);

    await transport.close();
    expect(createdClients[1]!.logoutCalls).toBe(1);
  });

  it('tears down an erroring client during connect without crashing and clears state', async () => {
    const transport = new ImapFlowTransport({
      host: '93.184.216.34',
      port: 993,
      secure: true,
      requireTls: true,
      username: 'sales@example.com',
      password: 'redacted',
      allowPrivateHosts: false,
    });

    // Attach error hook before connect() settles so early socket errors never escape.
    const originalConnect = FakeImapClient.prototype.connect;
    FakeImapClient.prototype.connect = async function () {
      this.emit('error', new Error('Socket timeout'));
      throw new Error('connect aborted');
    };
    try {
      await expect(transport.listMailboxes()).rejects.toThrow();
      expect(createdClients[0]?.closeCalls).toBe(1);
    } finally {
      FakeImapClient.prototype.connect = originalConnect;
    }
  });

  it('waits for in-flight connect before closing the resolved client', async () => {
    const transport = new ImapFlowTransport({
      host: '93.184.216.34',
      port: 993,
      secure: true,
      requireTls: true,
      username: 'sales@example.com',
      password: 'redacted',
      allowPrivateHosts: false,
    });

    let releaseConnect!: () => void;
    const gate = new Promise<void>((resolve) => { releaseConnect = resolve; });
    const originalConnect = FakeImapClient.prototype.connect;
    FakeImapClient.prototype.connect = async function () {
      await gate;
    };
    try {
      const listing = transport.listMailboxes();
      // Give ensureSafeHost a microtask turn so connectPromise is registered.
      await new Promise((r) => setImmediate(r));
      const closing = transport.close();
      releaseConnect();
      await listing;
      await closing;
      expect(createdClients[0]?.logoutCalls).toBe(1);
    } finally {
      FakeImapClient.prototype.connect = originalConnect;
    }
  });
});
