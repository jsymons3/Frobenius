import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatBeans, generateWallet, parseBeans, validateAddress } from './crypto.mjs';
import { ConsensusError, loadParams, transactionId } from './consensus.mjs';
import { PolicyError } from './mempool.mjs';
import { FrobeniusNode, SOFTWARE } from './node.mjs';
import { fetchJSON } from './http.mjs';
import { DEFAULT_MAX_FEE, createTransfer, prepareTransfer } from './wallet.mjs';
import { MIN_PASSWORD_LENGTH, VaultError, checkVault, openWallet, sealWallet } from './vault.mjs';

const PAGE = readFileSync(fileURLToPath(new URL('./ui/app.html', import.meta.url)), 'utf8');
const BODY_LIMIT = 16 * 1024;
const GENESIS_LIMIT = 2 * 1024 * 1024;
const MEMO_LIMIT = 140;

/** A mistake by the person using the app; its message is shown to them as is. */
export class AppError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function normalizeOrigin(value) {
  let url;
  const text = typeof value === 'string' ? value.trim() : '';
  // Without a scheme: https, except for a node on this same computer.
  const scheme = /^[a-z]+:\/\//i.test(text) ? '' : /^(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(text) ? 'http://' : 'https://';
  try { url = new URL(`${scheme}${text}`); }
  catch { throw new AppError('Enter the address of a Frobenius node, such as https://beans.example.'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new AppError('A node address starts with https:// or http://.');
  if (url.username || url.password || url.search || url.hash) throw new AppError('Enter only the node address, without a path or query.');
  return url.origin;
}

const isLoopback = origin => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname);

function writeFileAtomic(file, text) {
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, file);
}

/**
 * The wallet app: one person's wallet and their own node behind a page served
 * only to this computer.
 *
 * The node verifies the chain for the wallet, so balances and history never rest
 * on someone else's word. The wallet seed stays in an encrypted vault on disk and
 * is held in memory only while the wallet is unlocked (or while this node is
 * validating with it). The page is reachable only with the session link this
 * process prints: a cookie set from that link authorises every request, and the
 * Host and Origin checks keep other websites from reaching it through the browser.
 */
export class FrobeniusApp {
  #token = randomBytes(32).toString('hex');
  #server = null;
  #vault = null;
  #wallet = null; // { seed, publicKey, address } while unlocked
  #validatorSeed = null; // kept while validating, even after the page locks
  #lockTimer = null;
  #rebroadcastTimer = null;
  #busy = Promise.resolve();
  #network = null; // { genesis, peers, validating }
  #quoted = null;

  constructor({ dataDir, port = 8790, join = null, chainId = null, autoLockMs = 15 * 60_000, kdf = undefined, nodeOptions = {}, log = () => {} }) {
    if (typeof dataDir !== 'string' || !isAbsolute(dataDir)) throw new Error('The app data directory must be an absolute path.');
    this.dataDir = dataDir;
    this.options = { port, join, chainId, autoLockMs, kdf, nodeOptions };
    this.log = log;
    this.node = null;
    this.params = null;
    this.events = [];
    this.startupNotice = null;
  }

  get url() { return `http://127.0.0.1:${this.port}`; }
  // Cookies ignore ports, so the name carries it: two apps on one computer keep separate sessions.
  get #cookie() { return `frobenius_session_${this.port}`; }
  /** The link that opens the app; whoever holds it controls the wallet page. */
  get sessionUrl() { return `${this.url}/?k=${this.#token}`; }
  #file(name) { return join(this.dataDir, name); }

  async start() {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    chmodSync(this.dataDir, 0o700);
    if (existsSync(this.#file('wallet.vault'))) this.#vault = checkVault(JSON.parse(readFileSync(this.#file('wallet.vault'), 'utf8')));
    if (existsSync(this.#file('network.json'))) {
      const saved = JSON.parse(readFileSync(this.#file('network.json'), 'utf8'));
      this.#network = { genesis: saved.genesis, peers: (saved.peers ?? []).map(normalizeOrigin), validating: saved.validating === true };
      await this.#startNode();
    } else if (this.options.join && this.options.chainId) {
      // Pinned on the command line: the person already chose this exact network.
      // If the node cannot be reached right now, the page offers to try again.
      try { await this.#join(this.options.join, this.options.chainId); }
      catch (error) { if (!(error instanceof AppError)) throw error; this.startupNotice = error.message; }
    }
    this.#server = http.createServer({ maxHeaderSize: 16 * 1024, requestTimeout: 30_000, headersTimeout: 10_000 }, (request, response) => this.#handle(request, response));
    await new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(this.options.port, '127.0.0.1', () => { this.#server.removeListener('error', reject); resolve(); });
    });
    this.port = this.#server.address().port;
    writeFileSync(this.#file('session.json'), `${JSON.stringify({ pid: process.pid, url: this.sessionUrl })}\n`, { mode: 0o600 });
    this.#rebroadcastTimer = setInterval(() => this.#rebroadcast(), 20_000);
    this.#rebroadcastTimer.unref();
    return this;
  }

  async stop() {
    clearInterval(this.#rebroadcastTimer);
    clearTimeout(this.#lockTimer);
    this.#wallet = null;
    this.#validatorSeed = null;
    rmSync(this.#file('session.json'), { force: true });
    if (this.#server) {
      await new Promise(done => { this.#server.close(done); this.#server.closeAllConnections(); });
      this.#server = null;
    }
    await this.#stopNode();
  }

  // ------------------------------------------------------------ node

  #record(entry) {
    if (['fatal', 'warning', 'peer-banned', 'peer-unreachable'].includes(entry.event)) {
      this.events.unshift({ time: Date.now(), ...entry });
      this.events.length = Math.min(this.events.length, 50);
    }
    this.log(entry);
  }

  async #startNode() {
    this.params = loadParams(this.#network.genesis);
    const validatorSeed = this.#network.validating ? this.#validatorSeed : null;
    const node = new FrobeniusNode({
      genesis: this.#network.genesis, dataDir: join(this.dataDir, 'chains', this.params.genesisHash.slice(0, 24)),
      port: 0, host: '127.0.0.1', peers: this.#network.peers, validatorSeed, log: entry => this.#record(entry),
      ...this.options.nodeOptions,
    });
    await node.start();
    this.node = node;
    this.nodeStartedAt = Date.now();
  }

  async #stopNode() {
    const node = this.node;
    this.node = null;
    if (node) await node.stop();
  }

  #saveNetwork() {
    writeFileAtomic(this.#file('network.json'), `${JSON.stringify({ version: 1, ...this.#network }, null, 2)}\n`);
  }

  /** What a node says its network is. Nothing is saved or trusted yet. */
  async #describe(address) {
    const origin = normalizeOrigin(address);
    let genesis;
    try { genesis = await fetchJSON(`${origin}/api/genesis`, { timeout: 15_000, maxBytes: GENESIS_LIMIT }); }
    catch (error) { throw new AppError(`Could not reach a Frobenius node at ${origin} (${error.message}).`); }
    let params;
    try { params = loadParams(genesis); }
    catch (error) { throw new AppError(`${origin} did not return a valid Frobenius network (${error.message}).`); }
    return { origin, genesis, params };
  }

  async #join(address, expectedChainId) {
    if (this.#network) throw new AppError('This app has already joined a network. Leave it first.');
    const { origin, genesis, params } = await this.#describe(address);
    // A network ID given on the command line outranks whatever is confirmed on the page.
    for (const expected of [expectedChainId, this.options.chainId]) {
      if (expected && params.chainId !== expected) {
        throw new AppError(`That node is on a different network than the one you were given.\n  expected ${expected}\n  reported ${params.chainId}`);
      }
    }
    this.#network = { genesis, peers: [origin], validating: false };
    try { await this.#startNode(); }
    catch (error) { this.#network = null; this.params = null; throw error; }
    this.#saveNetwork();
  }

  /** Offer pending transfers from this wallet again: a peer that was unreachable when they were sent never heard them. */
  #rebroadcast() {
    const address = this.#vault?.address;
    if (!this.node || !address) return;
    for (const transaction of this.node.mempool.forAddress(address)) {
      if (transaction.payload.from === address) this.node.peers.broadcast('/p2p/tx', transaction);
    }
  }

  // ------------------------------------------------------------ wallet

  #touch() {
    clearTimeout(this.#lockTimer);
    if (!this.#wallet || !(this.options.autoLockMs > 0)) return;
    this.#lockTimer = setTimeout(() => this.#lock(), this.options.autoLockMs);
    this.#lockTimer.unref();
  }

  #lock() {
    clearTimeout(this.#lockTimer);
    this.#wallet = null;
    this.#quoted = null;
  }

  #requireUnlocked() {
    if (!this.#wallet) throw new AppError('Unlock the wallet first.', 401);
    return this.#wallet;
  }

  async #storeWallet(seed, password) {
    if (this.#vault) throw new AppError('This app already has a wallet. Back it up and move it away before creating another.');
    let vault;
    try { vault = await sealWallet(seed, password, this.options.kdf ? { kdf: this.options.kdf } : {}); }
    catch (error) { throw error instanceof VaultError ? new AppError(error.message) : error; }
    writeFileSync(this.#file('wallet.vault'), `${JSON.stringify(vault, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    this.#vault = vault;
    this.#wallet = generateWallet(new Uint8Array(Buffer.from(seed, 'hex')));
    this.#touch();
  }

  async #open(password) {
    if (!this.#vault) throw new AppError('There is no wallet yet.');
    try { return await openWallet(this.#vault, password); }
    catch (error) { throw error instanceof VaultError ? new AppError(error.message, 401) : error; }
  }

  // ------------------------------------------------------------ what the page sees

  state() {
    const node = this.node;
    const address = this.#vault?.address ?? null;
    const result = {
      software: SOFTWARE, minPasswordLength: MIN_PASSWORD_LENGTH, maxFee: formatBeans(DEFAULT_MAX_FEE),
      suggestedNode: this.#network ? null : this.options.join, notice: this.#network ? null : this.startupNotice ?? null,
      wallet: { exists: this.#vault !== null, unlocked: this.#wallet !== null, address },
      network: null, node: null, account: null, events: this.events.slice(0, 10).map(({ time, event, error, message, peer, reason }) => ({ time, event, detail: error ?? message ?? reason ?? peer ?? '' })),
    };
    if (!node) return result;
    const info = node.chain.info();
    const peers = node.peers.reachable();
    const age = Date.now() - info.tipTimestamp;
    result.network = { name: info.name, chainId: info.chainId, peers: this.#network.peers };
    result.node = {
      height: info.height, tipTimestamp: info.tipTimestamp, blockInterval: info.blockInterval,
      peers: peers.count, peerHeight: peers.height, connecting: peers.count === 0 && Date.now() - this.nodeStartedAt < 20_000,
      // Caught up with every peer that answers, and the chain itself is moving.
      synced: peers.count > 0 && info.height >= peers.height - 1,
      stalled: info.height > 0 && age > Math.max(60_000, info.blockInterval * 12),
      validatorCount: info.validatorCount, quorum: info.quorum,
      issuedSupply: formatBeans(info.issuedSupply), totalSupply: formatBeans(info.totalSupply),
      validating: this.#network.validating, signing: node.bft.isValidator,
      inValidatorSet: address !== null && node.chain.validators.some(entry => entry.address === address),
      needsUnlockToValidate: this.#network.validating && this.#validatorSeed === null,
    };
    if (address) {
      const account = node.account(address);
      const item = entry => ({
        id: entry.id, type: entry.type ?? (entry.from === address ? (entry.to === address ? 'self' : 'send') : 'receive'),
        amount: formatBeans(entry.amount), fee: formatBeans(entry.fee), from: entry.from, to: entry.to,
        height: entry.height ?? null, timestamp: entry.timestamp ?? null, memo: entry.memo ?? '', status: entry.status ?? 'confirmed',
      });
      result.account = {
        balance: formatBeans(account.balance), pendingBalance: formatBeans(account.pendingBalance),
        pending: account.pending.map(item), transactions: account.transactions.map(item),
      };
    }
    return result;
  }

  #quote({ to, amount, memo = '' }) {
    const wallet = this.#requireUnlocked();
    if (!this.node) throw new AppError('Join a network first.');
    if (!validateAddress(to)) throw new AppError('That is not a valid Bean address. Addresses start with beans1 and are 110 characters long.');
    if (typeof memo !== 'string' || Buffer.byteLength(memo, 'utf8') > MEMO_LIMIT) throw new AppError(`A note can be at most ${MEMO_LIMIT} bytes.`);
    let value;
    try { value = parseBeans(typeof amount === 'string' ? amount.trim() : amount); }
    catch { throw new AppError('Enter an amount in Beans, with at most 6 decimal places.'); }
    if (value <= 0n) throw new AppError('Enter an amount greater than zero.');
    const info = { chainId: this.params.chainId, minRelayFee: this.node.mempool.options.minRelayFee.toString() };
    let plan;
    try { plan = prepareTransfer({ info, account: this.node.account(wallet.address), amount: value, expectedChainId: this.params.chainId }); }
    catch (error) { throw new AppError(error.message.replace('The node reports a balance', 'Your balance is').replace(' Pass --fee or --max-fee only if you accept it.', '')); }
    return { wallet, to, memo, value, plan };
  }

  // ------------------------------------------------------------ requests

  #routes = {
    'GET /app/state': () => this.state(),
    'POST /app/wallet/create': async ({ password }) => {
      const { seed } = generateWallet();
      await this.#storeWallet(seed, password);
      return { address: this.#vault.address, seed };
    },
    'POST /app/wallet/import': async ({ seed, password }) => {
      const value = typeof seed === 'string' ? seed.trim().toLowerCase() : '';
      if (!/^[0-9a-f]{64}$/.test(value)) throw new AppError('A recovery key is 64 characters, using only 0-9 and a-f.');
      await this.#storeWallet(value, password);
      return { address: this.#vault.address };
    },
    'POST /app/wallet/unlock': async ({ password }) => {
      this.#wallet = await this.#open(password);
      this.#touch();
      if (this.#network?.validating && this.#validatorSeed === null) {
        this.#validatorSeed = this.#wallet.seed;
        await this.#stopNode();
        await this.#startNode();
      }
      return {};
    },
    'POST /app/wallet/lock': () => { this.#lock(); return {}; },
    'POST /app/wallet/backup': async ({ password }) => ({ seed: (await this.#open(password)).seed }),
    'POST /app/network/preview': async ({ node }) => {
      const { origin, params } = await this.#describe(node);
      return {
        origin, secure: origin.startsWith('https:') || isLoopback(origin), name: params.genesis.name, chainId: params.chainId,
        expectedChainId: this.options.chainId,
        validators: params.validators.length, totalSupply: formatBeans(params.totalSupply), allocated: formatBeans(params.allocated),
        blockReward: formatBeans(params.blockReward), blockInterval: params.blockInterval,
      };
    },
    'POST /app/network/join': async ({ node, chainId }) => {
      if (typeof chainId !== 'string') throw new AppError('Confirm the network first.');
      await this.#join(node, chainId);
      return {};
    },
    'POST /app/network/leave': async () => {
      if (!this.#network) return {};
      await this.#stopNode();
      this.#network = null;
      this.params = null;
      this.#validatorSeed = null;
      rmSync(this.#file('network.json'), { force: true });
      return {};
    },
    'POST /app/send/quote': body => {
      const { to, memo, value, plan } = this.#quote(body);
      this.#quoted = { to, memo, amount: value.toString(), fee: plan.fee.toString() };
      return { to, memo, network: plan.name, amount: formatBeans(value), fee: formatBeans(plan.fee), total: formatBeans(value + plan.fee) };
    },
    'POST /app/send': body => {
      const { wallet, to, memo, value, plan } = this.#quote(body);
      // Sign only what the person was just shown.
      const quoted = this.#quoted;
      this.#quoted = null;
      if (!quoted || quoted.to !== to || quoted.memo !== memo || quoted.amount !== value.toString() || quoted.fee !== plan.fee.toString()) {
        throw new AppError('The transfer changed after you reviewed it. Review it again.', 409);
      }
      const transaction = createTransfer({ seed: wallet.seed, from: wallet.address, chainId: plan.chainId, to, amount: value, fee: plan.fee, nonce: plan.nonce, memo });
      let result;
      try { result = this.node.submitTransaction(transaction); }
      catch (error) {
        if (error instanceof ConsensusError || error instanceof PolicyError) throw new AppError(error.message);
        throw error;
      }
      return { id: result.id ?? transactionId(transaction), status: result.status };
    },
    'GET /app/validator/record': () => {
      if (!this.#vault) throw new AppError('Create a wallet first.');
      return { address: this.#vault.address, publicKey: this.#vault.publicKey };
    },
    'POST /app/validator': async ({ enabled }) => {
      if (!this.#network) throw new AppError('Join a network first.');
      if (enabled === true) this.#validatorSeed = this.#requireUnlocked().seed;
      else this.#validatorSeed = null;
      this.#network.validating = enabled === true;
      this.#saveNetwork();
      await this.#stopNode();
      await this.#startNode();
      return {};
    },
  };

  #authorised(request) {
    const cookies = String(request.headers.cookie ?? '').split(';').map(part => part.trim().split('='));
    const value = cookies.find(([name]) => name === this.#cookie)?.[1] ?? '';
    return value.length === this.#token.length && timingSafeEqual(Buffer.from(value), Buffer.from(this.#token));
  }

  #send(response, status, body, headers = {}) {
    if (response.destroyed || response.writableEnded) return;
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    response.writeHead(status, {
      'Content-Type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Cross-Origin-Resource-Policy': 'same-origin', ...headers,
    });
    response.end(text);
  }

  async #handle(request, response) {
    try {
      // A page on another site can only reach this server under this server's own
      // name: a request for any other Host is a DNS-rebinding attempt.
      const allowedHosts = [`127.0.0.1:${this.port}`, `localhost:${this.port}`];
      if (!allowedHosts.includes(request.headers.host)) { this.#send(response, 403, { error: 'Open the app at its 127.0.0.1 address.' }); return; }
      const url = new URL(request.url, this.url);
      if (request.method === 'GET' && url.pathname === '/') {
        const key = url.searchParams.get('k');
        if (key !== null) {
          const ok = key.length === this.#token.length && timingSafeEqual(Buffer.from(key), Buffer.from(this.#token));
          if (!ok) { this.#send(response, 403, notice('This link has expired', 'Start the app again and use the new link it prints.')); return; }
          this.#send(response, 303, '', { Location: '/', 'Set-Cookie': `${this.#cookie}=${this.#token}; HttpOnly; SameSite=Strict; Path=/` });
          return;
        }
        if (!this.#authorised(request)) { this.#send(response, 403, notice('Open Frobenius from its link', 'For your safety this page only opens from the link the app printed when it started. Look in the Terminal window where Frobenius is running.')); return; }
        const nonce = randomBytes(16).toString('base64');
        this.#send(response, 200, PAGE.replaceAll('__NONCE__', nonce), {
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        });
        return;
      }
      const route = Object.hasOwn(this.#routes, `${request.method} ${url.pathname}`) ? this.#routes[`${request.method} ${url.pathname}`] : null;
      if (!route) { this.#send(response, 404, { error: 'Unknown endpoint.' }); return; }
      if (!this.#authorised(request)) { this.#send(response, 401, { error: 'Open the app from the link it printed when it started.' }); return; }
      let body = {};
      if (request.method === 'POST') {
        const origin = request.headers.origin;
        if (origin !== undefined && !allowedHosts.map(host => `http://${host}`).includes(origin)) { this.#send(response, 403, { error: 'Cross-site request refused.' }); return; }
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) { this.#send(response, 415, { error: 'Expected application/json.' }); return; }
        const chunks = [];
        let length = 0;
        for await (const chunk of request) {
          length += chunk.length;
          if (length > BODY_LIMIT) { this.#send(response, 413, { error: 'Request is too large.' }, { Connection: 'close' }); return; }
          chunks.push(chunk);
        }
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) { this.#send(response, 400, { error: 'Request body must be a JSON object.' }); return; }
        this.#touch();
      }
      // One change at a time: a second click cannot interleave with a node restart.
      const run = request.method === 'POST' ? (this.#busy = this.#busy.catch(() => {}).then(() => route(body))) : route(body);
      this.#send(response, 200, await run);
    } catch (error) {
      if (error instanceof AppError) { this.#send(response, error.status, { error: error.message }); return; }
      this.log({ event: 'app-error', error: error.message });
      this.#send(response, 500, { error: `Something went wrong inside the app: ${error.message}` });
    }
  }
}

function notice(title, text) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Frobenius</title>`
    + `<body style="font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1.5rem;color:#1c1917;background:#faf7f2"><h1 style="font-size:1.4rem">${title}</h1><p>${text}</p>`;
}
