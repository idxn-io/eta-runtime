/**
 * SASL SCRAM-SHA-256 implementation using Web Crypto API
 *
 * RFC 5802: Salted Challenge Response Authentication Mechanism (SCRAM)
 * RFC 7677: SCRAM-SHA-256 and SCRAM-SHA-256-PLUS
 *
 * This implementation handles the 4-step SCRAM exchange:
 * 1. client-first-message: Generate client nonce, send username
 * 2. server-first-message: Parse salt, iteration count, server nonce
 * 3. client-final-message: Derive keys, compute proof
 * 4. server-final-message: Verify server signature (mutual auth)
 */

const HASH_ALGORITHM = 'SHA-256';
const HASH_LENGTH = 32; // SHA-256 produces 32 bytes

/**
 * Generate a cryptographically random nonce
 */
function generateNonce(length: number = 24): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return base64Encode(bytes);
}

/**
 * Base64 encode a Uint8Array
 */
function base64Encode(data: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < data.length; i++) {
    binary += String.fromCharCode(data[i]);
  }
  return btoa(binary);
}

/**
 * Base64 decode to Uint8Array
 */
function base64Decode(str: string): Uint8Array {
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Encode string to UTF-8 bytes
 */
function stringToBytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

/**
 * Decode UTF-8 bytes to string
 */
function bytesToString(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/**
 * XOR two byte arrays of equal length
 */
function xorBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const result = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) {
    result[i] = a[i] ^ b[i];
  }
  return result;
}

/**
 * HMAC-SHA-256
 */
async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key as unknown as ArrayBuffer,
    { name: 'HMAC', hash: HASH_ALGORITHM },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, data as unknown as ArrayBuffer);
  return new Uint8Array(signature);
}

/**
 * SHA-256 hash
 */
async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const hash = await crypto.subtle.digest(HASH_ALGORITHM, data as unknown as ArrayBuffer);
  return new Uint8Array(hash);
}

/**
 * PBKDF2 key derivation with SHA-256
 */
async function pbkdf2(
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  keyLength: number = HASH_LENGTH,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', password as unknown as ArrayBuffer, 'PBKDF2', false, ['deriveBits']);

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: salt as unknown as ArrayBuffer,
      iterations,
      hash: HASH_ALGORITHM,
    },
    key,
    keyLength * 8,
  );

  return new Uint8Array(derivedBits);
}

/**
 * Prepare username for SCRAM (SASLprep normalization simplified)
 * Full SASLprep (RFC 4013) is complex; this is a minimal implementation
 */
function prepareUsername(username: string): string {
  // Replace = with =3D and , with =2C
  return username.replace(/=/g, '=3D').replace(/,/g, '=2C');
}

/**
 * SCRAM client state
 */
export interface SCRAMState {
  username: string;
  password: string;
  clientNonce: string;
  serverNonce?: string;
  salt?: Uint8Array;
  iterations?: number;
  authMessage?: string;
  saltedPassword?: Uint8Array;
}

/**
 * Create the client-first-message
 * Format: n,,n=<username>,r=<nonce>
 *
 * The "n,," prefix is the GS2 header indicating no channel binding
 */
export function createClientFirstMessage(username: string, password: string): {
  message: string;
  state: SCRAMState;
} {
  const clientNonce = generateNonce();
  const preparedUsername = prepareUsername(username);

  // Client-first-message-bare (without GS2 header)
  const clientFirstMessageBare = `n=${preparedUsername},r=${clientNonce}`;

  // Full message with GS2 header (n,, means no channel binding)
  const message = `n,,${clientFirstMessageBare}`;

  return {
    message,
    state: {
      username: preparedUsername,
      password,
      clientNonce,
    },
  };
}

/**
 * Parse the server-first-message and create client-final-message
 * Server message format: r=<nonce>,s=<salt>,i=<iterations>
 *
 * Returns the client-final-message for the next step
 */
export async function processServerFirstMessage(
  serverMessage: string,
  state: SCRAMState
): Promise<{ message: string; state: SCRAMState }> {
  // Parse server-first-message
  const params = parseScramMessage(serverMessage);

  const serverNonce = params['r'];
  const saltBase64 = params['s'];
  const iterationsStr = params['i'];

  if (!serverNonce || !saltBase64 || !iterationsStr) {
    throw new Error('Invalid server-first-message: missing required parameters');
  }

  // Verify nonce starts with our client nonce
  if (!serverNonce.startsWith(state.clientNonce)) {
    throw new Error('Invalid server nonce: does not start with client nonce');
  }

  const salt = base64Decode(saltBase64);
  const iterations = parseInt(iterationsStr, 10);

  if (iterations < 1) {
    throw new Error('Invalid iteration count');
  }

  // Derive the salted password: SaltedPassword = Hi(password, salt, i)
  const saltedPassword = await pbkdf2(stringToBytes(state.password), salt, iterations);

  // Derive keys
  const clientKey = await hmacSha256(saltedPassword, stringToBytes('Client Key'));
  const storedKey = await sha256(clientKey);
  const serverKey = await hmacSha256(saltedPassword, stringToBytes('Server Key'));

  // Build auth message
  // AuthMessage = client-first-message-bare + "," + server-first-message + "," + client-final-message-without-proof
  const clientFirstMessageBare = `n=${state.username},r=${state.clientNonce}`;
  const clientFinalMessageWithoutProof = `c=biws,r=${serverNonce}`;
  // Note: "biws" is base64("n,,") - the GS2 header for no channel binding

  const authMessage = `${clientFirstMessageBare},${serverMessage},${clientFinalMessageWithoutProof}`;

  // Compute client proof
  const clientSignature = await hmacSha256(storedKey, stringToBytes(authMessage));
  const clientProof = xorBytes(clientKey, clientSignature);

  // Compute expected server signature (for verification later)
  const serverSignature = await hmacSha256(serverKey, stringToBytes(authMessage));

  // Build client-final-message
  const message = `${clientFinalMessageWithoutProof},p=${base64Encode(clientProof)}`;

  return {
    message,
    state: {
      ...state,
      serverNonce,
      salt,
      iterations,
      authMessage,
      saltedPassword,
    },
  };
}

/**
 * Verify the server-final-message
 * Server message format: v=<verifier>
 *
 * Returns true if the server signature is valid (mutual authentication)
 */
export async function verifyServerFinalMessage(
  serverMessage: string,
  state: SCRAMState
): Promise<boolean> {
  const params = parseScramMessage(serverMessage);
  const serverVerifier = params['v'];

  if (!serverVerifier) {
    // Check for error
    const error = params['e'];
    if (error) {
      throw new Error(`SCRAM authentication failed: ${error}`);
    }
    throw new Error('Invalid server-final-message: missing verifier');
  }

  if (!state.saltedPassword || !state.authMessage) {
    throw new Error('Invalid SCRAM state: missing derived values');
  }

  // Recompute expected server signature
  const serverKey = await hmacSha256(state.saltedPassword, stringToBytes('Server Key'));
  const expectedSignature = await hmacSha256(serverKey, stringToBytes(state.authMessage));
  const expectedVerifier = base64Encode(expectedSignature);

  return serverVerifier === expectedVerifier;
}

/**
 * Parse a SCRAM message into key-value pairs
 * Format: key1=value1,key2=value2,...
 */
function parseScramMessage(message: string): Record<string, string> {
  const result: Record<string, string> = {};

  for (const part of message.split(',')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx !== -1) {
      const key = part.slice(0, eqIdx);
      const value = part.slice(eqIdx + 1);
      result[key] = value;
    }
  }

  return result;
}

/**
 * High-level SCRAM client
 * Manages the full SCRAM exchange state
 */
export class SCRAMClient {
  private state: SCRAMState | null = null;
  private step: 0 | 1 | 2 | 3 = 0;

  /**
   * Start the SCRAM exchange
   * Returns the client-first-message (to be base64 encoded for SASL)
   */
  start(username: string, password: string): string {
    const { message, state } = createClientFirstMessage(username, password);
    this.state = state;
    this.step = 1;
    return message;
  }

  /**
   * Process the server-first-message
   * Returns the client-final-message (to be base64 encoded for SASL)
   */
  async processServerFirst(serverMessage: string): Promise<string> {
    if (this.step !== 1 || !this.state) {
      throw new Error('Invalid SCRAM state: expected step 1');
    }

    const { message, state } = await processServerFirstMessage(serverMessage, this.state);
    this.state = state;
    this.step = 2;
    return message;
  }

  /**
   * Verify the server-final-message
   * Returns true if authentication succeeded
   */
  async verifyServerFinal(serverMessage: string): Promise<boolean> {
    if (this.step !== 2 || !this.state) {
      throw new Error('Invalid SCRAM state: expected step 2');
    }

    const valid = await verifyServerFinalMessage(serverMessage, this.state);
    this.step = 3;
    return valid;
  }

  /**
   * Reset the client state
   */
  reset(): void {
    this.state = null;
    this.step = 0;
  }
}
