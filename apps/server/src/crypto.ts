/**
 * AES-256-GCM for data at rest (SEC-03) and hashing for bearer secrets (SEC-04).
 * Stored layout: iv (12) || ciphertext || tag (16).
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';

const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface Cipher {
  encrypt(plain: string): Buffer;
  decrypt(blob: Buffer): string;
}

export function createCipher(base64Key: string): Cipher {
  const key = Buffer.from(base64Key, 'base64');
  if (key.length !== 32) throw new Error('data key must be 32 bytes');
  return {
    encrypt(plain) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, body, cipher.getAuthTag()]);
    },
    decrypt(blob) {
      if (blob.length < IV_BYTES + TAG_BYTES) throw new Error('ciphertext too short');
      const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, IV_BYTES), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAuthTag(blob.subarray(blob.length - TAG_BYTES));
      const body = blob.subarray(IV_BYTES, blob.length - TAG_BYTES);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    },
  };
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

/** Pairing alphabet without look-alike characters (FR-PAIR-01). */
export const PAIR_ALPHABET = 'ACDEFGHJKMNPQRTUVWXY34679';

export function pairingCode(): string {
  let code = '';
  for (let i = 0; i < 6; i += 1) code += PAIR_ALPHABET[randomInt(PAIR_ALPHABET.length)];
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

/** Accepts "k7q4mz", "K7Q-4MZ" or "K7Q 4MZ"; returns the canonical form. */
export function normalizePairingCode(input: string): string {
  const compact = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return `${compact.slice(0, 3)}-${compact.slice(3)}`;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}
