import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MAX_FEE, prepareTransfer } from '../src/wallet.mjs';
import { BEAN, testParams } from './helpers.mjs';

const chainId = testParams().chainId;
const otherChain = testParams({ name: 'other' }).chainId;
const honest = { info: { chainId, minRelayFee: '1000' }, account: { nonce: 3, balance: (5n * BEAN).toString() } };

describe('what a wallet agrees to sign', () => {
  it('uses the node minimum fee and nonce when they are reasonable', () => {
    const plan = prepareTransfer({ ...honest, amount: BEAN });
    assert.deepEqual(plan, { chainId, name: 'test', pinned: false, nonce: 3, fee: 1_000n });
  });

  it('refuses a fee the node inflates beyond the limit, unless the user set the fee', () => {
    const greedy = { ...honest, info: { chainId, minRelayFee: (4n * BEAN).toString() } };
    assert.throws(() => prepareTransfer({ ...greedy, amount: BEAN }), /above this wallet's limit of 0\.01\. Nothing was signed/);
    assert.throws(() => prepareTransfer({ ...greedy, amount: BEAN, maxFee: BEAN }), /above this wallet's limit of 1\./);
    assert.equal(prepareTransfer({ ...greedy, amount: BEAN, maxFee: 4n * BEAN }).fee, 4n * BEAN);
    assert.equal(prepareTransfer({ ...greedy, amount: BEAN, fee: 2_000n }).fee, 2_000n);
    assert.equal(DEFAULT_MAX_FEE, 10_000n);
  });

  it('refuses a node on another network once the network is pinned', () => {
    assert.equal(prepareTransfer({ ...honest, amount: BEAN, expectedChainId: chainId }).pinned, true);
    assert.throws(() => prepareTransfer({ ...honest, amount: BEAN, expectedChainId: otherChain }), /different network[\s\S]*Nothing was signed/);
  });

  it('refuses malformed answers', () => {
    assert.throws(() => prepareTransfer({ info: { chainId: 'mainnet', minRelayFee: '1000' }, account: honest.account, amount: BEAN }), /valid Frobenius chain id/);
    assert.throws(() => prepareTransfer({ info: honest.info, account: { nonce: -1 }, amount: BEAN }), /valid account nonce/);
    assert.throws(() => prepareTransfer({ info: { chainId, minRelayFee: 1000 }, account: honest.account, amount: BEAN }), /valid minimum fee/);
    assert.throws(() => prepareTransfer({ info: { chainId, minRelayFee: '-5' }, account: honest.account, amount: BEAN }), /valid minimum fee/);
    assert.throws(() => prepareTransfer({ ...honest, amount: 6n * BEAN }), /balance too small/);
  });
});

// The command itself, against a stand-in node on localhost that records what it is sent.
describe('frob send', () => {
  const cli = fileURLToPath(new URL('../bin/frob.mjs', import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), 'frob-wallet-test-'));
  const walletFile = join(directory, 'wallet.json');
  let server; let url; let posted; let info;

  const frob = (...args) => new Promise(resolve => {
    const child = execFile(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { env: { PATH: process.env.PATH } },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
    child.stdin.end();
  });
  const send = (...extra) => frob('send', '--wallet', walletFile, '--to', JSON.parse(readFileSync(walletFile, 'utf8')).address, '--amount', '1', '--node', url, ...extra);

  before(async () => {
    assert.equal((await frob('keygen', '--out', walletFile)).code, 0);
    server = http.createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        response.setHeader('Content-Type', 'application/json');
        if (request.url.startsWith('/api/info')) response.end(JSON.stringify(info));
        else if (request.url.startsWith('/api/account')) response.end(JSON.stringify({ nonce: 0 }));
        else { posted.push(JSON.parse(body)); response.end(JSON.stringify({ id: 'ab'.repeat(48), status: 'pending' })); }
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => { server.close(); rmSync(directory, { recursive: true, force: true }); });

  it('does not sign without a confirmation or a pinned network', async () => {
    posted = []; info = { chainId, minRelayFee: '1000' };
    const unattended = await send();
    assert.notEqual(unattended.code, 0);
    assert.match(unattended.stderr, /Not signing without confirmation/);
    const unpinned = await send('--yes');
    assert.notEqual(unpinned.code, 0);
    assert.match(unpinned.stderr, /needs the network pinned/);
    assert.equal(posted.length, 0);
  });

  it('signs for the pinned network with the ordinary fee and shows what it signs', async () => {
    posted = []; info = { chainId, minRelayFee: '1000' };
    const result = await send('--yes', '--chain-id', chainId);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Fee +0\.001 Beans\nTotal +1\.001 Beans/);
    assert.equal(posted.length, 1);
    assert.deepEqual([posted[0].payload.chainId, posted[0].payload.amount, posted[0].payload.fee], [chainId, '1000000', '1000']);
  });

  it('signs nothing when the node inflates the fee or reports another network', async () => {
    posted = []; info = { chainId, minRelayFee: (999n * BEAN).toString() };
    const greedy = await send('--yes', '--chain-id', chainId);
    assert.notEqual(greedy.code, 0);
    assert.match(greedy.stderr, /fee of 999 Beans, above this wallet's limit/);
    info = { chainId: otherChain, minRelayFee: '1000' };
    const elsewhere = await send('--yes', '--chain-id', chainId);
    assert.notEqual(elsewhere.code, 0);
    assert.match(elsewhere.stderr, /different network/);
    assert.equal(posted.length, 0);
  });
});
