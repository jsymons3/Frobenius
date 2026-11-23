import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ROUNDS_AHEAD_PER_VALIDATOR, Tendermint } from '../src/bft.mjs';
import { Chain } from '../src/chain.mjs';
import { FrobeniusNode } from '../src/node.mjs';
import { MemoryStore } from '../src/store.mjs';
import { headerHash, proposalPayload, transactionRoot, updateHash, votePayload } from '../src/consensus.mjs';
import { canonicalJSON, sha3Hex } from '../src/crypto.mjs';
import { testGenesis, validatorWallets } from './helpers.mjs';

// One validator must not be able to make a node store, validate, or relay without
// limit. Signatures are fake hashes so thousands of messages take milliseconds.
const chainId = 'frobenius-bft-bounds';
const validators = Array.from({ length: 4 }, (_, index) => ({ address: `v${index}`, publicKey: `v${index}` }));
const sign = (payload, key) => sha3Hex(`${canonicalJSON(payload)}|${key}`);
const fakeVerify = (payload, key, signature) => signature === sign(payload, key);
const signed = (payload, validator) => ({ ...payload, validator, signature: sign(payload, validator) });
const vote = (type, validator, round, hash = null, height = 1) => signed(votePayload(type, chainId, height, round, hash), validator);
const block = (timestamp = 1, height = 1) => ({
  header: { chainId, height, previousHash: sha3Hex('genesis'), timestamp, proposer: 'v1', txRoot: transactionRoot([]), updateHash: updateHash(null) },
  transactions: [], validatorUpdate: null,
});
const proposerOf = (height, round) => `v${(height + round) % 4}`;
const proposal = (value, round = 0) => signed(proposalPayload(chainId, value.header.height, round, headerHash(value.header), -1), proposerOf(value.header.height, round));

function engine() {
  const decisions = []; let validations = 0;
  const tm = new Tendermint({
    chainId, verify: fakeVerify,
    effects: {
      broadcast: () => {}, schedule: () => () => {}, persist: () => {}, propose: () => null,
      decide: (value, certificate) => decisions.push({ block: value, certificate }),
      validate: () => { validations += 1; return true; },
    },
  });
  tm.setValidators(validators);
  tm.start(1);
  const receive = (message, value = null) => {
    assert.equal(tm.verify(message), null);
    return tm.receive(message, value);
  };
  return { tm, decisions, receive, validations: () => validations };
}

describe('bounds on what one validator can make a node hold', () => {
  it('keeps only a validator\'s newest rounds ahead, and still follows the others there', () => {
    const node = engine();
    for (let round = 1; round <= 500; round += 1) assert.equal(node.receive(vote('prevote', 'v1', round)), 'accepted');
    assert.equal(node.tm.round, 0, 'one validator alone cannot move the round');
    const held = Array.from({ length: 500 }, (_, i) => i + 1).filter(round => node.tm.has(vote('prevote', 'v1', round)));
    assert.deepEqual(held, [499, 500]);
    assert.equal(held.length, ROUNDS_AHEAD_PER_VALIDATOR);
    assert.equal(node.receive(vote('prevote', 'v1', 3)), 'dropped', 'older than everything kept for that validator');
    assert.equal(node.receive(vote('prevote', 'v1', 500)), 'duplicate');
    assert.equal(node.receive(vote('precommit', 'v1', 500)), 'accepted', 'other messages of a kept round are welcome');
    // A node that fell far behind still learns where the others are: f + 1 at a round moves it.
    assert.equal(node.receive(vote('prevote', 'v2', 500)), 'accepted');
    assert.equal(node.tm.round, 500);
  });

  it('releases the blocks of proposals it no longer keeps', () => {
    const node = engine();
    const blocks = [];
    for (let i = 1; i <= 50; i += 1) {
      const value = block(i);
      blocks.push(value);
      assert.equal(node.receive(proposal(value, 4 * i), value), 'accepted'); // v1 proposes rounds 0, 4, 8, ...
    }
    const kept = blocks.filter(value => node.tm.hasBlock(headerHash(value.header)));
    assert.deepEqual(kept, blocks.slice(-ROUNDS_AHEAD_PER_VALIDATOR));
  });

  it('reports the first equivocation and drops the rest without validating their blocks', () => {
    const node = engine();
    const a = block(1); const b = block(2); const c = block(3);
    assert.equal(node.receive(proposal(a), a), 'accepted');
    assert.equal(node.receive(proposal(b), b), 'equivocation');
    assert.equal(node.tm.hasBlock(headerHash(b.header)), true, 'the one conflicting block is kept in case a quorum commits it');
    const validated = node.validations();
    for (let i = 10; i < 200; i += 1) { const extra = block(i); assert.equal(node.receive(proposal(extra), extra), 'dropped'); }
    assert.equal(node.receive(proposal(c), c), 'dropped');
    assert.equal(node.validations(), validated);
    assert.equal(node.tm.hasBlock(headerHash(c.header)), false);

    assert.equal(node.receive(vote('prevote', 'v2', 0, 'aa'.repeat(48))), 'accepted');
    assert.equal(node.receive(vote('prevote', 'v2', 0, 'bb'.repeat(48))), 'equivocation');
    assert.equal(node.receive(vote('prevote', 'v2', 0, 'cc'.repeat(48))), 'dropped');
    assert.equal(node.receive(vote('prevote', 'v2', 0, 'aa'.repeat(48))), 'duplicate');
  });

  it('still decides when a quorum commits a block it had dropped', () => {
    const node = engine();
    const a = block(1); const b = block(2); const c = block(3);
    assert.equal(node.receive(proposal(a), a), 'accepted');
    assert.equal(node.receive(proposal(b), b), 'equivocation');
    assert.equal(node.receive(proposal(c), c), 'dropped');
    const hash = headerHash(c.header);
    for (const validator of ['v0', 'v2', 'v3']) node.receive(vote('precommit', validator, 0, hash));
    assert.equal(node.decisions.length, 0);
    assert.deepEqual(node.tm.pending, { round: 0, hash });
    node.receive(proposal(c), c);
    assert.equal(node.decisions.length, 1);
    assert.equal(node.decisions[0].certificate.hash, hash);
  });

  it('buffers only a validator\'s newest rounds for the next height', () => {
    const node = engine();
    for (let round = 0; round <= 100; round += 1) assert.equal(node.receive(vote('prevote', 'v1', round, null, 2)), 'buffered');
    assert.equal(node.tm.has(vote('prevote', 'v1', 100, null, 2)), true);
    assert.equal(node.tm.has(vote('prevote', 'v1', 99, null, 2)), true);
    assert.equal(node.tm.has(vote('prevote', 'v1', 98, null, 2)), false);
    assert.equal(node.receive(vote('prevote', 'v1', 5, null, 2)), 'dropped');
    assert.equal(node.receive(vote('prevote', 'v1', 100, 'aa'.repeat(48), 2)), 'dropped', 'a second, different vote for a buffered slot');
    assert.equal(node.receive(vote('prevote', 'v1', 100, null, 2)), 'buffered');
    for (let i = 0; i < 20; i += 1) { const value = block(i + 1, 2); node.receive(proposal(value, 4 * i + 3), value); } // v1 proposes height 2 at rounds 3, 7, ...
    node.tm.start(2);
    assert.equal(node.tm.has(vote('prevote', 'v1', 100, null, 2)), true, 'buffered messages are replayed when the height starts');
  });
});

describe('bounds on what one validator can push through the bus', () => {
  function busNode() {
    // The production bus over an in-memory chain; no server, peers, or real signatures.
    const store = new MemoryStore();
    const node = new FrobeniusNode({ genesis: testGenesis(), store, peers: [], log: () => {} });
    node.chain = new Chain(node.params, store);
    node.chain.load();
    node.bft = new Tendermint({
      chainId: node.params.chainId, verify: fakeVerify, timeouts: { precommit: 1_000 },
      effects: { broadcast: () => {}, schedule: () => () => {}, persist: () => {}, propose: () => null, validate: () => true, decide: () => {} },
    });
    node.bft.setValidators(node.chain.validators.map(entry => ({ address: entry.address, publicKey: entry.address })));
    node.bft.start(1);
    let clock = 1_000_000;
    node.bus.now = () => clock;
    const send = (validator, round, type = 'prevote') => node.bus.receive({ message: signed(votePayload(type, node.params.chainId, 1, round, null), validator) });
    return { node, send, advance: ms => { clock += ms; } };
  }
  const [, second, third] = validatorWallets(4).map(entry => entry.address);

  it('limits how fast a validator introduces new messages, without charging for ones already held', () => {
    const { node, send, advance } = busNode();
    for (let round = 1; round <= 200; round += 1) assert.equal(send(second, round).status, 'accepted');
    assert.deepEqual(send(second, 201), { status: 'dropped', reason: 'validator is sending too fast' });
    assert.equal(send(third, 1).status, 'accepted', 'other validators are unaffected');
    advance(1_000); // one precommit timeout buys six more messages
    for (let round = 300; round < 306; round += 1) assert.equal(send(second, round).status, 'accepted');
    assert.equal(send(second, 306).status, 'dropped');
    // Replaying what the engine holds costs nothing and is not relayed again.
    advance(1_000);
    const before = node.bus.seq;
    for (let i = 0; i < 50; i += 1) assert.equal(send(second, 305).status, 'duplicate');
    assert.equal(node.bus.seq, before);
    for (let round = 400; round < 406; round += 1) assert.equal(send(second, round).status, 'accepted');
  });

  it('keeps a bounded number of each validator\'s messages for peers to pull', () => {
    const { node, send } = busNode();
    for (let round = 1; round <= 150; round += 1) send(second, round);
    const stored = node.bus.since(0).filter(entry => entry.message.validator === second);
    assert.equal(stored.length, 64);
    assert.equal(stored.at(-1).message.round, 150, 'the newest are the ones kept');
  });

  it('counts only objectively invalid messages as strikes', () => {
    const { node } = busNode();
    const good = signed(votePayload('prevote', node.params.chainId, 1, 0, null), second);
    assert.deepEqual(node.bus.receive({ message: { ...good, signature: 'forged' } }), { status: 'rejected', reason: 'bad signature' });
    assert.deepEqual(node.bus.receive({ message: { ...good, validator: 'beans1stranger' } }), { status: 'rejected', reason: 'not a validator' });
    assert.equal(node.bus.receive({ message: good }).status, 'accepted');
  });
});
