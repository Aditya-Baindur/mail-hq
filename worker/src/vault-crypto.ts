import {
  credentialsSchema,
  seal,
  unseal,
  VaultError,
  type Credentials,
} from '../../vault-shared/protocol';
import type { Env } from './model';
export function generatePassword(length = 32) {
  if (!Number.isInteger(length) || length < 20 || length > 64)
    throw new VaultError('INVALID_PASSWORD_LENGTH');
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%_-';
  // Rejection sampling avoids modulo bias; require all four character classes.
  for (;;) {
    let result = '';
    while (result.length < length) {
      for (const b of crypto.getRandomValues(new Uint8Array(128))) {
        if (b < 256 - (256 % alphabet.length)) result += alphabet[b % alphabet.length];
        if (result.length === length) break;
      }
    }
    if (
      /[A-Z]/.test(result) &&
      /[a-z]/.test(result) &&
      /[0-9]/.test(result) &&
      /[!@#$%_-]/.test(result)
    )
      return result;
  }
}
const context = (owner: string, id: string, service: string, version: number) =>
  JSON.stringify(['mail-hq-vault-v1', owner, id, service, version]);
export async function encryptCredential(
  env: Env,
  owner: string,
  id: string,
  service: string,
  version: number,
  value: Credentials,
) {
  if (!env.VAULT_ENCRYPTION_KEY || !env.VAULT_KEY_ID) throw new VaultError('KEY_UNAVAILABLE', 503);
  return JSON.stringify({
    keyId: env.VAULT_KEY_ID,
    ...(await seal(
      env.VAULT_ENCRYPTION_KEY,
      credentialsSchema.parse(value),
      context(owner, id, service, version),
    )),
  });
}
export async function decryptCredential(
  env: Env,
  owner: string,
  id: string,
  service: string,
  version: number,
  ciphertext: string,
): Promise<Credentials> {
  try {
    const { keyId, ...envelope } = JSON.parse(ciphertext);
    const secret =
      keyId === env.VAULT_KEY_ID
        ? env.VAULT_ENCRYPTION_KEY
        : (JSON.parse(env.VAULT_PREVIOUS_KEYS || '{}') as Record<string, string>)[keyId];
    if (!secret) throw new Error();
    return credentialsSchema.parse(
      await unseal(secret, envelope, context(owner, id, service, version)),
    );
  } catch {
    throw new VaultError('DECRYPTION_FAILED', 503);
  }
}
