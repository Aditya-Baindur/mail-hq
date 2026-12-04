import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { setup } from './helpers';
import { fetchApi } from '../worker/src/index';
import { base64, canonical } from '../vault-shared/protocol';

const owner = 'owner@example.net',
  other = 'other@example.net';
const app = 'https://mail.example.com',
  machine = 'https://vault.example.com';
const extensionOrigin = `chrome-extension://${'a'.repeat(32)}`;
const ctx = { waitUntil: (_promise: Promise<unknown>) => {} } as ExecutionContext;
let f: ReturnType<typeof setup>, keys: Awaited<ReturnType<typeof generateKeyPair>>;
beforeAll(async () => {
  keys = await generateKeyPair('RS256');
});
beforeEach(async () => {
  f = setup();
  for (const name of [
    '0010_agent_vault',
    '0011_vault_website_policy',
    '0012_vault_pairing_inbox',
    '0013_vault_password_policy',
    '0014_vault_reset_permission',
  ])
    f.sql.exec(readFileSync(`migrations/${name}.sql`, 'utf8'));
  f.env.LOCAL_DEV = 'false';
  f.env.VAULT_MCP_HOST = 'vault.example.com';
  f.env.ACCESS_TEAM_DOMAIN = 'https://pairing-test.cloudflareaccess.com';
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'pairing-test', alg: 'RS256' };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (String(url) === `${f.env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`)
      return Response.json({ keys: [jwk] });
    throw new Error('Unexpected external request');
  });
});
afterEach(() => {
  f.close();
  vi.restoreAllMocks();
});
async function dashboard(
  email: string,
  path = '',
  body?: unknown,
  method = body ? 'POST' : 'GET',
  origin = app,
) {
  const jwt = await new SignJWT({ email, type: 'app' })
    .setProtectedHeader({ alg: 'RS256', kid: 'pairing-test' })
    .setIssuer(f.env.ACCESS_TEAM_DOMAIN)
    .setAudience(f.env.ACCESS_AUD)
    .setSubject(email)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(keys.privateKey);
  return (await fetchApi(
    new Request(`${app}/api/vault${path}`, {
      method,
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'cf-access-jwt-assertion': jwt,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    f.env,
    ctx,
  ))!;
}
async function register(ownerEmail: string | undefined = owner, deviceName = 'Grok VPS') {
  const identity = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  );
  const response = (await fetchApi(
    new Request(`${machine}/vault/extension/register`, {
      method: 'POST',
      headers: { Origin: extensionOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        publicKey: await crypto.subtle.exportKey('jwk', identity.publicKey),
        ...(ownerEmail ? { ownerEmail } : {}),
        deviceName,
      }),
    }),
    f.env,
    ctx,
  ))!;
  const data = (await response.json()) as {
    pairingId: string;
    fingerprint: string;
    expiresAt: string;
    error?: string;
  };
  async function send(action = 'status', extra: Record<string, unknown> = {}) {
    const message = {
      pairingId: data.pairingId,
      nonce: crypto.randomUUID(),
      time: Date.now(),
      action,
      ...extra,
    };
    const signature = base64(
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          identity.privateKey,
          new TextEncoder().encode(canonical(message)),
        ),
      ),
    );
    return (await fetchApi(
      new Request(`${machine}/vault/extension`, {
        method: 'POST',
        headers: { Origin: extensionOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...message, signature }),
      }),
      f.env,
      ctx,
    ))!;
  }
  return { ...data, response, send };
}
it('routes an unauthenticated request only to the intended owner and approves it from another session', async () => {
  const pending = await register(' OWNER@EXAMPLE.NET ');
  expect(pending.response.status).toBe(201);
  expect(await (await pending.send()).json()).toMatchObject({
    paired: false,
    state: 'pending',
  });
  const own = (await (await dashboard(owner)).json()) as {
    pendingPairings: unknown[];
    pairingEmail: string;
  };
  expect(own.pairingEmail).toBe(owner);
  expect(own.pendingPairings).toEqual([
    expect.objectContaining({
      id: pending.pairingId,
      device_name: 'Grok VPS',
      fingerprint: pending.fingerprint,
    }),
  ]);
  expect(
    ((await (await dashboard(other)).json()) as { pendingPairings: unknown[] }).pendingPairings,
  ).toEqual([]);
  expect((await dashboard(other, `/pairings/${pending.pairingId}`)).status).toBe(404);
  expect(
    (
      await dashboard(other, `/pairings/${pending.pairingId}`, {
        allWebsites: true,
        fingerprint: pending.fingerprint,
      })
    ).status,
  ).toBe(404);
  expect(
    (await dashboard(other, `/pairings/${pending.pairingId}`, undefined, 'DELETE')).status,
  ).toBe(404);
  expect((await pending.send('accounts', { origin: 'https://example.com' })).status).toBe(403);
  expect(
    (
      await dashboard(owner, `/pairings/${pending.pairingId}`, {
        allWebsites: true,
        fingerprint: pending.fingerprint,
      })
    ).status,
  ).toBe(200);
  expect(await (await pending.send()).json()).toMatchObject({
    paired: true,
    state: 'approved',
    allWebsites: true,
  });
  expect((await pending.send('accounts', { origin: 'https://example.com' })).status).toBe(200);
  expect(
    ((await (await dashboard(owner)).json()) as { pendingPairings: unknown[] }).pendingPairings,
  ).toEqual([]);
  expect(
    f.sql.prepare('SELECT owner_id FROM vault_extensions WHERE id=?').get(pending.pairingId)
      ?.owner_id,
  ).toBe(owner);
  expect(JSON.stringify(f.sql.prepare('SELECT * FROM vault_events').all())).toContain(
    'extension.pair',
  );
});
it('requires exact fingerprint confirmation and explicit website permissions', async () => {
  const pending = await register();
  for (const body of [
    { allWebsites: true },
    { allWebsites: true, fingerprint: '0'.repeat(24) },
    { fingerprint: pending.fingerprint },
  ]) {
    expect((await dashboard(owner, `/pairings/${pending.pairingId}`, body)).status).toBe(400);
    expect(await (await pending.send()).json()).toMatchObject({ paired: false });
  }
  const id = crypto.randomUUID();
  await dashboard(owner);
  f.sql
    .prepare('INSERT INTO vault_services(id,owner_id,service_key,origin) VALUES(?,?,?,?)')
    .run(id, owner, 'example', 'https://example.com');
  expect(
    (
      await dashboard(owner, `/pairings/${pending.pairingId}`, {
        serviceIds: [id],
        fingerprint: pending.fingerprint,
      })
    ).status,
  ).toBe(200);
  expect(await (await pending.send()).json()).toMatchObject({
    paired: true,
    allWebsites: false,
  });
  expect(
    (
      await dashboard(owner, `/pairings/${pending.pairingId}`, {
        allWebsites: true,
        fingerprint: pending.fingerprint,
      })
    ).status,
  ).toBe(404);
});
it('removes denied and expired requests from the inbox and cannot approve them later', async () => {
  const denied = await register();
  expect(
    (await dashboard(owner, `/pairings/${denied.pairingId}`, undefined, 'DELETE')).status,
  ).toBe(200);
  expect(await (await denied.send()).json()).toMatchObject({ paired: false, state: 'denied' });
  expect((await denied.send('accounts', { origin: 'https://example.com' })).status).toBe(401);
  expect(
    (
      await dashboard(owner, `/pairings/${denied.pairingId}`, {
        allWebsites: true,
        fingerprint: denied.fingerprint,
      })
    ).status,
  ).toBe(404);
  const expired = await register();
  f.sql
    .prepare("UPDATE vault_extensions SET expires_at='2000-01-01' WHERE id=?")
    .run(expired.pairingId);
  expect(await (await expired.send()).json()).toMatchObject({
    paired: false,
    state: 'expired',
  });
  expect(
    (
      await dashboard(owner, `/pairings/${expired.pairingId}`, {
        allWebsites: true,
        fingerprint: expired.fingerprint,
      })
    ).status,
  ).toBe(404);
  expect(
    ((await (await dashboard(owner)).json()) as { pendingPairings: unknown[] }).pendingPairings,
  ).toEqual([]);
});
it('preserves legacy link pairing without broadcasting anonymous requests to everyone', async () => {
  const pending = await register('');
  expect(pending.response.status).toBe(201);
  expect(
    ((await (await dashboard(owner)).json()) as { pendingPairings: unknown[] }).pendingPairings,
  ).toEqual([]);
  expect((await dashboard(owner, `/pairings/${pending.pairingId}`)).status).toBe(200);
  expect(
    (await dashboard(owner, `/pairings/${pending.pairingId}`, { allWebsites: true })).status,
  ).toBe(200);
  expect(await (await pending.send()).json()).toMatchObject({ paired: true });
});
it('does not reveal whether a target account exists, and bounds public registration', async () => {
  expect((await register('never-signed-in@example.net')).response.status).toBe(201);
  for (let i = 0; i < 9; i++) expect((await register()).response.status).toBe(201);
  const limited = await register();
  expect(limited.response.status).toBe(429);
  expect(limited.error).toBe('RATE_LIMITED');
  expect(f.sql.prepare('SELECT count(*) AS n FROM vault_extensions').get()?.n).toBe(10);
});
it('requires dashboard authentication and same-origin approval even when a request ID is known', async () => {
  const pending = await register();
  const unauth = (await fetchApi(
    new Request(`${app}/api/vault/pairings/${pending.pairingId}`, {
      method: 'POST',
      headers: { Origin: app, 'Content-Type': 'application/json' },
      body: JSON.stringify({ allWebsites: true, fingerprint: pending.fingerprint }),
    }),
    f.env,
    ctx,
  ))!;
  expect(unauth.status).toBe(401);
  expect(
    (
      await dashboard(
        owner,
        `/pairings/${pending.pairingId}`,
        { allWebsites: true, fingerprint: pending.fingerprint },
        'POST',
        'https://evil.example',
      )
    ).status,
  ).toBe(403);
  expect(await (await pending.send()).json()).toMatchObject({
    paired: false,
    state: 'pending',
  });
});
