/**
 * A loopback HTTP server that behaves as the public API does towards a write
 * that moves money, and can lose its answer on purpose.
 *
 * It keeps what decides whether money moves twice: a key's record holds the
 * request and its answer once a 2xx was made, and any error releases it; a
 * trade is unique by `clientRequestId` for good; a withdrawal by its key; a
 * redemption, a confirmation and a market request by what they act on.
 * Refusals are answered before the replay lookup, as the API's are.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * What the server does with one write.
 *
 * - `drop`: carry it out, then drop the connection.
 * - `cut`: carry it out, then send part of the answer and drop.
 * - `stall`: carry it out and never answer.
 * - `release`: carry it out, then answer 503 and release the key, as the API
 *   does when it recorded the trade and could not queue its event.
 * - `{ status, code }`: refuse it, carrying nothing out.
 */
export type Step =
  | 'ok'
  | 'drop'
  | 'cut'
  | 'stall'
  | 'release'
  | { readonly status: number; readonly code: string };

export type Write = {
  readonly path: string;
  readonly key: string;
  /** The API key the request was sent with; '' when it had none. */
  readonly apiKey: string;
  readonly body: Record<string, unknown>;
};

const NOW = '2026-12-20T10:00:00.000Z';
const META = { requestId: 'req_stub', timestamp: NOW };

export class StubApi {
  /** Every write received, in order. */
  readonly writes: Write[] = [];
  /** How many requests of any kind arrived. */
  received = 0;
  /** What was carried out, by the id the API keeps unique: one entry is one money movement. */
  readonly done = new Map<string, Record<string, unknown>>();
  /** Holds back the answer to every quote until it resolves. */
  quotes: Promise<void> = Promise.resolve();
  /** Holds back the answer to every write until it resolves. */
  answers: Promise<void> = Promise.resolve();
  /** How many quotes were asked for. */
  quoted = 0;
  /** The status trades and withdrawals read back with. */
  status = 'completed';
  private readonly records = new Map<string, string>();
  private server: Server | undefined;

  /** `script` answers the writes in turn; the last step repeats. */
  constructor(private script: readonly Step[]) {}

  /** Answer every write from now on with `step`. */
  recover(step: Step = 'ok'): void {
    this.script = [step];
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
    this.received += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const path = (req.url ?? '').replace(/^\/v1/, '').replace(/\?.*$/, '');
    if (path.endsWith('/quote')) {
      this.quoted += 1;
      await this.quotes;
    }
    if (req.method === 'GET') return this.read(path, res);

    const raw = Buffer.concat(chunks).toString('utf8');
    const key = String(req.headers['idempotency-key'] ?? '');
    const body = (raw === '' ? {} : JSON.parse(raw)) as Record<string, unknown>;
    const step = this.script[Math.min(this.writes.length, this.script.length - 1)] ?? 'ok';
    const apiKey = String(req.headers['x-api-key'] ?? '');
    this.writes.push({ path, key, apiKey, body });
    await this.answers;
    if (typeof step === 'object') return problem(res, step.status, step.code);
    // A revoke answers with no body.
    if (req.method === 'DELETE' || path.endsWith('/revoke')) return void res.writeHead(204).end();

    const request = `${path} ${raw}`;
    const recorded = this.records.get(key);
    if (recorded !== undefined && recorded !== request) {
      return problem(res, 409, 'IDEMPOTENCY_KEY_CONFLICT');
    }
    const id = uniqueId(path, key, body);
    const existing = this.done.get(id);
    const row = existing ?? newRow(path, body, this.done.size);
    this.done.set(id, row);
    if (step === 'release') return problem(res, 503, 'DEPENDENCY_UNAVAILABLE');
    this.records.set(key, request);

    if (step === 'drop') return void req.socket.destroy();
    if (step === 'stall') return;
    const answer = JSON.stringify(envelope(path, row, existing !== undefined));
    res.writeHead(existing === undefined ? 201 : 200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(answer),
    });
    if (step === 'cut') {
      res.write(answer.slice(0, 40));
      setTimeout(() => req.socket.destroy(), 10);
      return;
    }
    res.end(answer);
  }

  private read(path: string, res: ServerResponse): void {
    if (path === '/markets') return ok(res, [MARKET]);
    if (path === '/withdrawals/quote') return ok(res, WITHDRAWAL_QUOTE);
    if (path.endsWith('/quote')) return ok(res, REQUEST_QUOTE);
    const row = [...this.done.values()].find((r) =>
      path.endsWith(String(r['withdrawalId'] ?? r['id']))
    );
    if (row === undefined) return problem(res, 404, 'RESOURCE_NOT_FOUND');
    return ok(res, { ...row, status: this.status });
  }
}

function uniqueId(path: string, key: string, body: Record<string, unknown>): string {
  if (path === '/trades') return `trade ${String(body['clientRequestId'])}`;
  if (path === '/withdrawals') return `withdrawal ${key}`;
  if (path === '/redemptions') return `redemption ${String(body['outcomeIndex'])}`;
  return path;
}

function newRow(path: string, body: Record<string, unknown>, n: number): Record<string, unknown> {
  if (path.endsWith('/rotate')) return ROTATED_WEBHOOK_SECRET;
  if (ACCOUNT_KEYS.test(path)) return newKey(path, body);
  const serial = String(n + 1).padStart(12, '0');
  if (path === '/withdrawals') {
    return {
      withdrawalId: `11111111-2222-4333-8444-${serial}`,
      channel: 'user_api',
      apiKeyPrefix: 'kash_test_Ab12',
      amountAtomic: body['amountAtomic'],
      deliveredAmountAtomic: null,
      minimumDeliveredAtomic: null,
      destination: body['destination'],
      route: 'solana_transfer',
      status: 'pending',
      transactionHash: null,
      destinationTransactionHash: null,
      errorCode: null,
      errorMessage: null,
      createdAt: NOW,
      completedAt: null,
      failedAt: null,
    };
  }
  if (path === '/redemptions') {
    return {
      ...body,
      id: `22222222-2222-4333-8444-${serial}`,
      kind: 'resolved',
      sharesWad: '1000000000000000000',
      status: 'pending',
    };
  }
  if (path.endsWith('/submit')) return SUBMISSION;
  if (path.endsWith('/withdraw')) return MARKET_REQUEST;
  // A trade, or the confirmation of one.
  return {
    marketId: '00000000-0000-0000-0000-000000000001',
    outcomeIndex: 0,
    amount: '10',
    side: 'buy',
    clientRequestId: null,
    ...body,
    id: `00000000-0000-4000-8000-${serial}`,
    status: 'pending',
    correlationId: '00000000-0000-0000-0000-000000000099',
    txHash: null,
    tokensOut: null,
    errorCode: null,
    errorMessage: null,
    webhookDelivery: null,
    metadata: {},
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function envelope(path: string, row: unknown, idempotent: boolean): Record<string, unknown> {
  const _meta = { ...META, idempotent };
  if (path === '/withdrawals') return { data: row, _meta };
  if (path === '/redemptions') return { redemption: row, data: row, _meta };
  if (path.endsWith('/submit')) return { submission: row, data: row, _meta };
  if (path.endsWith('/withdraw')) return { marketRequest: row, data: row, _meta };
  if (path.endsWith('/rotate'))
    return { webhookSecret: row, _meta: { ...META, message: 'rotated' } };
  if (ACCOUNT_KEYS.test(path)) return { data: row, _meta };
  return { trade: row, data: row, _meta };
}

/** The two requests that make an API key with the account secret. */
const ACCOUNT_KEYS = /^\/accounts\/[^/]+\/(?:keys|recover)$/;

function newKey(path: string, body: Record<string, unknown>): Record<string, unknown> {
  return {
    id: NEW_KEY_ID,
    key: NEW_KEY,
    prefix: NEW_KEY.slice(0, 14),
    name: body['name'],
    scopes: ['markets:read'],
    tier: 'free',
    createdAt: NOW,
    ...(body['webhookUrl'] === undefined ? {} : { webhookSecret: NEW_WEBHOOK_SECRET }),
    ...(path.endsWith('/recover') ? { revokedCount: 1 } : {}),
  };
}

function ok(res: ServerResponse, data: unknown): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  const pagination = { cursor: null, hasMore: false, limit: 5 };
  res.end(JSON.stringify({ data, trade: data, quote: data, pagination, _meta: META }));
}

function problem(res: ServerResponse, status: number, code: string): void {
  res.writeHead(status, { 'content-type': 'application/problem+json' });
  res.end(JSON.stringify({ status, code, title: code, detail: `${code} (stub).` }));
}

export const NEW_KEY_ID = '5d1c2b3a-4e5f-4a6b-9c8d-7e6f5a4b3c2d';
export const NEW_KEY = `kash_test_${'n'.repeat(32)}`;
/** The signing secret of a new key, and the one a rotation answers. */
export const NEW_WEBHOOK_SECRET = `whsec_${'b'.repeat(43)}`;

const ROTATED_WEBHOOK_SECRET = {
  secret: NEW_WEBHOOK_SECRET,
  rotatedAt: NOW,
  previousRetainedUntil: NOW,
};

const MARKET = {
  id: '00000000-0000-0000-0000-000000000001',
  contractAddress: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin',
  title: 'Will the stub answer?',
  description: null,
  status: 'ACTIVE',
  outcomeCount: 2,
  outcomes: [],
  imageUrl: null,
  createdAt: NOW,
  expiresAt: null,
  resolvedAt: null,
};

const WITHDRAWAL_QUOTE = {
  route: 'solana_transfer',
  amountAtomic: '5000000',
  maxNetworkFeeAtomic: '10000',
  maxBridgeCostAtomic: '0',
  minimumDeliveredAtomic: '4990000',
  availableAtomic: '50000000',
  dailyRemainingAtomic: '2500000000',
  networks: ['solana'],
  refusal: null,
};

/** The market request every `requests` command here acts on. */
export const REQUEST_ID = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

const REQUEST_QUOTE = {
  requestId: REQUEST_ID,
  status: 'draft',
  version: 3,
  seedAtomic: '25000000',
  minimumSeedAtomic: '10000000',
  sponsorship: {
    sponsored: true,
    sponsoredAtomic: '15000000',
    youPayAtomic: '10000001',
    reason: 'first_market_free_cover',
  },
  affordability: {
    affordable: true,
    balanceAtomic: '50000000',
    outstandingAtomic: '0',
    shortfallAtomic: null,
  },
  launch: { mode: 'kash_and_x', poster: 'creator' },
  blockers: [],
  submittable: true,
  quotedAt: NOW,
};

const SUBMISSION = {
  requestId: REQUEST_ID,
  generation: 1,
  status: 'submitted',
  feePayer: 'user',
  sponsored: true,
  sponsoredAmountAtomic: '15000000',
  contributionAmountAtomic: '10000001',
  sponsorshipReason: 'first_market_free_cover',
  launch: { mode: 'kash_only', poster: 'none' },
};

const MARKET_REQUEST = {
  id: REQUEST_ID,
  status: 'withdrawn',
  generation: 1,
  version: 3,
  conversationId: '4a2e0000-0000-4000-8000-000000000001',
  title: 'Will Calgary get 10 cm of snow on 1 December 2026?',
  seedAtomic: '25000000',
  fee: null,
  parkReason: null,
  market: null,
  createdAt: NOW,
  updatedAt: NOW,
  description: null,
  resolutionCriteria: null,
  endDate: null,
  category: null,
  outcomes: [
    { label: 'Yes', description: null },
    { label: 'No', description: null },
  ],
  sources: [],
  failure: null,
  review: null,
  cover: { ready: true, url: null },
};
