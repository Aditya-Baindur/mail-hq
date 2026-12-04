import { AppError, type Env } from '../model';

async function rawKey(env: Env) {
  if (!env.CONFIG_ENCRYPTION_KEY) throw new AppError(503, 'Vault encryption is not configured.');
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(env.CONFIG_ENCRYPTION_KEY), (char) => char.charCodeAt(0));
  } catch {
    throw new AppError(503, 'Vault encryption is not configured.');
  }
  if (bytes.byteLength !== 32) throw new AppError(503, 'Vault encryption is not configured.');
  return bytes;
}

async function aesKey(env: Env) {
  return crypto.subtle.importKey(
    'raw',
    (await rawKey(env)) as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  );
}

export function vaultAad(accountId: string) {
  return `vault:${accountId}`;
}

function encode(bytes: Uint8Array) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Encrypt a credential password. The account id is bound as AES-GCM associated data. */
export async function sealVaultSecret(env: Env, accountId: string, password: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(vaultAad(accountId)) },
    await aesKey(env),
    new TextEncoder().encode(password),
  );
  const out = new Uint8Array(iv.byteLength + data.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(data), iv.byteLength);
  return encode(out);
}

/** Decrypt a credential password. Callers must not put the result on an MCP response. */
export async function openVaultSecret(env: Env, accountId: string, sealed: string) {
  try {
    const bytes = Uint8Array.from(atob(sealed), (char) => char.charCodeAt(0));
    if (bytes.byteLength < 13) throw new Error('short');
    const clear = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: bytes.slice(0, 12),
        additionalData: new TextEncoder().encode(vaultAad(accountId)),
      },
      await aesKey(env),
      bytes.slice(12),
    );
    return new TextDecoder().decode(clear);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(409, 'Stored credential could not be opened.');
  }
}

/** HMAC so an idempotency row does not let a database reader guess a supplied password. */
export async function macSecret(env: Env, purpose: string, value: string) {
  const key = await crypto.subtle.importKey(
    'raw',
    (await rawKey(env)) as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${purpose}:${value}`),
  );
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
