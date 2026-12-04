import { z } from 'zod';
import { canonical } from './canonical';
import {
  AppError,
  audit,
  hash,
  limitedBody,
  now,
  rateLimit,
  uid,
  type Env,
  type Principal,
} from '../model';
import { readCredentialForExtension } from './service';

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function coded(status: number, error: string) {
  if (!CODE.test(error)) return json({ error: 'VAULT_ACCESS_DENIED' }, status);
  return json({ error }, status);
}

type Pairing = {
  id: string;
  owner_id: string;
  status: string;
  all_websites: number;
  expires_at: string | null;
  public_jwk: string;
};

function pairingState(row: Pairing) {
  if (row.status === 'pending' && row.expires_at && row.expires_at <= now()) return 'expired';
  return row.status;
}

async function publicKey(jwkText: string) {
  const jwk = JSON.parse(jwkText) as JsonWebKey;
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'verify',
  ]);
}

export async function registerExtension(request: Request, env: Env) {
  await rateLimit(
    env,
    `vault-pair-ip:${await hash(request.headers.get('cf-connecting-ip') || 'local')}`,
    20,
    600,
  );
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(await limitedBody(request, 16_384)));
  } catch {
    return coded(400, 'PAIRING_FAILED');
  }
  const parsed = z
    .object({
      publicKey: z
        .object({
          kty: z.literal('EC'),
          crv: z.literal('P-256'),
          x: z.string().min(1).max(128),
          y: z.string().min(1).max(128),
        })
        .passthrough(),
      ownerEmail: z.string().email().max(254),
      deviceName: z.string().trim().min(1).max(80),
    })
    .safeParse(body);
  if (!parsed.success || 'd' in parsed.data.publicKey) return coded(400, 'PAIRING_FAILED');
  if (/[\u0000-\u001f\u007f]/u.test(parsed.data.deviceName)) return coded(400, 'PAIRING_FAILED');
  const ownerId = parsed.data.ownerEmail.trim().toLowerCase();
  await rateLimit(env, `vault-pair:${await hash(ownerId)}`, 5, 600);
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: parsed.data.publicKey.x,
    y: parsed.data.publicKey.y,
  };
  try {
    await publicKey(JSON.stringify(jwk));
  } catch {
    return coded(400, 'PAIRING_FAILED');
  }
  const id = uid();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const stored = JSON.stringify(jwk);
  const fingerprint = await hash(stored);
  await env.DB.prepare(
    `INSERT INTO vault_pairings(id, owner_id, device_name, public_jwk, fingerprint, status, expires_at)
     VALUES(?,?,?,?,?,'pending',?)`,
  )
    .bind(id, ownerId, parsed.data.deviceName, stored, fingerprint, expiresAt)
    .run();
  if (!env.APP_ORIGIN.startsWith('https://')) return coded(500, 'PAIRING_FAILED');
  return json({
    pairingId: id,
    fingerprint,
    authorizeUrl: `${env.APP_ORIGIN}/`,
    expiresAt,
  });
}

async function signedPairing(env: Env, body: Record<string, unknown>) {
  const signature = body.signature;
  const pairingId = body.pairingId;
  const nonce = body.nonce;
  const time = body.time;
  if (typeof signature !== 'string' || !z.string().uuid().safeParse(pairingId).success)
    return { error: coded(401, 'VAULT_ACCESS_DENIED') };
  if (typeof nonce !== 'string' || !z.string().uuid().safeParse(nonce).success)
    return { error: coded(401, 'VAULT_ACCESS_DENIED') };
  if (typeof time !== 'number' || Math.abs(Date.now() - time) > 120_000)
    return { error: coded(401, 'CLOCK_SKEW') };
  const row = await env.DB.prepare('SELECT * FROM vault_pairings WHERE id=?')
    .bind(pairingId)
    .first<Pairing>();
  if (!row || row.status === 'revoked') return { error: coded(401, 'PAIRING_REVOKED_OR_EXPIRED') };
  const unsigned = { ...body };
  delete unsigned.signature;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(signature), (char) => char.charCodeAt(0));
  } catch {
    return { error: coded(401, 'VAULT_ACCESS_DENIED') };
  }
  const ok = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    await publicKey(row.public_jwk),
    bytes as BufferSource,
    new TextEncoder().encode(canonical(unsigned)),
  );
  if (!ok) return { error: coded(401, 'VAULT_ACCESS_DENIED') };
  try {
    await env.DB.prepare(
      'INSERT INTO vault_extension_nonces(pairing_id, nonce, expires_at) VALUES(?,?,?)',
    )
      .bind(pairingId, nonce, new Date(Date.now() + 5 * 60 * 1000).toISOString())
      .run();
  } catch (error) {
    if (String(error).toLowerCase().includes('constraint'))
      return { error: coded(401, 'NONCE_REUSED') };
    throw error;
  }
  await env.DB.prepare('DELETE FROM vault_extension_nonces WHERE expires_at<=?').bind(now()).run();
  return { row };
}

async function pairingAllows(env: Env, row: Pairing, serviceId: string) {
  if (row.all_websites) return true;
  const grant = await env.DB.prepare(
    'SELECT service_id FROM vault_pairing_services WHERE pairing_id=? AND service_id=?',
  )
    .bind(row.id, serviceId)
    .first();
  return !!grant;
}

export async function handleExtension(request: Request, env: Env) {
  if (request.method !== 'POST') return coded(405, 'INVALID_REQUEST');
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(await limitedBody(request, 32_768)));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return coded(400, 'INVALID_REQUEST');
    body = parsed as Record<string, unknown>;
  } catch {
    return coded(400, 'INVALID_REQUEST');
  }
  const signed = await signedPairing(env, body);
  if ('error' in signed && signed.error) return signed.error;
  const row = signed.row;
  if (!row) return coded(401, 'PAIRING_REVOKED_OR_EXPIRED');
  const state = pairingState(row);
  if (body.action === 'status') {
    return json({
      paired: state === 'approved',
      state: state === 'approved' ? 'approved' : state,
      expiresAt: row.expires_at,
      allWebsites: !!row.all_websites,
    });
  }
  if (state !== 'approved') return json({ error: 'VAULT_FILL_NOT_READY', state });
  const origin = typeof body.origin === 'string' ? body.origin : '';
  if (body.action === 'accounts' || body.action === 'requests') {
    if (!origin.startsWith('https://')) return coded(400, 'OPEN_HTTPS_WEBSITE');
  }
  if (body.action === 'accounts') {
    const rows = await env.DB.prepare(
      `SELECT a.id, a.label, a.username, a.pending_ciphertext IS NOT NULL AS has_pending, a.service_id
       FROM vault_accounts a JOIN vault_services s ON s.id=a.service_id
       WHERE a.owner_id=? AND s.origin=? AND s.blocked=0 ORDER BY a.label`,
    )
      .bind(row.owner_id, origin)
      .all<{
        id: string;
        label: string;
        username: string;
        has_pending: number;
        service_id: string;
      }>();
    const accounts = [];
    for (const account of rows.results) {
      if (await pairingAllows(env, row, account.service_id))
        accounts.push({
          id: account.id,
          label: account.label,
          username: account.username,
          hasPending: !!account.has_pending,
        });
    }
    return json({ accounts });
  }
  if (body.action === 'requests') {
    const rows = await env.DB.prepare(
      `SELECT f.id, f.account_id, f.mode, a.service_id FROM vault_fill_requests f
       JOIN vault_accounts a ON a.id=f.account_id
       WHERE f.owner_id=? AND f.origin=? AND f.consumed=0 ORDER BY f.created_at`,
    )
      .bind(row.owner_id, origin)
      .all<{ id: string; account_id: string; mode: string; service_id: string }>();
    const requests = [];
    for (const item of rows.results) {
      if (await pairingAllows(env, row, item.service_id))
        requests.push({ id: item.id, accountId: item.account_id, mode: item.mode });
    }
    return json({ requests });
  }
  if (body.action === 'fill') {
    if (!z.string().uuid().safeParse(body.accountId).success) return coded(400, 'INVALID_REQUEST');
    const candidate = body.candidate === 'pending' ? 'pending' : 'current';
    const credential = await readCredentialForExtension(
      env,
      row.owner_id,
      String(body.accountId),
      candidate,
    );
    if (!credential || credential.origin !== origin) return coded(403, 'VAULT_FILL_REFUSED');
    if (!(await pairingAllows(env, row, credential.service_id)))
      return coded(403, 'VAULT_FILL_REFUSED');
    if (typeof body.requestId === 'string') {
      const ticket = await env.DB.prepare(
        `UPDATE vault_fill_requests SET consumed=1
         WHERE id=? AND owner_id=? AND account_id=? AND origin=? AND consumed=0 RETURNING id`,
      )
        .bind(body.requestId, row.owner_id, credential.id, origin)
        .first();
      if (!ticket) return json({ error: 'VAULT_FILL_NOT_READY' });
    }
    if (!credential.password) return json({ error: 'VAULT_FILL_NOT_READY' });
    await audit(env, `extension:${row.id}`, 'vault.filled', undefined, {
      accountId: credential.id,
      origin,
      candidate,
    });
    return json({
      username: credential.username,
      email: credential.email ?? '',
      password: credential.password,
    });
  }
  return coded(400, 'INVALID_REQUEST');
}

export async function decidePairing(
  env: Env,
  principal: Principal,
  pairingId: string,
  decision: 'approve' | 'deny' | 'revoke',
  allWebsites: boolean,
) {
  if (!principal.userId) throw new AppError(401, 'Sign in again.');
  if (decision === 'revoke') {
    const row = await env.DB.prepare(
      `UPDATE vault_pairings SET status='revoked' WHERE id=? AND owner_id=? AND status='approved' RETURNING id`,
    )
      .bind(pairingId, principal.userId)
      .first<{ id: string }>();
    if (!row) throw new AppError(404, 'Not found');
    await audit(env, principal.actor, 'vault.pairing_revoked', undefined, { pairingId });
    return { ok: true as const, pairingId, status: 'revoked' };
  }
  const pending = await env.DB.prepare(
    `SELECT id, expires_at FROM vault_pairings WHERE id=? AND owner_id=? AND status='pending'`,
  )
    .bind(pairingId, principal.userId)
    .first<{ id: string; expires_at: string | null }>();
  if (!pending || (pending.expires_at && pending.expires_at <= now()))
    throw new AppError(
      409,
      'This pairing request expired. Ask the browser to request pairing again.',
    );
  if (decision === 'deny') {
    await env.DB.prepare(`UPDATE vault_pairings SET status='denied', expires_at=NULL WHERE id=?`)
      .bind(pairingId)
      .run();
    await audit(env, principal.actor, 'vault.pairing_denied', undefined, { pairingId });
    return { ok: true as const, pairingId, status: 'denied' };
  }
  const services = await env.DB.prepare(
    'SELECT id FROM vault_services WHERE owner_id=? AND blocked=0',
  )
    .bind(principal.userId)
    .all<{ id: string }>();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE vault_pairings SET status='approved', all_websites=?, expires_at=NULL WHERE id=?`,
    ).bind(allWebsites ? 1 : 0, pairingId),
    ...(!allWebsites
      ? services.results.map((service) =>
          env.DB.prepare(
            'INSERT INTO vault_pairing_services(pairing_id, service_id) VALUES(?,?)',
          ).bind(pairingId, service.id),
        )
      : []),
  ]);
  await audit(env, principal.actor, 'vault.pairing_approved', undefined, {
    pairingId,
    allWebsites,
  });
  return { ok: true as const, pairingId, status: 'approved' };
}
