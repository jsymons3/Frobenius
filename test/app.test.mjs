import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FrobeniusApp } from '../src/app.mjs';
import { FrobeniusNode } from '../src/node.mjs';
import { MemoryStore } from '../src/store.mjs';
import { loadParams } from '../src/consensus.mjs';
import { checkVault, openWallet, sealWallet } from '../src/vault.mjs';
import { BEAN, testGenesis, validatorEntry, wallet } from './helpers.mjs';

const TIMEOUTS = { propose: 1_500, prevote: 600, precommit: 600, delta: 300, max: 10_000 };
const KDF = { N: 1024, r: 8, p: 1 }; // cheap, for tests only
const PASSWORD = 'correct horse battery';
const cleanup = [];
after(async () => { for (const step of cleanup.reverse()) await step(); });

async function waitFor(condition, message, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(`Timed out waiting for ${message}`);
}

async function startNode(genesis, validator = null) {
  const node = new FrobeniusNode({ genesis, store: new MemoryStore(), port: 0, pollInterval: 300, timeouts: TIMEOUTS, validatorSeed: validator?.seed ?? null, log: () => {} });
  await node.start();
  node.url = `http://127.0.0.1:${node.port}`;
  cleanup.push(() => node.stop());
  return node;
}

async function startApp(options = {}) {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'frobenius-app-'));
  const app = new FrobeniusApp({ dataDir, port: 0, kdf: KDF, nodeOptions: { pollInterval: 300, timeouts: TIMEOUTS }, ...options });
  await app.start();
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await app.stop(); } };
  cleanup.push(async () => { await stop(); if (!options.dataDir) rmSync(dataDir, { recursive: true, force: true }); });
  // Follow the session link the way a browser does, and keep its cookie.
  const opened = await fetch(app.sessionUrl, { redirect: 'manual' });
  assert.equal(opened.status, 303);
  const cookie = opened.headers.get('set-cookie').split(';')[0];
  assert.match(opened.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  const call = async (path, body, headers = {}) => {
    const response = await fetch(`${app.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  return { app, dataDir, cookie, call, stop };
}

describe('wallet vault', () => {
  it('encrypts a seed, opens only with its password, and detects tampering', async () => {
    const { seed, address } = wallet(9);
    const vault = await sealWallet(seed, PASSWORD, { kdf: KDF });
    assert.equal(vault.address, address);
    assert.ok(!JSON.stringify(vault).includes(seed), 'the vault never shows the seed');
    assert.equal((await openWallet(vault, PASSWORD)).seed, seed);
    await assert.rejects(openWallet(vault, 'wrong password!'), /Wrong password/);
    await assert.rejects(openWallet({ ...vault, address: wallet(8).address }, PASSWORD), /Wrong password/);
    await assert.rejects(openWallet({ ...vault, ciphertext: `00${vault.ciphertext.slice(2)}` }, PASSWORD), /Wrong password/);
    await assert.rejects(sealWallet(seed, 'short', { kdf: KDF }), /at least 10 characters/);
    assert.throws(() => checkVault({ ...vault, kdf: { ...vault.kdf, N: 2 ** 30 } }), /not a Frobenius wallet vault/);
    const again = await sealWallet(seed, PASSWORD, { kdf: KDF });
    assert.notEqual(again.ciphertext, vault.ciphertext, 'each vault has its own salt and nonce');
  });
});

describe('the wallet app', () => {
  it('is reachable only through its session link and its own origin', async () => {
    const { app, call, cookie } = await startApp();
    const plain = await fetch(`${app.url}/app/state`);
    assert.equal(plain.status, 401);
    assert.equal((await fetch(`${app.url}/`)).status, 403, 'the page itself needs the session');
    assert.equal((await fetch(`${app.url}/?k=${'0'.repeat(64)}`, { redirect: 'manual' })).status, 403);
    assert.equal((await call('/app/state')).status, 200);
    // DNS rebinding: the right address under someone else's name.
    const rebound = await new Promise((resolve, reject) => {
      http.get(`${app.url}/app/state`, { headers: { Cookie: cookie, Host: 'attacker.example' } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject);
    });
    assert.equal(rebound, 403);
    // Another site posting with the user's cookie.
    assert.equal((await call('/app/wallet/lock', {}, { Origin: 'https://attacker.example' })).status, 403);
    const form = await fetch(`${app.url}/app/wallet/lock`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'text/plain' }, body: '{}' });
    assert.equal(form.status, 415);
    const page = await fetch(`${app.url}/`, { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
    assert.ok(!(await page.text()).includes('__NONCE__'));
    assert.equal(page.headers.get('access-control-allow-origin'), null);
  });

  it('creates a wallet, joins a network it verifies, sends Beans, and remembers both after a restart', async () => {
    const founder = wallet(1);
    const genesis = testGenesis({ createdAt: Date.now() - 3_600_000, validators: [validatorEntry(founder)] });
    const validator = await startNode(genesis, founder);
    const chainId = loadParams(genesis).chainId;

    const sender = await startApp();
    assert.equal((await sender.call('/app/wallet/import', { seed: 'not a key', password: PASSWORD })).status, 400);
    assert.equal((await sender.call('/app/wallet/import', { seed: founder.seed, password: 'short' })).status, 400);
    assert.equal((await sender.call('/app/wallet/import', { seed: founder.seed.toUpperCase(), password: PASSWORD })).status, 200);
    assert.equal((await sender.call('/app/wallet/create', { password: PASSWORD })).status, 400, 'one wallet per app');
    const stored = readFileSync(join(sender.dataDir, 'wallet.vault'), 'utf8');
    assert.ok(!stored.includes(founder.seed));

    const preview = await sender.call('/app/network/preview', { node: validator.url });
    assert.equal(preview.data.chainId, chainId);
    assert.equal(preview.data.secure, true, 'a node on this computer needs no https');
    const wrong = await sender.call('/app/network/join', { node: validator.url, chainId: chainId.replace(/.$/, c => (c === '0' ? '1' : '0')) });
    assert.equal(wrong.status, 400);
    assert.match(wrong.data.error, /different network/);
    assert.equal((await sender.call('/app/state')).data.network, null);
    assert.equal((await sender.call('/app/network/join', { node: validator.url, chainId })).status, 200);

    // A network ID pinned at start cannot be swapped on the page, and an unreachable node is not fatal.
    const pinned = await startApp({ join: 'http://127.0.0.1:9', chainId: `frobenius-test-${'0'.repeat(96)}` });
    assert.match((await pinned.call('/app/state')).data.notice, /Could not reach/);
    assert.match((await pinned.call('/app/network/join', { node: validator.url, chainId })).data.error, /different network/);
    await pinned.stop();

    const receiver = await startApp({ join: validator.url, chainId });
    const created = await receiver.call('/app/wallet/create', { password: PASSWORD });
    assert.match(created.data.seed, /^[0-9a-f]{64}$/);
    const to = created.data.address;
    assert.equal((await receiver.call('/app/state')).data.network.chainId, chainId, 'a network pinned on the command line is joined at start');

    await waitFor(async () => (await sender.call('/app/state')).data.node.synced, 'the sender to sync');
    assert.equal((await sender.call('/app/state')).data.account.transactions.at(-1).type, 'genesis');

    assert.equal((await sender.call('/app/send', { to, amount: '12.5', memo: '' })).status, 409, 'nothing is signed without a review');
    assert.equal((await sender.call('/app/send/quote', { to: 'beans1nope', amount: '1' })).status, 400);
    assert.equal((await sender.call('/app/send/quote', { to, amount: '1e3' })).status, 400);
    assert.match((await sender.call('/app/send/quote', { to, amount: '999999999' })).data.error, /balance is too small/);
    const quote = await sender.call('/app/send/quote', { to, amount: '12.5', memo: 'lunch' });
    assert.deepEqual([quote.data.amount, quote.data.fee, quote.data.total], ['12.5', '0.001', '12.501']);
    assert.equal((await sender.call('/app/send', { to, amount: '13', memo: 'lunch' })).status, 409, 'a changed transfer needs a new review');
    await sender.call('/app/send/quote', { to, amount: '12.5', memo: 'lunch' });
    const sent = await sender.call('/app/send', { to, amount: '12.5', memo: 'lunch' });
    assert.equal(sent.status, 200);

    await waitFor(() => validator.chain.balance(to) === 125n * BEAN / 10n, 'the validator to confirm the transfer');
    await waitFor(async () => (await receiver.call('/app/state')).data.account.balance === '12.5', 'the receiver to see its Beans');
    const received = (await receiver.call('/app/state')).data.account.transactions[0];
    assert.deepEqual([received.type, received.amount, received.memo, received.from], ['receive', '12.5', 'lunch', founder.address]);

    await sender.call('/app/wallet/lock', {});
    assert.equal((await sender.call('/app/send/quote', { to, amount: '1' })).status, 401);
    assert.equal((await sender.call('/app/wallet/unlock', { password: 'wrong password!' })).status, 401);
    assert.equal((await sender.call('/app/wallet/backup', { password: 'wrong password!' })).status, 401);
    assert.equal((await sender.call('/app/wallet/backup', { password: PASSWORD })).data.seed, founder.seed);

    // The same data directory brings back the wallet (locked) and the network.
    await sender.stop();
    assert.ok(!existsSync(join(sender.dataDir, 'session.json')));
    const reopened = await startApp({ dataDir: sender.dataDir });
    const state = (await reopened.call('/app/state')).data;
    assert.deepEqual([state.wallet.exists, state.wallet.unlocked, state.wallet.address], [true, false, founder.address]);
    assert.equal(state.network.chainId, chainId);
    assert.equal((await reopened.call('/app/wallet/unlock', { password: PASSWORD })).status, 200);
    await reopened.call('/app/network/leave', {});
    assert.equal((await reopened.call('/app/state')).data.network, null);
    rmSync(sender.dataDir, { recursive: true, force: true });
  });

  it('validates with its wallet once switched on', async () => {
    // The only validator is the app's own wallet, so no block exists until the app votes.
    const owner = wallet(2);
    const genesis = testGenesis({ createdAt: Date.now() - 3_600_000, validators: [validatorEntry(owner)], allocations: [] });
    const observer = await startNode(genesis);
    const { app, call } = await startApp();
    await call('/app/wallet/import', { seed: owner.seed, password: PASSWORD });
    await call('/app/network/join', { node: observer.url, chainId: loadParams(genesis).chainId });
    let node = (await call('/app/state')).data.node;
    assert.deepEqual([node.inValidatorSet, node.validating, node.signing], [true, false, false]);
    assert.deepEqual(Object.keys((await call('/app/validator/record')).data), ['address', 'publicKey']);

    await call('/app/wallet/lock', {});
    assert.equal((await call('/app/validator', { enabled: true })).status, 401, 'turning validating on needs the wallet unlocked');
    await call('/app/wallet/unlock', { password: PASSWORD });
    assert.equal((await call('/app/validator', { enabled: true })).status, 200);
    await waitFor(() => observer.chain.height >= 2, 'the app to produce blocks the observer accepts');
    // Locking the page does not stop the node from validating.
    await call('/app/wallet/lock', {});
    node = (await call('/app/state')).data.node;
    assert.deepEqual([node.validating, node.signing, node.needsUnlockToValidate], [true, true, false]);
    const height = app.node.chain.height;
    await waitFor(() => app.node.chain.height > height, 'blocks to continue while locked');
    assert.ok(Number((await call('/app/state')).data.account.balance) > 0, 'block rewards arrive in the wallet');
    assert.equal((await call('/app/validator', { enabled: false })).status, 200);
    assert.equal((await call('/app/state')).data.node.signing, false);
  });
});

describe('frob app as a wrapped program', () => {
  it('stops cleanly when the program holding its standard input goes away', async () => {
    const { spawn } = await import('node:child_process');
    const { createServer } = await import('node:net');
    const port = await new Promise(resolve => {
      const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'frob-app-stdin-'));
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const cli = new URL('../bin/frob.mjs', import.meta.url).pathname;
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'app', '--no-open', '--stdin-stop', '--data', dataDir, '--port', String(port)],
      { stdio: ['pipe', 'pipe', 'inherit'] });
    cleanup.push(() => { child.kill('SIGKILL'); });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
    const sessionFile = join(dataDir, 'session.json');
    await waitFor(() => existsSync(sessionFile) && /http:\/\/127\.0\.0\.1:\d+\/\?k=/.test(output), 'the app to announce its link');
    const opened = await fetch(JSON.parse(readFileSync(sessionFile, 'utf8')).url, { redirect: 'manual' });
    assert.equal(opened.status, 303);
    assert.match(opened.headers.get('set-cookie'), /^frobenius_session_\d+=/);
    child.stdin.end();
    assert.equal(await exited, 0);
    assert.equal(existsSync(sessionFile), false);
  });
});
