import { formatBeans, generateWallet, signPayload } from './crypto.mjs';
import { PROTOCOL_VERSION } from './consensus.mjs';

export { generateWallet };

/** The most a wallet pays without being told to: ten times the reference node's minimum relay fee. */
export const DEFAULT_MAX_FEE = 10_000n;

const CHAIN_ID = /^frobenius-([a-z0-9][a-z0-9-]{0,31})-[0-9a-f]{96}$/;
const INTEGER = /^(0|[1-9][0-9]{0,17})$/;

/** Build and sign a v2 transfer. Amounts and fees are atomic units (BigInt or canonical string). */
export function createTransfer({ seed, from, chainId, to, amount, fee, nonce, memo = '' }) {
  const payload = {
    version: PROTOCOL_VERSION, chainId, from, to,
    amount: amount.toString(), fee: fee.toString(), nonce, memo,
  };
  const { publicKey, signature } = signPayload(payload, seed);
  return { payload, publicKey, signature };
}

/**
 * Decide what a wallet is willing to sign from what a node reported. The node is
 * not trusted: it chooses neither the network nor an unlimited fee. `info` and
 * `account` are the node's /api/info and /api/account answers; `expectedChainId`
 * is the network the user pinned, if any; `fee` is the user's explicit fee, if any.
 * Throws an Error with a message for the user; otherwise returns what to sign.
 */
export function prepareTransfer({ info, account, amount, fee = null, maxFee = DEFAULT_MAX_FEE, expectedChainId = null }) {
  const chainId = info?.chainId;
  const match = typeof chainId === 'string' ? CHAIN_ID.exec(chainId) : null;
  if (!match) throw new Error('The node did not report a valid Frobenius chain id.');
  if (expectedChainId !== null && chainId !== expectedChainId) {
    throw new Error(`The node is on a different network.\n  expected ${expectedChainId}\n  reported ${chainId}\nNothing was signed.`);
  }
  if (!Number.isSafeInteger(account?.nonce) || account.nonce < 0) throw new Error('The node did not report a valid account nonce.');
  let chosen = fee;
  if (chosen === null) {
    if (typeof info.minRelayFee !== 'string' || !INTEGER.test(info.minRelayFee)) throw new Error('The node did not report a valid minimum fee; pass --fee.');
    chosen = BigInt(info.minRelayFee);
    if (chosen > maxFee) {
      throw new Error(`The node asks for a fee of ${formatBeans(chosen)} Beans, above this wallet's limit of ${formatBeans(maxFee)}. Nothing was signed. Pass --fee or --max-fee only if you accept it.`);
    }
  }
  if (typeof account.balance === 'string' && INTEGER.test(account.balance) && BigInt(account.balance) < amount + chosen) {
    throw new Error('The node reports a balance too small for this amount plus the fee.');
  }
  return { chainId, name: match[1], pinned: expectedChainId !== null, nonce: account.nonce, fee: chosen };
}
