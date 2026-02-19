/**
 * src/channels/mesh/crypto.ts
 *
 * Ed25519 cryptographic primitives for Eta Mesh authentication.
 *
 * Design:
 * - Ed25519 via Node's built-in crypto module (no external deps)
 * - Keys stored as PEM files (standard, inspectable, works with openssl)
 * - Challenge-response auth: hub sends random nonce, spoke signs it
 * - Hub verifies signature against spoke's registered public key
 *
 * Threat model:
 * - Spoke keys are assumed compromisable (ephemeral cloud containers)
 * - Hub key is the root of trust (lives on always-on local machine)
 * - Compromised spoke key only grants that spoke's capability scope
 * - Key revocation = remove from trusted peers list
 */

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

// ─── Key Types ─────────────────────────────────────────────────────────────────

export interface MeshKeyPair {
  /** PEM-encoded Ed25519 private key */
  privateKeyPem: string;
  /** PEM-encoded Ed25519 public key */
  publicKeyPem: string;
  /** Base64-encoded raw public key bytes (compact form for configs/wire) */
  publicKeyBase64: string;
}

// ─── Key Generation ────────────────────────────────────────────────────────────

/**
 * Generate a new Ed25519 keypair.
 */
export function generateKeyPair(): MeshKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const pubKeyObj = createPublicKey(publicKey);
  const rawPubKey = pubKeyObj.export({ type: 'spki', format: 'der' });
  // Ed25519 SPKI DER is 44 bytes: 12 byte header + 32 byte key
  const publicKeyBase64 = rawPubKey.subarray(12).toString('base64');

  return {
    privateKeyPem: privateKey as string,
    publicKeyPem: publicKey as string,
    publicKeyBase64,
  };
}

/**
 * Load or generate a keypair from a file path.
 * If the key file doesn't exist, generates a new keypair and saves it.
 * Returns the keypair and whether it was freshly generated.
 */
export function loadOrGenerateKeyPair(keyPath: string): { keyPair: MeshKeyPair; generated: boolean } {
  const privPath = keyPath;
  const pubPath = keyPath + '.pub';

  if (existsSync(privPath) && existsSync(pubPath)) {
    const privateKeyPem = readFileSync(privPath, 'utf-8');
    const publicKeyPem = readFileSync(pubPath, 'utf-8');

    const pubKeyObj = createPublicKey(publicKeyPem);
    const rawPubKey = pubKeyObj.export({ type: 'spki', format: 'der' });
    const publicKeyBase64 = rawPubKey.subarray(12).toString('base64');

    return {
      keyPair: { privateKeyPem, publicKeyPem, publicKeyBase64 },
      generated: false,
    };
  }

  // Generate new keypair
  const keyPair = generateKeyPair();

  // Ensure directory exists
  const dir = dirname(privPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  writeFileSync(privPath, keyPair.privateKeyPem, { mode: 0o600 });
  writeFileSync(pubPath, keyPair.publicKeyPem, { mode: 0o644 });

  return { keyPair, generated: true };
}

// ─── Challenge-Response ────────────────────────────────────────────────────────

/**
 * Generate a random challenge nonce (32 bytes, hex-encoded).
 */
export function generateChallenge(): string {
  return randomBytes(32).toString('hex');
}

/**
 * Sign a challenge with a private key.
 * Returns the signature as a base64 string.
 */
export function signChallenge(challenge: string, privateKeyPem: string): string {
  const privKey = createPrivateKey(privateKeyPem);
  const signature = sign(null, Buffer.from(challenge, 'utf-8'), privKey);
  return signature.toString('base64');
}

/**
 * Verify a signed challenge against a public key.
 * The public key can be PEM or base64-encoded raw key.
 */
export function verifyChallenge(
  challenge: string,
  signatureBase64: string,
  publicKey: string,
): boolean {
  try {
    let pubKeyObj;
    if (publicKey.startsWith('-----BEGIN')) {
      pubKeyObj = createPublicKey(publicKey);
    } else {
      // Assume base64-encoded raw Ed25519 key — wrap in SPKI DER
      const rawKey = Buffer.from(publicKey, 'base64');
      if (rawKey.length !== 32) return false;
      // Ed25519 SPKI header (12 bytes) + 32-byte key
      const spkiHeader = Buffer.from('302a300506032b6570032100', 'hex');
      const spkiDer = Buffer.concat([spkiHeader, rawKey]);
      pubKeyObj = createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
    }

    const signature = Buffer.from(signatureBase64, 'base64');
    return verify(null, Buffer.from(challenge, 'utf-8'), pubKeyObj, signature);
  } catch {
    return false;
  }
}
