import { z } from 'zod';
export const operations = ['create', 'fill', 'rotate', 'reset', 'delete'] as const;
export const operationSchema = z.enum(operations);
export type Operation = z.infer<typeof operationSchema>;
export const scopes = [
  'vault:list',
  'vault:create',
  'vault:use',
  'vault:rotate',
  'vault:reset',
  'vault:delete',
] as const;
export const scopeFor = {
  create: 'vault:create',
  fill: 'vault:use',
  rotate: 'vault:rotate',
  reset: 'vault:reset',
  delete: 'vault:delete',
} as const;
export const idSchema = z.string().uuid();
export const aliasSchema = z.string().regex(/^[a-z][a-z0-9-]{1,47}$/);
export const credentialsSchema = z
  .object({
    username: z.string().min(1).max(100),
    password: z.string().min(1).max(128),
    email: z.string().email().max(254).optional(),
    apiCredential: z.string().max(8192).optional(),
    metadata: z.record(z.string().max(50), z.string().max(1000)).optional(),
  })
  .strict();
export type Credentials = z.infer<typeof credentialsSchema>;
export class VaultError extends Error {
  constructor(
    public code: string,
    public status = 400,
  ) {
    super(code);
  }
}
export function errorCode(e: unknown) {
  return e instanceof VaultError
    ? e.code
    : e instanceof z.ZodError
      ? 'INVALID_REQUEST'
      : 'UNAVAILABLE';
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
export const base64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
export function unbase64(s: string) {
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    throw new VaultError('KEY_UNAVAILABLE', 503);
  }
}
async function key(secret: string) {
  const bytes = unbase64(secret);
  if (bytes.length !== 32) throw new VaultError('KEY_UNAVAILABLE', 503);
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
const envelopeSchema = z.object({ iv: z.string().max(32), data: z.string().max(50000) }).strict();
export async function seal(secret: string, value: unknown, aad: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad), tagLength: 128 },
    await key(secret),
    new TextEncoder().encode(JSON.stringify(value)),
  );
  return { iv: base64(iv), data: base64(new Uint8Array(ciphertext)) };
}
export async function unseal(secret: string, envelope: unknown, aad: string): Promise<unknown> {
  try {
    const parsed = envelopeSchema.parse(envelope),
      iv = unbase64(parsed.iv);
    if (iv.length !== 12) throw new Error();
    const bytes = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad), tagLength: 128 },
      await key(secret),
      unbase64(parsed.data),
    );
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new VaultError('DECRYPTION_FAILED', 503);
  }
}
export function serviceOrigin(value: string) {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.origin !== value || u.username || u.password)
      throw new Error();
    return u.origin;
  } catch {
    throw new VaultError('INVALID_ORIGIN');
  }
}
