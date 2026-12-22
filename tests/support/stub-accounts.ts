/**
 * A loopback HTTP server that answers the agent account's key routes as the
 * public API does, and can hold an answer back so that two `kash` processes
 * overlap in a chosen order.
 *
 * A new `Idempotency-Key` issues a key; a repeated one answers with that key's
 * id and status and never the key itself; a revoke is final.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export type Asked = 'issue' | 'replay' | 'revoke';

type StubKey = { readonly id: string; readonly key: string; active: boolean };

const NOW = '2026-12-20T10:00:00.000Z';

export class StubAccounts {
  /** What was asked, in order. */
  readonly asked: Asked[] = [];
  private readonly keys: StubKey[] = [];
  private readonly issuedBy = new Map<string, StubKey>();
  private server: Server | undefined;

  /** Called before each answer, which waits for it. */
  hold: (asked: Asked) => Promise<unknown> | undefined = () => undefined;

  isActive(key: string | undefined): boolean {
    return this.keys.some((candidate) => candidate.key === key && candidate.active);
  }

  activeCount(): number {
    return this.keys.filter((key) => key.active).length;
  }

  async start(): Promise<string> {
    const server = createServer((req, res) => void this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    return `http://127.0.0.1:${String(address.port)}/v1`;
  }

  async stop(): Promise<void> {
    const { server } = this;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { name: string };

    const revoked = /\/keys\/([^/]+)\/revoke$/.exec(req.url ?? '')?.[1];
    if (revoked !== undefined) {
      const key = this.keys.find((candidate) => candidate.id === revoked);
      if (key !== undefined) key.active = false;
      await this.record('revoke');
      res.writeHead(204).end();
      return;
    }

    const idempotencyKey = String(req.headers['idempotency-key']);
    const earlier = this.issuedBy.get(idempotencyKey);
    if (earlier !== undefined) {
      const { id, key, active } = earlier;
      await this.record('replay');
      const status = active ? 'active' : 'revoked';
      answer(res, 200, { id, prefix: key.slice(0, 14), status, createdAt: NOW });
      return;
    }
    const n = String(this.keys.length + 1);
    const key = {
      id: `7f3e4d5c-6a7b-4c8d-9e0f-${n.padStart(12, '0')}`,
      key: `kash_test_${n.padStart(32, 'k')}`,
      active: true,
    };
    this.keys.push(key);
    this.issuedBy.set(idempotencyKey, key);
    await this.record('issue');
    answer(res, 201, {
      id: key.id,
      key: key.key,
      prefix: key.key.slice(0, 14),
      name: body.name,
      scopes: ['markets:read'],
      tier: 'free',
      createdAt: NOW,
    });
  }

  private async record(asked: Asked): Promise<void> {
    this.asked.push(asked);
    await this.hold(asked);
  }
}

function answer(res: ServerResponse, status: number, data: unknown): void {
  const _meta = { requestId: 'req_stub', timestamp: NOW, idempotent: status === 200 };
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data, _meta }));
}
