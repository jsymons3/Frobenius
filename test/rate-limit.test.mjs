import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { FrobeniusNode } from '../src/node.mjs';
import { MemoryStore } from '../src/store.mjs';
import { RateLimiter, clientKey, startServer } from '../src/http.mjs';
import { votePayload } from '../src/consensus.mjs';
import { Chain } from '../src/chain.mjs';
import { BEAN, testGenesis, transfer, validatorWallets, wallet } from './helpers.mjs';

const post = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe('per-client rate limiter', () => {
  it('treats an IPv4 address or an IPv6 /64 as one client', () => {
    assert.equal(clientKey('203.0.113.7'), '203.0.113.7');
    assert.equal(clientKey('::ffff:203.0.113.7'), '203.0.113.7');
    assert.equal(clientKey('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2::/64');
    assert.equal(clientKey('2001:DB8:1:2::9'), '2001:db8:1:2::/64');
    assert.equal(clientKey('2001:db8:1:3::9'), '2001:db8:1:3::/64');
    assert.equal(clientKey('::1'), '0:0:0:0::/64');
    assert.equal(clientKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
    for (const junk of ['', 'nonsense', undefined, 'x'.repeat(100)]) assert.equal(clientKey(junk), 'unknown');
  });

  it('refills over time, allows debt of at most one bucket, and forgets idle clients first', () => {
    let clock = 0;
    const limiter = new RateLimiter({ capacity: 10, refillPerSecond: 5, strikeCost: 4, maxClients: 2, now: () => clock });
    limiter.charge('a', 9);
    assert.equal(limiter.allowed('a'), true);
    limiter.strike('a', 100);
    assert.equal(limiter.allowed('a'), false);
    assert.equal(limiter.retryAfter('a'), 3, 'ten of debt plus one, at five a second');
    clock += 2_000;
    assert.equal(limiter.allowed('a'), false);
    clock += 1_000;
    assert.equal(limiter.allowed('a'), true);
    assert.equal(limiter.allowed('b'), true, 'clients are independent');
    limiter.strike('b', 100);
    limiter.allowed('a');
    limiter.allowed('c'); // evicts b, the least recently seen
    assert.equal(limiter.allowed('b'), true);
  });
});

describe('rate limits on a server', () => {
  const servers = [];
  after(async () => { for (const server of servers) await server.close(); });
  const serve = async options => {
    const server = await startServer({
      port: 0, host: '127.0.0.1',
      routes: { 'POST /check': { handler: ({ body }) => ({ body: { ok: true }, strikes: body.bad ? 1 : 0 }) }, 'GET /big': { cost: 100, handler: () => ({ body: {} }) } },
      ...options,
    });
    servers.push(server);
    return `http://127.0.0.1:${server.port}`;
  };

  it('turns away a client that keeps sending invalid input, with Retry-After', async () => {
    const url = await serve({ limiter: new RateLimiter({ capacity: 300, refillPerSecond: 1, strikeCost: 100 }) });
    for (let i = 0; i < 20; i += 1) assert.equal((await post(`${url}/check`, {})).status, 200, 'valid requests are cheap');
    assert.equal((await post(`${url}/check`, { bad: true })).status, 200);
    assert.equal((await post(`${url}/check`, { bad: true })).status, 200);
    assert.equal((await post(`${url}/check`, { bad: true })).status, 200);
    const refused = await post(`${url}/check`, {});
    assert.equal(refused.status, 429);
    assert.ok(Number(refused.headers.get('retry-after')) >= 1);
  });

  it('charges for costly routes, large uploads, and malformed JSON', async () => {
    const url = await serve({ limiter: new RateLimiter({ capacity: 250, refillPerSecond: 1, strikeCost: 100 }) });
    assert.equal((await fetch(`${url}/big`)).status, 200);
    assert.equal((await fetch(`${url}/big`)).status, 200);
    assert.equal((await fetch(`${url}/big`)).status, 200);
    assert.equal((await fetch(`${url}/big`)).status, 429);
    const second = await serve({ limiter: new RateLimiter({ capacity: 150, refillPerSecond: 1, strikeCost: 100 }) });
    const malformed = () => fetch(`${second}/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
    assert.equal((await malformed()).status, 400);
    assert.equal((await malformed()).status, 400);
    assert.equal((await malformed()).status, 429);
  });

  it('separates clients by X-Forwarded-For only when told to trust the proxy', async () => {
    const trusted = await serve({ trustProxy: true, limiter: new RateLimiter({ capacity: 50, refillPerSecond: 1, strikeCost: 100 }) });
    assert.equal((await post(`${trusted}/check`, { bad: true }, { 'X-Forwarded-For': '198.51.100.1, 203.0.113.9' })).status, 200);
    assert.equal((await post(`${trusted}/check`, {}, { 'X-Forwarded-For': '203.0.113.9' })).status, 429);
    assert.equal((await post(`${trusted}/check`, {}, { 'X-Forwarded-For': '203.0.113.9, 198.51.100.1' })).status, 200, 'the proxy appends the real client last');
    const direct = await serve({ limiter: new RateLimiter({ capacity: 50, refillPerSecond: 1, strikeCost: 100 }) });
    assert.equal((await post(`${direct}/check`, { bad: true }, { 'X-Forwarded-For': '203.0.113.9' })).status, 200);
    assert.equal((await post(`${direct}/check`, {}, { 'X-Forwarded-For': '198.51.100.1' })).status, 429, 'a header cannot buy a fresh identity');
  });

  it('works unchanged with no limiter', async () => {
    const url = await serve({});
    for (let i = 0; i < 30; i += 1) assert.equal((await post(`${url}/check`, { bad: true })).status, 200);
  });
});

describe('rate limits on a node', () => {
  const nodes = [];
  after(async () => { for (const node of nodes) await node.stop(); });
  // Genesis an hour ago so the node's own first proposal has a valid timestamp.
  const genesis = testGenesis({ createdAt: Date.now() - 3_600_000 });
  const start = async (options = {}) => {
    const node = await new FrobeniusNode({ genesis, store: new MemoryStore(), port: 0, discover: false, log: () => {}, ...options }).start();
    nodes.push(node);
    return `http://127.0.0.1:${node.port}`;
  };
  const junkVotes = node => Array.from({ length: 50 }, (_, round) => ({
    message: { ...votePayload('prevote', node.params.chainId, 1, round, null), validator: validatorWallets(4)[1].address, signature: 'ab'.repeat(3309) },
  }));

  it('stops checking forged consensus messages from an address after the first batch', async () => {
    const url = await start();
    const node = nodes.at(-1);
    assert.equal((await post(`${url}/p2p/consensus`, { messages: junkVotes(node) })).status, 200);
    assert.equal((await post(`${url}/p2p/consensus`, { messages: junkVotes(node) })).status, 429);
    assert.equal((await fetch(`${url}/healthz`)).status, 429);
  });

  it('holds forged transfers against the sender, but not transfers that are merely out of date', async () => {
    // No refill: the count below then depends on the charges alone, not on how fast this machine verifies signatures.
    const url = await start({ rateLimit: { refillPerSecond: 0 } });
    const chain = new Chain(nodes.at(-1).params, new MemoryStore());
    const stale = transfer(chain, wallet(1), wallet(2), BEAN, { nonce: 7 });
    for (let i = 0; i < 40; i += 1) {
      const response = await post(`${url}/api/tx`, stale);
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /Invalid nonce/);
    }
    const forged = transfer(chain, wallet(1), wallet(2), BEAN);
    forged.signature = 'ab'.repeat(3309);
    let refusedAt = null;
    for (let i = 1; i <= 25 && refusedAt === null; i += 1) {
      const response = await post(`${url}/api/tx`, forged);
      if (response.status === 429) refusedAt = i; else assert.match((await response.json()).error, /Invalid transaction signature/);
    }
    assert.ok(refusedAt !== null && refusedAt <= 21, `forged transfers were refused from request ${refusedAt}`);
  });

  it('can be switched off', async () => {
    const url = await start({ rateLimit: false });
    const node = nodes.at(-1);
    for (let i = 0; i < 3; i += 1) assert.equal((await post(`${url}/p2p/consensus`, { messages: junkVotes(node) })).status, 200);
  });
});
