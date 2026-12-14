#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { chownSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { formatBeans, generateWallet, parseBeans, signPayload, validateAddress } from '../src/crypto.mjs';
import { approvalPayload, createGenesis, loadParams, quorum } from '../src/consensus.mjs';
import { FrobeniusNode } from '../src/node.mjs';
import { FrobeniusApp } from '../src/app.mjs';
import { fetchJSON } from '../src/http.mjs';
import { DEFAULT_MAX_FEE, createTransfer, prepareTransfer } from '../src/wallet.mjs';

const HELP = `frob - Frobenius Beans protocol v3 tools

  frob keygen [--out wallet.json]
  frob genesis --name NAME --validator FILE [--validator FILE ...] [--alloc ADDRESS:BEANS ...]
               [--block-time SECONDS] [--reward BEANS] [--supply BEANS] [--out genesis.json]
  frob app [--join URL [--chain-id ID]] [--data DIR] [--port 8790] [--no-open] [--stdin-stop]
                                                              wallet and node in one, in your browser
  frob node --genesis genesis.json --data DIR [--port 8800] [--host 127.0.0.1] [--peer URL ...]
            [--public-url URL] [--validator-key wallet.json] [--min-fee BEANS] [--fast-start]
  frob node --init NAME --data DIR [--init-alloc ADDRESS:BEANS ...] [--init-block-time SECONDS]
            [--init-reward BEANS]                             start a new one-validator network
            [--trust-proxy]
  frob info [--node URL]
  frob validators [--node URL]                                show the active validator set
  frob validators new --out update.json --validator FILE ...  draft a new set (needs --node)
  frob validators sign --wallet FILE --file update.json       add your approval (offline)
  frob validators submit --file update.json [--node URL]      hand it to a validator node
  frob balance (--address ADDRESS | --wallet FILE) [--node URL]
  frob send --wallet FILE --to ADDRESS --amount BEANS [--fee BEANS] [--max-fee BEANS] [--memo TEXT]
            [--genesis FILE | --chain-id ID] [--yes] [--node URL]
  frob tx --id ID [--node URL]

app keeps an encrypted wallet and its own verifying node in --data (default ~/.frobenius, or
$FROBENIUS_APP_DIR) and serves the wallet page to this computer only. See docs/APP.md.
node --init creates DIR/validator.json and DIR/genesis.json the first time it runs and reuses them
afterwards; it also reads FROBENIUS_INIT_NETWORK, FROBENIUS_INIT_ALLOC (comma-separated),
FROBENIUS_INIT_BLOCK_TIME, and FROBENIUS_INIT_REWARD.

--node defaults to $FROBENIUS_NODE or http://127.0.0.1:8800. Amounts are in Beans (6 decimals).
A validator FILE is a wallet file or any JSON with "address" and "publicKey"; only the public
parts are read. The node command also reads FROBENIUS_GENESIS, FROBENIUS_DATA_DIR, PORT,
FROBENIUS_HOST, FROBENIUS_PEERS (comma-separated), FROBENIUS_PUBLIC_URL, and
FROBENIUS_VALIDATOR_SEED (64 hex characters) when the matching option is omitted.

send shows the network, fee, and total, and asks before signing. A node cannot choose your fee
beyond --max-fee (default ${formatBeans(DEFAULT_MAX_FEE)}) or your network once you pin it with --genesis, --chain-id, or
$FROBENIUS_CHAIN_ID. --yes skips the question and therefore requires a pinned network.
Behind a reverse proxy you run, start the node with --trust-proxy (or FROBENIUS_TRUST_PROXY=1) so
its per-address limits apply to the real client address in X-Forwarded-For.`;

const [command, ...rest] = process.argv.slice(2);
const env = process.env;
const nodeOption = { node: { type: 'string', default: env.FROBENIUS_NODE ?? 'http://127.0.0.1:8800' } };
const print = value => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
const fail = message => { process.stderr.write(`frob: ${message}\n`); process.exit(1); };
const args = options => parseArgs({ args: rest, options, strict: true }).values;
const api = (base, path, init) => fetchJSON(`${base.replace(/\/+$/, '')}${path}`, { maxBytes: 64 * 1024 * 1024, ...init });
const readJSON = file => JSON.parse(readFileSync(file, 'utf8'));

function readWallet(file) {
  const wallet = readJSON(file);
  if (!validateAddress(wallet.address) || !/^[0-9a-f]{64}$/.test(wallet.seed ?? '')) fail(`${file} is not a Frobenius wallet file`);
  return wallet;
}

function readPublic(file) {
  const entry = readJSON(file);
  if (!validateAddress(entry.address) || typeof entry.publicKey !== 'string') fail(`${file} does not hold an address and public key`);
  return { address: entry.address, publicKey: entry.publicKey };
}

function parseAllocation(entry) {
  const [address, beans] = entry.split(':');
  if (!validateAddress(address) || !beans) fail(`Invalid allocation ${entry}; expected ADDRESS:BEANS`);
  return { address, amount: parseBeans(beans) };
}

/**
 * A new network with this node as its only validator. The key and the genesis are
 * created in the data directory on the first run and reused on every later one,
 * so the key never has to be typed, copied, or configured anywhere.
 */
function initNetwork(dataDir, rules, handOver) {
  const keyFile = join(dataDir, 'validator.json');
  const genesisFile = join(dataDir, 'genesis.json');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (!existsSync(genesisFile)) {
    if (!existsSync(keyFile)) writeFileSync(keyFile, `${JSON.stringify({ version: 1, ...generateWallet() }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    const validator = readWallet(keyFile);
    const genesis = createGenesis({ ...rules, validators: [{ address: validator.address, publicKey: validator.publicKey }] });
    writeFileSync(genesisFile, `${JSON.stringify(genesis, null, 2)}\n`, { mode: 0o644, flag: 'wx' });
    const params = loadParams(genesis);
    print(JSON.stringify({ time: new Date().toISOString(), event: 'network-created', name: rules.name, chainId: params.chainId, validator: validator.address, allocated: formatBeans(params.allocated) }));
  }
  // A container that starts as root hands its data to the unprivileged user it becomes.
  if (handOver && process.getuid?.() === 0) for (const file of [keyFile, genesisFile]) chownSync(file, 1000, 1000);
  return { genesisFile, seed: readWallet(keyFile).seed };
}

function openBrowser(url) {
  const [program, ...programArgs] = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url];
  try { spawn(program, programArgs, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* the link is printed as well */ }
}

const commands = {
  async app() {
    const o = args({
      data: { type: 'string', default: env.FROBENIUS_APP_DIR ?? join(homedir(), '.frobenius') }, port: { type: 'string', default: '8790' },
      join: { type: 'string' }, 'chain-id': { type: 'string', default: env.FROBENIUS_CHAIN_ID }, 'no-open': { type: 'boolean', default: false },
      'stdin-stop': { type: 'boolean', default: false },
    });
    const dataDir = resolve(o.data);
    const announce = url => {
      print(`\nFrobenius is running. Open your wallet:\n\n  ${url}\n`);
      if (!o['no-open']) openBrowser(url);
    };
    // A second start on the same data directory opens the app that is already running.
    const sessionFile = join(dataDir, 'session.json');
    if (existsSync(sessionFile)) {
      try {
        const session = readJSON(sessionFile);
        await fetch(new URL('/app/state', session.url), { signal: AbortSignal.timeout(2_000) });
        announce(session.url);
        print('It was already running in another window; that window keeps it going.');
        return;
      } catch { /* a stale file from an app that did not stop cleanly */ }
    }
    const app = new FrobeniusApp({ dataDir, port: Number(o.port), join: o.join ?? null, chainId: o['chain-id'] ?? null });
    try { await app.start(); }
    catch (error) {
      await app.stop().catch(() => {});
      if (error.code === 'EADDRINUSE') fail(`Port ${o.port} is in use. Close the other program or pass --port.`);
      throw error;
    }
    announce(app.sessionUrl);
    print('Keep this window open: your wallet and your node run here. Press Ctrl-C to stop.\nAnyone with the link above can use the wallet page while it is unlocked, so do not share it.');
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await app.stop();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    // A program that wraps the app (the Mac launcher) holds standard input open. When it goes
    // away, however it ends, the wallet and node stop with it instead of running on unseen.
    if (o['stdin-stop']) process.stdin.on('end', stop).on('error', stop).resume();
  },

  keygen() {

    const { out } = args({ out: { type: 'string', default: 'wallet.json' } });
    if (existsSync(out)) fail(`${out} already exists; refusing to overwrite a wallet`);
    const wallet = generateWallet();
    writeFileSync(out, `${JSON.stringify({ version: 1, ...wallet }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    print(`Address: ${wallet.address}`);
    print(`Wrote ${out}. It holds your private seed in plain text: back it up and keep it private.`);
  },

  genesis() {
    const o = args({
      name: { type: 'string' }, validator: { type: 'string', multiple: true, default: [] },
      alloc: { type: 'string', multiple: true, default: [] },
      'block-time': { type: 'string', default: '5' }, reward: { type: 'string', default: '2' },
      supply: { type: 'string', default: '100000000' }, out: { type: 'string', default: 'genesis.json' },
    });
    if (!o.name) fail('--name is required (lowercase letters, digits, hyphens)');
    if (!o.validator.length) fail('at least one --validator FILE is required');
    if (existsSync(o.out)) fail(`${o.out} already exists`);
    const allocations = o.alloc.map(parseAllocation);
    const genesis = createGenesis({
      name: o.name, validators: o.validator.map(readPublic), allocations,
      totalSupply: parseBeans(o.supply), blockReward: parseBeans(o.reward), blockInterval: Math.round(Number(o['block-time']) * 1000),
    });
    writeFileSync(o.out, `${JSON.stringify(genesis, null, 2)}\n`, { flag: 'wx' });
    const params = loadParams(genesis);
    const n = params.validators.length;
    print(`Wrote ${o.out}\nChain id: ${params.chainId}\nValidators: ${n} (quorum ${quorum(n)}, tolerates ${n - quorum(n)} faulty)\nAllocated: ${formatBeans(params.allocated)} of ${formatBeans(params.totalSupply)} Beans`);
  },

  async node() {
    const o = args({
      genesis: { type: 'string', default: env.FROBENIUS_GENESIS }, data: { type: 'string', default: env.FROBENIUS_DATA_DIR },
      port: { type: 'string', default: env.PORT ?? '8800' }, host: { type: 'string', default: env.FROBENIUS_HOST ?? '127.0.0.1' },
      peer: { type: 'string', multiple: true, default: (env.FROBENIUS_PEERS ?? '').split(',').map(s => s.trim()).filter(Boolean) },
      'public-url': { type: 'string', default: env.FROBENIUS_PUBLIC_URL }, 'validator-key': { type: 'string' },
      'min-fee': { type: 'string', default: '0.001' }, 'fast-start': { type: 'boolean', default: false },
      'trust-proxy': { type: 'boolean', default: env.FROBENIUS_TRUST_PROXY === '1' },
      init: { type: 'string', default: env.FROBENIUS_INIT_NETWORK },
      'init-alloc': { type: 'string', multiple: true, default: (env.FROBENIUS_INIT_ALLOC ?? '').split(',').map(s => s.trim()).filter(Boolean) },
      'init-block-time': { type: 'string', default: env.FROBENIUS_INIT_BLOCK_TIME ?? '5' }, 'init-reward': { type: 'string', default: env.FROBENIUS_INIT_REWARD ?? '2' },
    });
    let genesisFile = o.genesis;
    let seed = o['validator-key'] ? readWallet(o['validator-key']).seed : env.FROBENIUS_VALIDATOR_SEED ?? null;
    if (o.init) {
      if (!o.data) fail('--init needs --data');
      if (o.genesis && existsSync(o.genesis)) fail('--init creates its own genesis in the data directory; do not also pass a genesis file');
      if (seed) fail('--init creates its own validator key in the data directory; do not also pass one');
      ({ genesisFile, seed } = initNetwork(resolve(o.data), {
        name: o.init, allocations: o['init-alloc'].map(parseAllocation),
        blockReward: parseBeans(o['init-reward']), blockInterval: Math.round(Number(o['init-block-time']) * 1000),
      }, env.FROBENIUS_DROP_PRIVILEGES === '1'));
    }
    if (!genesisFile || !o.data) fail('--genesis and --data are required');
    const node = new FrobeniusNode({
      genesis: readJSON(genesisFile), dataDir: resolve(o.data), port: Number(o.port), host: o.host, peers: o.peer,
      publicUrl: o['public-url'] || null, validatorSeed: seed, minRelayFee: parseBeans(o['min-fee']),
      verifyOnLoad: !o['fast-start'], dropPrivileges: env.FROBENIUS_DROP_PRIVILEGES === '1', trustProxy: o['trust-proxy'],
    });
    await node.start();
    if (seed && !node.bft.isValidator) node.log({ event: 'warning', message: `${node.me.address} is not in the active validator set; running as an observer until it is added.` });
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await node.stop();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  },

  async info() {
    const { node } = args(nodeOption);
    print(await api(node, '/api/info'));
  },

  async validators() {
    const sub = ['new', 'sign', 'submit'].includes(rest[0]) ? rest.shift() : 'show';
    if (sub === 'show') {
      const { node } = args(nodeOption);
      const set = await api(node, '/api/validators');
      print(`Sequence ${set.sequence}, ${set.validators.length} validators, quorum ${set.quorum}. Next proposer: ${set.nextProposer}`);
      for (const address of set.validators) print(`  ${address}`);
    } else if (sub === 'new') {
      const o = args({ ...nodeOption, out: { type: 'string' }, validator: { type: 'string', multiple: true, default: [] } });
      if (!o.out || !o.validator.length) fail('validators new needs --out and at least one --validator FILE');
      if (existsSync(o.out)) fail(`${o.out} already exists`);
      const [info, set] = await Promise.all([api(o.node, '/api/info'), api(o.node, '/api/validators')]);
      const update = { chainId: info.chainId, sequence: set.sequence + 1, validators: o.validator.map(readPublic), approvals: [] };
      writeFileSync(o.out, `${JSON.stringify(update, null, 2)}\n`, { flag: 'wx' });
      print(`Wrote ${o.out} proposing ${update.validators.length} validators (sequence ${update.sequence}).\nCollect ${set.quorum} approvals with "frob validators sign", then "frob validators submit".`);
    } else if (sub === 'sign') {
      const o = args({ wallet: { type: 'string' }, file: { type: 'string' } });
      if (!o.wallet || !o.file) fail('validators sign needs --wallet and --file');
      const wallet = readWallet(o.wallet);
      const update = readJSON(o.file);
      if (update.approvals.some(entry => entry.validator === wallet.address)) fail(`${wallet.address} already approved this update`);
      const { signature } = signPayload(approvalPayload(update.chainId, update.sequence, update.validators), wallet.seed);
      update.approvals.push({ validator: wallet.address, signature });
      writeFileSync(o.file, `${JSON.stringify(update, null, 2)}\n`);
      print(`Added approval from ${wallet.address} (${update.approvals.length} so far).`);
    } else {
      const o = args({ ...nodeOption, file: { type: 'string' } });
      if (!o.file) fail('validators submit needs --file');
      const { chainId, ...update } = readJSON(o.file);
      const info = await api(o.node, '/api/info');
      if (info.chainId !== chainId) fail(`${o.file} was drafted for ${chainId}, but ${o.node} runs ${info.chainId}`);
      const result = await api(o.node, '/api/validators', { method: 'POST', body: update });
      print(`Update accepted by ${result.proposer}; it will be included in that validator's next block.`);
    }
  },

  async balance() {
    const o = args({ ...nodeOption, address: { type: 'string' }, wallet: { type: 'string' } });
    const address = o.address ?? (o.wallet && readWallet(o.wallet).address);
    if (!validateAddress(address)) fail('Pass --address or --wallet');
    const account = await api(o.node, `/api/account?address=${address}`);
    print(`Balance: ${formatBeans(account.balance)} Beans (${formatBeans(account.pendingBalance)} including pending)`);
    for (const item of account.transactions.slice(0, 10)) {
      print(`  #${item.height} ${item.type.padEnd(7)} ${formatBeans(item.amount).padStart(14)}  ${item.memo}`);
    }
  },

  async send() {
    const o = args({
      ...nodeOption, wallet: { type: 'string' }, to: { type: 'string' }, amount: { type: 'string' },
      fee: { type: 'string' }, 'max-fee': { type: 'string' }, memo: { type: 'string', default: '' },
      genesis: { type: 'string' }, 'chain-id': { type: 'string', default: env.FROBENIUS_CHAIN_ID }, yes: { type: 'boolean', default: false },
    });
    if (!o.wallet || !validateAddress(o.to) || !o.amount) fail('send needs --wallet, --to, and --amount');
    const wallet = readWallet(o.wallet);
    const amount = parseBeans(o.amount);
    // The network this wallet means to use, from a genesis file the user holds or an id they typed.
    const expectedChainId = o.genesis ? loadParams(readJSON(o.genesis)).chainId : o['chain-id'] ?? null;
    if (o.yes && expectedChainId === null) fail('--yes signs without asking, so it needs the network pinned with --genesis, --chain-id, or FROBENIUS_CHAIN_ID');
    const url = new URL(o.node);
    if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      process.stderr.write(`frob: warning: ${url.host} is not reached over https; anyone on the path can alter what it reports.\n`);
    }
    const info = await api(o.node, '/api/info');
    const account = await api(o.node, `/api/account?address=${wallet.address}`);
    const plan = prepareTransfer({
      info, account, amount, expectedChainId,
      fee: o.fee ? parseBeans(o.fee) : null, maxFee: o['max-fee'] ? parseBeans(o['max-fee']) : DEFAULT_MAX_FEE,
    });
    print([
      `Network  ${plan.name}${plan.pinned ? ' (matches the network you pinned)' : ' (reported by the node, not pinned)'}`,
      `         ${plan.chainId}`,
      `From     ${wallet.address}`,
      `To       ${o.to}`,
      `Amount   ${formatBeans(amount)} Beans`,
      `Fee      ${formatBeans(plan.fee)} Beans`,
      `Total    ${formatBeans(amount + plan.fee)} Beans`,
    ].join('\n'));
    if (!o.yes) {
      if (!process.stdin.isTTY) fail('Not signing without confirmation. Run this in a terminal, or pin the network and pass --yes.');
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await prompt.question('Sign and send this transfer? [y/N] ');
      prompt.close();
      if (!/^y(es)?$/i.test(answer.trim())) fail('Cancelled. Nothing was signed.');
    }
    const transaction = createTransfer({
      seed: wallet.seed, from: wallet.address, chainId: plan.chainId, to: o.to,
      amount, fee: plan.fee, nonce: plan.nonce, memo: o.memo,
    });
    const result = await api(o.node, '/api/tx', { method: 'POST', body: transaction });
    print(`Sent ${formatBeans(amount)} Beans (fee ${formatBeans(plan.fee)}). Transaction ${result.id} is ${result.status}.`);
  },

  async tx() {
    const o = args({ ...nodeOption, id: { type: 'string' } });
    print(await api(o.node, `/api/tx?id=${o.id}`));
  },
};

if (!commands[command]) { print(HELP); process.exit(command && command !== 'help' ? 1 : 0); }
try {
  await commands[command]();
} catch (error) {
  fail(error.message);
}
