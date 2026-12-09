import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import { env } from '../../config/env';
import { canonicalJson } from './contracts.rules';

/** Short id of a public key: the first 8 bytes of the SHA-256 of its SPKI DER, hex. */
const keyIdOf = (publicKey: KeyObject) =>
  createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);

interface Keys {
  current: { id: string; privateKey: KeyObject } | null;
  public: Map<string, KeyObject>;
}

let keys: Keys | null = null;

function loadKeys(): Keys {
  const pub = new Map<string, KeyObject>();
  for (const raw of (env.CONTRACT_SEAL_RETIRED_KEYS ?? '').split(',').map((k) => k.trim()).filter(Boolean)) {
    const key = createPublicKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'spki' });
    pub.set(keyIdOf(key), key);
  }
  let privateKey: KeyObject | null = null;
  if (env.CONTRACT_SEAL_KEY) {
    privateKey = createPrivateKey({ key: Buffer.from(env.CONTRACT_SEAL_KEY, 'base64'), format: 'der', type: 'pkcs8' });
  } else if (env.NODE_ENV !== 'production') {
    // Throwaway key: seals of this run stop verifying after a restart. Set CONTRACT_SEAL_KEY to keep them.
    privateKey = generateKeyPairSync('ed25519').privateKey;
    console.warn('[contracts] CONTRACT_SEAL_KEY is not set: sealing with a throwaway key for this run.');
  } else {
    console.warn('[contracts] CONTRACT_SEAL_KEY is not set: signed contracts will not be sealed.');
  }
  if (!privateKey) return { current: null, public: pub };
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('CONTRACT_SEAL_KEY must be an Ed25519 key');
  const publicKey = createPublicKey(privateKey);
  const id = keyIdOf(publicKey);
  pub.set(id, publicKey);
  return { current: { id, privateKey }, public: pub };
}

const getKeys = () => (keys ??= loadKeys());

/** Signs the canonical JSON of `record`; null when no sealing key is configured. */
export function sealRecord(record: unknown): { keyId: string; signature: string } | null {
  const { current } = getKeys();
  if (!current) return null;
  const signature = sign(null, Buffer.from(canonicalJson(record)), current.privateKey).toString('base64url');
  return { keyId: current.id, signature };
}

/** Whether `signature` is a seal of `record` by a key the platform knows (current or retired). */
export function verifySeal(record: unknown, keyId: string, signature: string): boolean {
  const key = getKeys().public.get(keyId);
  if (!key) return false;
  try {
    return verify(null, Buffer.from(canonicalJson(record)), key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

/** The platform's seal public keys, to verify outside the platform. */
export function sealPublicKeys() {
  const { current, public: pub } = getKeys();
  return [...pub].map(([id, key]) => ({
    id,
    algorithm: 'Ed25519',
    publicKey: key.export({ type: 'spki', format: 'der' }).toString('base64'),
    current: id === current?.id,
  }));
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** "BLK-XXXX-XXXX-XXXX": no 0/O or 1/I, so it reads back from paper. */
export function newSealCode() {
  const bytes = randomBytes(12);
  const chars = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
  return `BLK-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

/** Only the last 4 letters or digits stay: the record is public. */
export const maskDocument = (formatted: string) => {
  const total = formatted.replace(/[^0-9A-Za-z]/g, '').length;
  let seen = 0;
  return formatted.replace(/[0-9A-Za-z]/g, (c) => (++seen > total - 4 ? c : '•'));
};
