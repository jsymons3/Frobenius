import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { generateWallet, validateAddress } from './crypto.mjs';

// scrypt at N=2^17, r=8, p=1 needs about 128 MiB and a fraction of a second per guess.
const KDF = Object.freeze({ name: 'scrypt', N: 131_072, r: 8, p: 1 });
const HEX = /^[0-9a-f]+$/;

export const MIN_PASSWORD_LENGTH = 10;

export class VaultError extends Error {}

// Asynchronous, so a node running in the same process keeps its timers while a key is derived.
function deriveKey(password, salt, { N, r, p }) {
  return new Promise((resolve, reject) => {
    scrypt(Buffer.from(password.normalize('NFKC'), 'utf8'), salt, 32, { N, r, p, maxmem: 256 * N * r }, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

function checkPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new VaultError(`Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  if (password.length > 1024) throw new VaultError('That password is too long.');
}

/**
 * Encrypt a wallet seed under a password. The result is plain JSON that is safe
 * to store on disk: it shows the address and public key, never the seed.
 * `kdf` exists so tests can use cheap parameters.
 */
export async function sealWallet(seedHex, password, { kdf = KDF } = {}) {
  checkPassword(password);
  if (typeof seedHex !== 'string' || !/^[0-9a-f]{64}$/.test(seedHex)) throw new VaultError('A wallet seed is 64 lowercase hexadecimal characters.');
  const wallet = generateWallet(new Uint8Array(Buffer.from(seedHex, 'hex')));
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = await deriveKey(password, salt, kdf);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    // Bind the ciphertext to the address it claims to be for.
    cipher.setAAD(Buffer.from(wallet.address, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(seedHex, 'hex')), cipher.final()]);
    return {
      version: 1, type: 'frobenius-wallet-vault', address: wallet.address, publicKey: wallet.publicKey,
      kdf: { name: 'scrypt', N: kdf.N, r: kdf.r, p: kdf.p, salt: salt.toString('hex') },
      cipher: 'aes-256-gcm', iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex'), ciphertext: ciphertext.toString('hex'),
    };
  } finally {
    key.fill(0);
  }
}

/** Structural check of a vault read from disk; throws VaultError when it is not one. */
export function checkVault(vault) {
  const hex = (value, bytes) => typeof value === 'string' && value.length === bytes * 2 && HEX.test(value);
  const kdf = vault?.kdf;
  const ok = vault !== null && typeof vault === 'object' && vault.version === 1 && vault.type === 'frobenius-wallet-vault'
    && validateAddress(vault.address) && typeof vault.publicKey === 'string'
    && kdf?.name === 'scrypt' && Number.isSafeInteger(kdf.N) && kdf.N >= 2 && kdf.N <= 2 ** 20 && (kdf.N & (kdf.N - 1)) === 0
    && Number.isSafeInteger(kdf.r) && kdf.r >= 1 && kdf.r <= 32 && Number.isSafeInteger(kdf.p) && kdf.p >= 1 && kdf.p <= 16
    && hex(kdf.salt, 32) && vault.cipher === 'aes-256-gcm' && hex(vault.iv, 12) && hex(vault.tag, 16) && hex(vault.ciphertext, 32);
  if (!ok) throw new VaultError('This is not a Frobenius wallet vault.');
  return vault;
}

/** Decrypt a vault. Returns `{ seed, publicKey, address }`; throws VaultError on a wrong password. */
export async function openWallet(vault, password) {
  checkVault(vault);
  if (typeof password !== 'string' || password.length > 1024) throw new VaultError('Wrong password.');
  const key = await deriveKey(password, Buffer.from(vault.kdf.salt, 'hex'), vault.kdf);
  let seed;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(vault.iv, 'hex'));
    decipher.setAAD(Buffer.from(vault.address, 'utf8'));
    decipher.setAuthTag(Buffer.from(vault.tag, 'hex'));
    seed = Buffer.concat([decipher.update(Buffer.from(vault.ciphertext, 'hex')), decipher.final()]);
  } catch {
    throw new VaultError('Wrong password.');
  } finally {
    key.fill(0);
  }
  const wallet = generateWallet(new Uint8Array(seed));
  seed.fill(0);
  if (wallet.address !== vault.address) throw new VaultError('This vault does not match its address.');
  return wallet;
}
