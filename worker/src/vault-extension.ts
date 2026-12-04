import { z } from 'zod';
import {
  canonical,
  errorCode,
  idSchema,
  serviceOrigin,
  unbase64,
  VaultError,
} from '../../vault-shared/protocol';
import { AppError, hash, limitedBody, now, rateLimit, uid, type Env } from './model';
import { authorizeVault, vaultEvent, type VaultAccount } from './vault';
import { decryptCredential } from './vault-crypto';
import { checkWebsitePolicy, permittedOperationSql, unblockedWebsiteSql } from './vault-policy';
const publicKeySchema = z
  .object({
    kty: z.literal('EC'),
    crv: z.literal('P-256'),
    x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    y: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    ext: z.boolean().optional(),
    key_ops: z.array(z.literal('verify')).optional(),
  })
  .strict();
const signedSchema = z
  .object({
    pairingId: idSchema,
    nonce: idSchema,
    time: z.number().int(),
    action: z.enum(['status', 'accounts', 'requests', 'fill']),
    origin: z.string().max(2048).optional(),
    accountId: idSchema.optional(),
    requestId: idSchema.optional(),
    candidate: z.enum(['current', 'pending']).optional(),
    signature: z.string().max(128),
  })
  .strict();
type Extension = {
  id: string;
  owner_id: string | null;
  extension_id: string;
  public_key: string;
  expires_at: string;
  revoked_at: string | null;
  all_websites: number;
};
export async function handleVaultExtension(request: Request, env: Env) {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin',
  });
  const origin = request.headers.get('origin') || '',
    extensionId = origin.match(/^chrome-extension:\/\/([a-p]{32})$/)?.[1];
  if (extensionId) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Headers', 'Content-Type');
    headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  }
  const reply = (value: unknown, status = 200) => Response.json(value, { status, headers });
  try {
    if (!extensionId) throw new VaultError('EXTENSION_ORIGIN_REQUIRED', 403);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') throw new VaultError('INVALID_REQUEST', 405);
    await rateLimit(
      env,
      `vault:extension-ip:${await hash(request.headers.get('cf-connecting-ip') || 'local')}`,
      120,
    );
    const input: unknown = JSON.parse(
      new TextDecoder().decode(await limitedBody(request, 8192)),
    );
    if (new URL(request.url).pathname === '/vault/extension/register') {
      const { publicKey, ownerEmail, deviceName } = z
        .object({
          publicKey: publicKeySchema,
          ownerEmail: z
            .string()
            .trim()
            .email()
            .max(254)
            .transform((s) => s.toLowerCase())
            .optional(),
          deviceName: z
            .string()
            .trim()
            .min(1)
            .max(80)
            .regex(/^[^\u0000-\u001f\u007f]+$/)
            .default('Chrome extension'),
        })
        .strict()
        .parse(input);
      await rateLimit(
        env,
        `vault:pairing-ip:${await hash(request.headers.get('cf-connecting-ip') || 'local')}`,
        10,
      );
      await crypto.subtle.importKey(
        'jwk',
        publicKey,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      );
      const id = uid(),
        fingerprint = (await hash(canonical(publicKey))).slice(0, 24),
        expires = new Date(Date.now() + 600000).toISOString();
      await env.DB.prepare(
        'DELETE FROM vault_extensions WHERE owner_id IS NULL AND expires_at<=?',
      )
        .bind(new Date(Date.now() - 86400000).toISOString())
        .run();
      const inserted = await env.DB.prepare(
        `INSERT INTO vault_extensions(id,extension_id,public_key,fingerprint,created_at,expires_at,requested_owner_id,device_name)
        SELECT ?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM vault_extensions
          WHERE requested_owner_id IS ? AND owner_id IS NULL AND revoked_at IS NULL AND expires_at>?)<20`,
      )
        .bind(
          id,
          extensionId,
          JSON.stringify(publicKey),
          fingerprint,
          now(),
          expires,
          ownerEmail || null,
          deviceName,
          ownerEmail || null,
          now(),
        )
        .run();
      if (!inserted.meta.changes) throw new VaultError('PAIRING_LIMIT', 429);
      if (ownerEmail)
        await vaultEvent(env, ownerEmail, `extension:${id}`, 'extension.request', 'pending');
      return reply(
        {
          pairingId: id,
          fingerprint,
          expiresAt: expires,
          authorizeUrl: `${env.APP_ORIGIN}/#vault?pair=${id}`,
        },
        201,
      );
    }
    if (new URL(request.url).pathname !== '/vault/extension')
      throw new VaultError('NOT_FOUND', 404);
    const signed = signedSchema.parse(input),
      { signature, ...message } = signed;
    if (Math.abs(Date.now() - signed.time) > 30000)
      throw new VaultError('REQUEST_EXPIRED', 401);
    const extension = await env.DB.prepare(
      'SELECT * FROM vault_extensions WHERE id=? AND extension_id=?',
    )
      .bind(signed.pairingId, extensionId)
      .first<Extension>();
    if (!extension) throw new VaultError('PAIRING_REVOKED_OR_EXPIRED', 401);
    const key = await crypto.subtle.importKey(
      'jwk',
      JSON.parse(extension.public_key),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    if (
      !(await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        key,
        unbase64(signature),
        new TextEncoder().encode(canonical(message)),
      ))
    )
      throw new VaultError('INVALID_SIGNATURE', 401);
    await env.DB.prepare('DELETE FROM vault_extension_nonces WHERE expires_at<=?')
      .bind(now())
      .run();
    const claimed = await env.DB.prepare(
      'INSERT OR IGNORE INTO vault_extension_nonces VALUES(?,?)',
    )
      .bind(`${extension.id}:${signed.nonce}`, new Date(Date.now() + 60000).toISOString())
      .run();
    if (!claimed.meta.changes) throw new VaultError('REPLAY', 409);
    const state = extension.revoked_at
      ? extension.owner_id
        ? 'revoked'
        : 'denied'
      : extension.expires_at <= now()
        ? 'expired'
        : extension.owner_id
          ? 'approved'
          : 'pending';
    if (signed.action === 'status')
      return reply({
        paired: state === 'approved',
        state,
        expiresAt: extension.expires_at,
        allWebsites: state === 'approved' && !!extension.all_websites,
      });
    if (extension.revoked_at || extension.expires_at <= now())
      throw new VaultError('PAIRING_REVOKED_OR_EXPIRED', 401);
    if (!extension.owner_id) throw new VaultError('PAIRING_NOT_APPROVED', 403);
    const owner = extension.owner_id;
    await rateLimit(env, `vault:extension:${extension.id}`, 60);
    const website = serviceOrigin(signed.origin || '');
    await checkWebsitePolicy(env, owner, website);
    const allowed = await env.DB.prepare(
      `SELECT s.id FROM vault_services s WHERE s.owner_id=? AND s.enabled=1 AND s.origin=?
      AND (?=1 OR EXISTS(SELECT 1 FROM vault_extension_services e WHERE e.service_id=s.id AND e.extension_id=?))
      AND ${unblockedWebsiteSql()}`,
    )
      .bind(owner, website, extension.all_websites, extension.id)
      .all<{ id: string }>();
    if (!allowed.results.length && !extension.all_websites)
      throw new VaultError('ORIGIN_NOT_APPROVED', 403);
    const allowedIds = new Set(allowed.results.map((s) => s.id));
    if (signed.action === 'accounts') {
      const rows = await env.DB.prepare(
        "SELECT a.* FROM vault_accounts a JOIN vault_services s ON s.id=a.service_id WHERE a.owner_id=? AND s.origin=? AND a.state!='deleted' LIMIT 100",
      )
        .bind(owner, website)
        .all<VaultAccount>();
      const accounts = [];
      for (const a of rows.results) {
        if (!allowedIds.has(a.service_id)) continue;
        const c = await decryptCredential(
          env,
          owner,
          a.id,
          a.service_id,
          a.version,
          a.ciphertext!,
        );
        accounts.push({
          id: a.id,
          label: a.label,
          username: c.username,
          hasPending: !!a.pending_ciphertext,
        });
      }
      return reply({ accounts });
    }
    if (signed.action === 'requests') {
      const rows = await env.DB.prepare(
        `SELECT r.id,r.account_id,r.mode,a.service_id FROM vault_fill_requests r JOIN vault_accounts a ON a.id=r.account_id
        JOIN vault_connections c ON c.id=r.connection_id WHERE r.owner_id=? AND r.origin=? AND r.consumed_at IS NULL AND r.expires_at>?
        AND a.owner_id=? AND a.state!='deleted' AND c.revoked_at IS NULL AND c.expires_at>? AND c.owner_id=?
        AND (EXISTS(SELECT 1 FROM vault_permissions p WHERE p.connection_id=c.id AND p.service_id=a.service_id AND p.operation='fill')
          OR EXISTS(SELECT 1 FROM vault_all_websites_permissions g WHERE g.connection_id=c.id AND g.operation='fill'))
        AND EXISTS(SELECT 1 FROM json_each(c.scopes) WHERE value='vault:use') LIMIT 20`,
      )
        .bind(owner, website, now(), owner, now(), owner)
        .all<{ id: string; account_id: string; mode: string; service_id: string }>();
      return reply({
        requests: rows.results
          .filter((r) => allowedIds.has(r.service_id))
          .map((r) => ({ id: r.id, accountId: r.account_id, mode: r.mode })),
      });
    }
    const account = await env.DB.prepare(
      "SELECT * FROM vault_accounts WHERE id=? AND owner_id=? AND state!='deleted'",
    )
      .bind(signed.accountId || '', owner)
      .first<VaultAccount>();
    if (!account || !allowedIds.has(account.service_id))
      throw new VaultError('ACCOUNT_UNAVAILABLE', 404);
    if (signed.requestId) {
      if (signed.candidate === 'pending') throw new VaultError('NOT_AUTHORIZED', 403);
      const fill = await env.DB.prepare(
        'SELECT connection_id FROM vault_fill_requests WHERE id=? AND owner_id=? AND account_id=? AND origin=? AND consumed_at IS NULL AND expires_at>?',
      )
        .bind(signed.requestId, owner, account.id, website, now())
        .first<{ connection_id: string }>();
      if (!fill) throw new VaultError('FILL_EXPIRED', 409);
      await authorizeVault(
        env,
        { owner, connectionId: fill.connection_id, scopes: ['vault:use'] },
        account.service_id,
        'fill',
      );
      const used = await env.DB.prepare(
        `UPDATE vault_fill_requests SET consumed_at=? WHERE id=? AND consumed_at IS NULL AND expires_at>?
        AND EXISTS(SELECT 1 FROM vault_connections c JOIN vault_accounts a ON a.id=vault_fill_requests.account_id
          JOIN vault_services s ON s.id=a.service_id AND s.owner_id=a.owner_id
          WHERE c.id=vault_fill_requests.connection_id AND c.owner_id=a.owner_id AND c.revoked_at IS NULL AND c.expires_at>?
          AND s.enabled=1 AND ${permittedOperationSql('s', 'c', "'fill'")} AND ${unblockedWebsiteSql()}) RETURNING id`,
      )
        .bind(now(), signed.requestId, now(), now())
        .first();
      if (!used) throw new VaultError('FILL_EXPIRED', 409);
    }
    const pending = signed.candidate === 'pending',
      cipher = pending ? account.pending_ciphertext : account.ciphertext;
    if (!cipher) throw new VaultError('CREDENTIAL_UNAVAILABLE', 404);
    const credential = await decryptCredential(
      env,
      owner,
      account.id,
      account.service_id,
      account.version + (pending ? 1 : 0),
      cipher,
    );
    // Recheck policy after decryption; neither a queued ticket nor a paired
    // extension is an exemption from a newly blocked domain.
    await checkWebsitePolicy(env, owner, website);
    await vaultEvent(
      env,
      owner,
      `extension:${extension.id}`,
      pending ? 'extension.fill_pending' : 'extension.fill',
      'delivered',
      account.service_id,
      account.id,
    );
    await env.DB.prepare('UPDATE vault_accounts SET last_used_at=? WHERE id=? AND owner_id=?')
      .bind(now(), account.id, owner)
      .run();
    // Only the separately paired, signed extension protocol can receive these
    // fields. API credentials and metadata are never needed for form autofill.
    return reply({
      username: credential.username,
      password: credential.password,
      ...(credential.email ? { email: credential.email } : {}),
    });
  } catch (e) {
    return reply(
      { error: e instanceof AppError && e.status === 429 ? 'RATE_LIMITED' : errorCode(e) },
      e instanceof VaultError || e instanceof AppError ? e.status : 400,
    );
  }
}
