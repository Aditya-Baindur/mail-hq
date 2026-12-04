import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { setup } from './helpers';
import {
  generatePassword,
  encryptCredential,
  decryptCredential,
} from '../worker/src/vault-crypto';
import { executeVault, listVaultAccounts, type VaultPrincipal } from '../worker/src/vault';
import { fetchApi } from '../worker/src/index';
import { base64, canonical, scopes } from '../vault-shared/protocol';
import { handleVaultMcp } from '../worker/src/vault-mcp';
import { blockedDomain, checkWebsitePolicy } from '../worker/src/vault-policy';

const owner = 'local-development',
  other = 'other@example.com',
  serviceId = '10000000-0000-4000-8000-000000000001',
  otherService = '10000000-0000-4000-8000-000000000002',
  connectionId = '20000000-0000-4000-8000-000000000001';
const secret = 'SYNTHETIC_VAULT_PASSWORD_NEVER_IN_MCP_82fe',
  apiSecret = 'SYNTHETIC_API_SECRET_NEVER_IN_MCP_92ff';
const extensionId = 'a'.repeat(32),
  website = 'https://example.com',
  machine = 'https://vault.example.com';
let f: ReturnType<typeof setup>, p: VaultPrincipal;
const ctx = { waitUntil: (_promise: Promise<unknown>) => {} } as ExecutionContext;
beforeEach(() => {
  f = setup();
  f.sql.exec(readFileSync('migrations/0010_agent_vault.sql', 'utf8'));
  f.sql.exec(readFileSync('migrations/0011_vault_website_policy.sql', 'utf8'));
  f.sql.exec(readFileSync('migrations/0012_vault_pairing_inbox.sql', 'utf8'));
  f.sql.exec(readFileSync('migrations/0013_vault_password_policy.sql', 'utf8'));
  f.sql.exec(readFileSync('migrations/0014_vault_reset_permission.sql', 'utf8'));
  f.env.VAULT_ENCRYPTION_KEY = base64(crypto.getRandomValues(new Uint8Array(32)));
  f.env.VAULT_KEY_ID = 'v1';
  f.env.VAULT_MCP_HOST = 'vault.example.com';
  f.sql.prepare('INSERT INTO users(id) VALUES(?),(?)').run(owner, other);
  for (const [id, user] of [
    [serviceId, owner],
    [otherService, other],
  ])
    f.sql
      .prepare('INSERT INTO vault_services(id,owner_id,service_key,origin) VALUES(?,?,?,?)')
      .run(id, user, 'example', website);
  f.sql
    .prepare(
      'INSERT INTO vault_connections(id,owner_id,user_id,client_id,name,scopes,expires_at) VALUES(?,?,?,?,?,?,?)',
    )
    .run(
      connectionId,
      owner,
      owner,
      'test',
      'Test agent',
      JSON.stringify(scopes),
      '2099-01-01T00:00:00.000Z',
    );
  for (const op of ['create', 'fill', 'rotate', 'delete'])
    f.sql
      .prepare('INSERT INTO vault_permissions VALUES(?,?,?)')
      .run(connectionId, serviceId, op);
  p = { owner, connectionId, scopes: [...scopes] };
});
afterEach(() => {
  f.close();
  vi.restoreAllMocks();
});
const create = () => ({
  operation: 'create',
  serviceId,
  label: 'test-account',
  username: 'test-user',
  email: 'test@example.com',
  idempotencyKey: crypto.randomUUID(),
});
async function request(path: string, body?: unknown, method = body ? 'POST' : 'GET') {
  return (await fetchApi(
    new Request(`http://localhost/api/vault${path}`, {
      method,
      headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    f.env,
    ctx,
  ))!;
}
async function imported() {
  const r = await request('/accounts/import', {
    serviceId,
    label: 'imported',
    credentials: {
      username: 'test-user',
      password: secret,
      apiCredential: apiSecret,
      email: 'test@example.com',
      metadata: { note: 'PRIVATE_METADATA' },
    },
  });
  expect(r.status).toBe(201);
  return ((await r.json()) as { id: string }).id;
}
async function pair(allWebsites = false) {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
  const registration = await fetchApi(
    new Request(`${machine}/vault/extension/register`, {
      method: 'POST',
      headers: {
        Origin: `chrome-extension://${extensionId}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ publicKey: await crypto.subtle.exportKey('jwk', keys.publicKey) }),
    }),
    f.env,
    ctx,
  );
  expect(registration!.status).toBe(201);
  const data = (await registration!.json()) as { pairingId: string };
  expect(
    (
      await request(`/pairings/${data.pairingId}`, {
        serviceIds: allWebsites ? [] : [serviceId],
        allWebsites,
      })
    ).status,
  ).toBe(200);
  async function sign(action: string, extra: Record<string, unknown> = {}) {
    const message = {
      pairingId: data.pairingId,
      nonce: crypto.randomUUID(),
      time: Date.now(),
      action,
      ...extra,
    };
    return {
      ...message,
      signature: base64(
        new Uint8Array(
          await crypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            keys.privateKey,
            new TextEncoder().encode(canonical(message)),
          ),
        ),
      ),
    };
  }
  async function send(body: unknown, origin = `chrome-extension://${extensionId}`) {
    return (await fetchApi(
      new Request(`${machine}/vault/extension`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      f.env,
      ctx,
    ))!;
  }
  return { ...data, keys, sign, send };
}

describe('native vault cryptography', () => {
  it('generates unbiased cryptographic passwords with configurable length and character classes', () => {
    const values = new Set(Array.from({ length: 200 }, () => generatePassword(32)));
    expect(values.size).toBe(200);
    for (const value of values) {
      expect(value).toHaveLength(32);
      expect(value).toMatch(/[A-Z]/);
      expect(value).toMatch(/[a-z]/);
      expect(value).toMatch(/[0-9]/);
      expect(value).toMatch(/[!@#$%_-]/);
    }
    expect(() => generatePassword(8)).toThrow();
  });
  it('uses randomized authenticated encryption bound to owner, record, service and version', async () => {
    const id = crypto.randomUUID(),
      value = { username: 'someone', password: secret };
    const a = await encryptCredential(f.env, owner, id, serviceId, 1, value),
      b = await encryptCredential(f.env, owner, id, serviceId, 1, value);
    expect(a).not.toBe(b);
    expect(a).not.toContain(secret);
    expect(await decryptCredential(f.env, owner, id, serviceId, 1, a)).toEqual(value);
    for (const args of [
      [other, id, serviceId, 1],
      [owner, crypto.randomUUID(), serviceId, 1],
      [owner, id, otherService, 1],
      [owner, id, serviceId, 2],
    ] as const)
      await expect(
        decryptCredential(f.env, args[0], args[1], args[2], args[3], a),
      ).rejects.toThrow('DECRYPTION_FAILED');
    const tampered = JSON.parse(a);
    tampered.data = base64(new Uint8Array(40));
    await expect(
      decryptCredential(f.env, owner, id, serviceId, 1, JSON.stringify(tampered)),
    ).rejects.toThrow();
    await expect(
      decryptCredential(
        { ...f.env, VAULT_ENCRYPTION_KEY: base64(new Uint8Array(32)) },
        owner,
        id,
        serviceId,
        1,
        a,
      ),
    ).rejects.toThrow();
    await expect(
      encryptCredential(
        { ...f.env, VAULT_ENCRYPTION_KEY: undefined },
        owner,
        id,
        serviceId,
        1,
        value,
      ),
    ).rejects.toThrow('KEY_UNAVAILABLE');
  });
  it('reads previous keys for controlled re-encryption, without using the email key', async () => {
    const id = crypto.randomUUID(),
      cipher = await encryptCredential(f.env, owner, id, serviceId, 1, {
        username: 'u',
        password: secret,
      });
    const old = f.env.VAULT_ENCRYPTION_KEY!;
    f.env.VAULT_KEY_ID = 'v2';
    f.env.VAULT_ENCRYPTION_KEY = base64(crypto.getRandomValues(new Uint8Array(32)));
    f.env.VAULT_PREVIOUS_KEYS = JSON.stringify({ v1: old });
    expect((await decryptCredential(f.env, owner, id, serviceId, 1, cipher)).password).toBe(
      secret,
    );
    delete f.env.VAULT_PREVIOUS_KEYS;
    await expect(decryptCredential(f.env, owner, id, serviceId, 1, cipher)).rejects.toThrow();
  });
});
describe('vault authorization and lifecycle', () => {
  it('creates only a credential and lists usernames, with no plaintext credentials in D1 or results', async () => {
    const id = await imported(),
      result = await executeVault(f.env, p, create());
    expect(result.status).toBe('stored');
    const listed = await listVaultAccounts(f.env, p);
    expect(listed.accounts).toContainEqual(
      expect.objectContaining({ id, username: 'test-user' }),
    );
    const persisted = JSON.stringify(f.sql.prepare('SELECT * FROM vault_accounts').all());
    for (const marker of [secret, apiSecret, 'PRIVATE_METADATA', 'test-user'])
      expect(persisted).not.toContain(marker);
    for (const marker of [secret, apiSecret, 'PRIVATE_METADATA'])
      expect(JSON.stringify(listed)).not.toContain(marker);
  });
  it.each(['revoked', 'expired', 'scope', 'permission', 'disabled', 'cross-user'])(
    'rejects %s access',
    async (reason) => {
      if (reason === 'revoked')
        f.sql
          .prepare('UPDATE vault_connections SET revoked_at=?')
          .run(new Date().toISOString());
      if (reason === 'expired')
        f.sql.exec("UPDATE vault_connections SET expires_at='2000-01-01'");
      if (reason === 'scope') p.scopes = ['vault:list'];
      if (reason === 'permission') f.sql.exec('DELETE FROM vault_permissions');
      if (reason === 'disabled') f.sql.exec('UPDATE vault_services SET enabled=0');
      if (reason === 'cross-user') p.owner = other;
      await expect(executeVault(f.env, p, create())).rejects.toThrow();
      expect(f.sql.prepare('SELECT COUNT(*) AS n FROM vault_accounts').get()?.n).toBe(0);
    },
  );
  it('rejects cross-user account and service IDs, arbitrary URLs and malicious parameters', async () => {
    const id = await imported();
    await expect(
      executeVault(f.env, p, { ...create(), serviceId: otherService }),
    ).rejects.toThrow();
    f.sql.prepare('UPDATE vault_accounts SET owner_id=? WHERE id=?').run(other, id);
    await expect(
      executeVault(f.env, p, {
        operation: 'fill',
        serviceId,
        accountId: id,
        idempotencyKey: crypto.randomUUID(),
      }),
    ).rejects.toThrow();
    for (const extra of [
      { url: 'https://attacker.example' },
      { javascript: 'fetch(document.cookie)' },
      { password: secret },
      { operation: 'export' },
    ])
      await expect(executeVault(f.env, p, { ...create(), ...extra })).rejects.toThrow();
  });
  it('makes duplicate and concurrent retries idempotent and rejects changed parameters', async () => {
    const input = create();
    const results = await Promise.allSettled([
      executeVault(f.env, p, input),
      executeVault(f.env, p, input),
    ]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    const result = await executeVault(f.env, p, input);
    expect((await executeVault(f.env, p, input)).accountId).toBe(result.accountId);
    expect(f.sql.prepare('SELECT COUNT(*) AS n FROM vault_accounts').get()?.n).toBe(1);
    await expect(executeVault(f.env, p, { ...input, username: 'different' })).rejects.toThrow(
      'IDEMPOTENCY_CONFLICT',
    );
  });
  it('requires exact single-use human approvals and stages rotation without replacing the active password', async () => {
    const id = await imported(),
      input = {
        operation: 'rotate',
        serviceId,
        accountId: id,
        idempotencyKey: crypto.randomUUID(),
      };
    const pending = await executeVault(f.env, p, input);
    expect(pending.status).toBe('approval_required');
    expect((await request(`/requests/${pending.requestId}`, { approve: true })).status).toBe(
      200,
    );
    const result = await executeVault(f.env, p, input);
    expect(result.status).toBe('rotation_pending');
    expect((await request(`/requests/${pending.requestId}`, { approve: true })).status).toBe(
      409,
    );
    const row = f.sql.prepare('SELECT * FROM vault_accounts WHERE id=?').get(id)!;
    expect(
      (await decryptCredential(f.env, owner, id, serviceId, 1, String(row.ciphertext)))
        .password,
    ).toBe(secret);
    expect(row.pending_ciphertext).toBeTruthy();
    expect(
      (await request(`/accounts/${id}/rotation`, { decision: 'website_updated' })).status,
    ).toBe(200);
    const committed = f.sql.prepare('SELECT * FROM vault_accounts WHERE id=?').get(id)!;
    expect(committed.version).toBe(2);
    expect(committed.pending_ciphertext).toBeNull();
    expect(
      (await decryptCredential(f.env, owner, id, serviceId, 2, String(committed.ciphertext)))
        .password,
    ).not.toBe(secret);
  });
  it('rejects expired approvals and removes both encrypted versions after approved deletion', async () => {
    const id = await imported(),
      input = {
        operation: 'delete',
        serviceId,
        accountId: id,
        idempotencyKey: crypto.randomUUID(),
      };
    const pending = await executeVault(f.env, p, input);
    f.sql
      .prepare("UPDATE vault_requests SET expires_at='2000-01-01' WHERE id=?")
      .run(pending.requestId);
    expect((await request(`/requests/${pending.requestId}`, { approve: true })).status).toBe(
      409,
    );
    input.idempotencyKey = crypto.randomUUID();
    const next = await executeVault(f.env, p, input);
    await request(`/requests/${next.requestId}`, { approve: true });
    expect((await executeVault(f.env, p, input)).status).toBe('deleted');
    expect(
      f.sql
        .prepare('SELECT ciphertext,pending_ciphertext FROM vault_accounts WHERE id=?')
        .get(id),
    ).toMatchObject({ ciphertext: null, pending_ciphertext: null });
    expect((await executeVault(f.env, p, input)).status).toBe('deleted');
    await expect(
      executeVault(f.env, p, {
        operation: 'fill',
        serviceId,
        accountId: id,
        idempotencyKey: crypto.randomUUID(),
      }),
    ).rejects.toThrow('ACCOUNT_UNAVAILABLE');
    f.sql.exec('DELETE FROM vault_permissions');
    await expect(executeVault(f.env, p, input)).rejects.toThrow('NOT_AUTHORIZED');
  });
  it('rekeys current and pending credentials without repeatedly processing migrated records', async () => {
    const id = await imported(),
      input = {
        operation: 'rotate',
        serviceId,
        accountId: id,
        idempotencyKey: crypto.randomUUID(),
      };
    const approval = await executeVault(f.env, p, input);
    await request(`/requests/${approval.requestId}`, { approve: true });
    await executeVault(f.env, p, input);
    f.env.VAULT_PREVIOUS_KEYS = JSON.stringify({ v1: f.env.VAULT_ENCRYPTION_KEY });
    f.env.VAULT_KEY_ID = 'v2';
    f.env.VAULT_ENCRYPTION_KEY = base64(crypto.getRandomValues(new Uint8Array(32)));
    expect(await (await request('/rekey', {})).json()).toEqual({ count: 1 });
    expect(await (await request('/rekey', {})).json()).toEqual({ count: 0 });
    delete f.env.VAULT_PREVIOUS_KEYS;
    const row = f.sql.prepare('SELECT * FROM vault_accounts WHERE id=?').get(id)!;
    expect(
      (await decryptCredential(f.env, owner, id, serviceId, 1, String(row.ciphertext)))
        .password,
    ).toBe(secret);
    expect(
      (await decryptCredential(f.env, owner, id, serviceId, 2, String(row.pending_ciphertext)))
        .password,
    ).not.toBe(secret);
  });
  it('rate limits requests and never logs or audits credential values', async () => {
    await imported();
    const log = vi.spyOn(console, 'error');
    for (let i = 0; i < 60; i++) await listVaultAccounts(f.env, p);
    await expect(listVaultAccounts(f.env, p)).rejects.toThrow('Too many requests');
    const records =
      JSON.stringify(f.sql.prepare('SELECT * FROM vault_events').all()) +
      JSON.stringify(log.mock.calls);
    expect(records).not.toContain(secret);
    expect(records).not.toContain(apiSecret);
  });
  it('keeps dashboard and reveal flows separate from MCP bearer access', async () => {
    const response = await fetchApi(
      new Request('https://mail.example.com/api/vault', {
        headers: { Authorization: 'Bearer fake' },
      }),
      f.env,
      ctx,
    );
    expect(response!.status).toBe(401);
    const reveal = await fetchApi(
      new Request('https://mail.example.com/vault/reveal?account=' + crypto.randomUUID()),
      f.env,
      ctx,
    );
    expect(reveal!.status).toBe(403);
  });
  it('discovers only capability tools and sanitizes MCP output', async () => {
    await imported();
    const response = await handleVaultMcp(
      new Request(`${machine}/vault/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      f.env,
      ctx,
      p,
    );
    const text = await response.text();
    expect(text).toContain('vault_request_fill');
    expect(text).not.toMatch(/get_password|read_secret|export_credentials/);
    const call = await handleVaultMcp(
      new Request(`${machine}/vault/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'vault_list_accounts', arguments: {} },
        }),
      }),
      f.env,
      ctx,
      p,
    );
    const output = await call.text();
    expect(output).toContain('test-user');
    expect(output).not.toContain(secret);
    expect(output).not.toContain(apiSecret);
  });
});
describe('Chrome extension protocol', () => {
  it('requires owner pairing and non-extractable proof-of-possession, then allows only its websites', async () => {
    const id = await imported(),
      extension = await pair();
    await expect(crypto.subtle.exportKey('jwk', extension.keys.privateKey)).rejects.toThrow();
    const listed = await extension.send(await extension.sign('accounts', { origin: website }));
    expect(listed.status).toBe(200);
    expect(await listed.text()).not.toContain(secret);
    const denied = await extension.send(
      await extension.sign('fill', { origin: 'https://evil.example', accountId: id }),
    );
    expect(denied.status).toBe(403);
    const wrong = await extension.send(
      await extension.sign('fill', { origin: website, accountId: id }),
      `chrome-extension://${'b'.repeat(32)}`,
    );
    expect(wrong.status).toBe(401);
    const fill = await extension.send(
      await extension.sign('fill', { origin: website, accountId: id }),
    );
    expect(fill.status).toBe(200);
    expect(await fill.json()).toEqual({
      username: 'test-user',
      password: secret,
      email: 'test@example.com',
    });
    expect(fill.headers.get('cache-control')).toBe('no-store');
  });
  it('rejects modified signatures, stale requests and replay', async () => {
    const id = await imported(),
      extension = await pair(),
      message = await extension.sign('fill', { origin: website, accountId: id });
    expect((await extension.send({ ...message, accountId: crypto.randomUUID() })).status).toBe(
      401,
    );
    expect(
      (
        await extension.send(
          await extension.sign('fill', {
            origin: website,
            accountId: id,
            time: Date.now() - 60000,
          }),
        )
      ).status,
    ).toBe(401);
    expect((await extension.send(message)).status).toBe(200);
    expect((await extension.send(message)).status).toBe(409);
  });
  it('consumes agent fill requests once and enforces immediate agent and extension revocation', async () => {
    const id = await imported(),
      extension = await pair();
    const result = await executeVault(f.env, p, {
      operation: 'fill',
      serviceId,
      accountId: id,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(result.status).toBe('fill_requested');
    expect(JSON.stringify(result)).not.toContain(secret);
    const fill = () =>
      extension.sign('fill', {
        origin: website,
        accountId: id,
        requestId: result.fillRequestId,
      });
    expect((await extension.send(await fill())).status).toBe(200);
    expect((await extension.send(await fill())).status).toBe(409);
    const again = await executeVault(f.env, p, {
      operation: 'fill',
      serviceId,
      accountId: id,
      idempotencyKey: crypto.randomUUID(),
    });
    await request(`/connections/${connectionId}`, undefined, 'DELETE');
    expect(
      (
        await extension.send(
          await extension.sign('fill', {
            origin: website,
            accountId: id,
            requestId: again.fillRequestId,
          }),
        )
      ).status,
    ).toBe(401);
    await request(`/extensions/${extension.pairingId}`, undefined, 'DELETE');
    expect(
      (await extension.send(await extension.sign('fill', { origin: website, accountId: id })))
        .status,
    ).toBe(401);
  });
  it('rejects expired fill requests, denied permissions, missing CORS origin and cross-user credentials', async () => {
    const id = await imported(),
      extension = await pair(),
      result = await executeVault(f.env, p, {
        operation: 'fill',
        serviceId,
        accountId: id,
        idempotencyKey: crypto.randomUUID(),
      });
    f.sql.exec("UPDATE vault_fill_requests SET expires_at='2000-01-01'");
    expect(
      (
        await extension.send(
          await extension.sign('fill', {
            origin: website,
            accountId: id,
            requestId: result.fillRequestId,
          }),
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await extension.send(
          await extension.sign('accounts', { origin: website }),
          'https://evil.example',
        )
      ).status,
    ).toBe(403);
    f.sql.prepare('UPDATE vault_accounts SET owner_id=? WHERE id=?').run(other, id);
    expect(
      (await extension.send(await extension.sign('fill', { origin: website, accountId: id })))
        .status,
    ).toBe(404);
  });
});

describe('all websites except blocked domains', () => {
  function grantAll(ops = ['create', 'fill', 'rotate', 'delete']) {
    f.sql.exec('DELETE FROM vault_permissions');
    for (const op of ops)
      f.sql
        .prepare('INSERT INTO vault_all_websites_permissions VALUES(?,?)')
        .run(connectionId, op);
  }
  const newWebsite = (origin = 'https://new.example.org') => ({
    operation: 'create',
    origin,
    label: 'new-account',
    username: 'new-user',
    idempotencyKey: crypto.randomUUID(),
  });

  it('requires explicit broad access before discovering an origin and preserves old grants', async () => {
    await expect(executeVault(f.env, p, newWebsite())).rejects.toThrow('NOT_AUTHORIZED');
    expect(f.sql.prepare('SELECT count(*) AS n FROM vault_services').get()?.n).toBe(2);
    expect(f.sql.prepare('SELECT * FROM vault_all_websites_permissions').all()).toEqual([]);
    grantAll();
    const input = newWebsite();
    const result = await executeVault(f.env, p, input);
    expect(result.status).toBe('stored');
    expect(await executeVault(f.env, p, input)).toEqual(result);
    const service = f.sql
      .prepare('SELECT * FROM vault_services WHERE id=?')
      .get(result.serviceId)!;
    expect(service).toMatchObject({ origin: input.origin, owner_id: owner, enabled: 1 });
    expect(f.sql.prepare('SELECT count(*) AS n FROM vault_accounts').get()?.n).toBe(1);
    const list = await listVaultAccounts(f.env, p);
    expect(list.accounts).toEqual([expect.objectContaining({ username: 'new-user' })]);
    expect(list.services).toContainEqual(
      expect.objectContaining({ id: result.serviceId, operation: 'fill' }),
    );
  });
  it('retains ownership, scope, per-operation, revocation and expiry checks with broad access', async () => {
    grantAll(['create']);
    const id = await imported();
    await expect(
      executeVault(f.env, p, {
        operation: 'fill',
        serviceId,
        accountId: id,
        idempotencyKey: crypto.randomUUID(),
      }),
    ).rejects.toThrow('NOT_AUTHORIZED');
    await expect(
      executeVault(f.env, p, { ...create(), serviceId: otherService }),
    ).rejects.toThrow('NOT_AUTHORIZED');
    await expect(executeVault(f.env, { ...p, owner: other }, newWebsite())).rejects.toThrow(
      'CONNECTION_REVOKED_OR_EXPIRED',
    );
    await expect(
      executeVault(f.env, { ...p, scopes: ['vault:list'] }, newWebsite()),
    ).rejects.toThrow('NOT_AUTHORIZED');
    f.sql.exec("UPDATE vault_connections SET expires_at='2000-01-01'");
    await expect(executeVault(f.env, p, newWebsite())).rejects.toThrow(
      'CONNECTION_REVOKED_OR_EXPIRED',
    );
    f.sql.exec("UPDATE vault_connections SET expires_at='2099-01-01',revoked_at='2026-01-01'");
    await expect(executeVault(f.env, p, newWebsite())).rejects.toThrow(
      'CONNECTION_REVOKED_OR_EXPIRED',
    );
  });
  it('does not bypass disabled websites, strict input validation, or human approval', async () => {
    grantAll();
    f.sql.prepare('UPDATE vault_services SET enabled=0 WHERE id=?').run(serviceId);
    await expect(executeVault(f.env, p, newWebsite(website))).rejects.toThrow('NOT_AUTHORIZED');
    f.sql.prepare('UPDATE vault_services SET enabled=1 WHERE id=?').run(serviceId);
    for (const origin of [
      'http://example.org',
      'https://user:pass@example.org',
      'https://example.org/path',
      'javascript:alert(1)',
    ]) {
      await expect(executeVault(f.env, p, newWebsite(origin))).rejects.toThrow(
        'INVALID_ORIGIN',
      );
    }
    await expect(executeVault(f.env, p, { ...newWebsite(), serviceId })).rejects.toThrow();
    await expect(
      executeVault(f.env, p, { ...newWebsite(), username: undefined }),
    ).rejects.toThrow('INVALID_REQUEST');
    const id = await imported();
    for (const operation of ['rotate', 'delete']) {
      expect(
        (
          await executeVault(f.env, p, {
            operation,
            serviceId,
            accountId: id,
            idempotencyKey: crypto.randomUUID(),
          })
        ).status,
      ).toBe('approval_required');
    }
    expect(f.sql.prepare('SELECT count(*) AS n FROM vault_services').get()?.n).toBe(2);
  });
  it('blocks exact hosts and all subdomains including ports, trailing dots and IDNs, without suffix confusion', async () => {
    grantAll();
    expect((await request('/blocked-domains', { domain: 'EXAMPLE.com.' })).status).toBe(200);
    expect((await request('/blocked-domains', { domain: 'bücher.example' })).status).toBe(200);
    expect((await request('/blocked-domains', { domain: '127.0.0.1' })).status).toBe(200);
    expect((await request('/blocked-domains', { domain: '[::1]' })).status).toBe(200);
    for (const origin of [
      website,
      'https://login.example.com',
      'https://example.com.:8443',
      'https://a.b.example.com:9443',
      'https://xn--bcher-kva.example',
      'https://127.0.0.1:8080',
      'https://[::1]:8080',
    ]) {
      await expect(checkWebsitePolicy(f.env, owner, origin)).rejects.toThrow('WEBSITE_BLOCKED');
      // Exercise the SQL filter with an existing mapping, not just discovery.
      f.sql.prepare('UPDATE vault_services SET origin=? WHERE id=?').run(origin, serviceId);
      await expect(executeVault(f.env, p, create())).rejects.toThrow('NOT_AUTHORIZED');
      await expect(executeVault(f.env, p, newWebsite(origin))).rejects.toThrow(
        'WEBSITE_BLOCKED',
      );
    }
    for (const origin of ['https://notexample.com', 'https://example.com.evil.test']) {
      expect((await executeVault(f.env, p, newWebsite(origin))).status).toBe('stored');
    }
    expect(blockedDomain('127.1')).toBe('127.0.0.1');
    for (const domain of [
      'https://example.com',
      '*.example.com',
      'example.com/',
      'example.com:443',
      'x@y.com',
      'x..com',
      'x%2ecom',
    ])
      expect(() => blockedDomain(domain)).toThrow('INVALID_DOMAIN');
  });
  it('applies blocking to scoped grants as well, keeps owner management available, and isolates owners', async () => {
    const id = await imported();
    f.sql.prepare('INSERT INTO vault_blocked_domains VALUES(?,?)').run(other, 'example.com');
    expect((await listVaultAccounts(f.env, p)).accounts).toHaveLength(1);
    await request('/blocked-domains', { domain: 'example.com' });
    expect((await listVaultAccounts(f.env, p)).accounts).toEqual([]);
    await expect(executeVault(f.env, p, create())).rejects.toThrow('NOT_AUTHORIZED');
    const dashboard = (await (await request('')).json()) as {
      blockedDomains: string[];
      accounts: { id: string }[];
    };
    expect(dashboard.blockedDomains).toEqual(['example.com']);
    expect(dashboard.accounts.map((a) => a.id)).toContain(id);
    await request('/blocked-domains', { domain: 'example.com' }, 'DELETE');
    expect((await listVaultAccounts(f.env, p)).accounts).toHaveLength(1);
    expect(
      f.sql.prepare('SELECT * FROM vault_blocked_domains WHERE owner_id=?').all(other),
    ).toHaveLength(1);
  });
  it('delivers only same-origin credentials with a broad pairing and stops queued tickets after blocking', async () => {
    grantAll();
    const id = await imported(),
      extension = await pair(true);
    const status = await extension.send(await extension.sign('status'));
    expect(await status.json()).toMatchObject({ paired: true, allWebsites: true });
    const ticket = await executeVault(f.env, p, {
      operation: 'fill',
      serviceId,
      accountId: id,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(
      await (
        await extension.send(await extension.sign('requests', { origin: website }))
      ).json(),
    ).toMatchObject({ requests: [{ id: ticket.fillRequestId }] });
    const wrong = await extension.send(
      await extension.sign('fill', { origin: 'https://evil.example', accountId: id }),
    );
    expect(wrong.status).toBe(404);
    expect(await wrong.text()).not.toContain(secret);
    await request('/blocked-domains', { domain: 'example.com' });
    for (const action of ['accounts', 'requests', 'fill']) {
      const denied = await extension.send(
        await extension.sign(action, {
          origin: website,
          accountId: id,
          requestId: ticket.fillRequestId,
        }),
      );
      expect(denied.status).toBe(403);
      expect(await denied.text()).not.toContain(secret);
    }
    expect(
      f.sql
        .prepare('SELECT consumed_at FROM vault_fill_requests WHERE id=?')
        .get(ticket.fillRequestId)?.consumed_at,
    ).toBeNull();
    await request('/blocked-domains', { domain: 'example.com' }, 'DELETE');
    expect(
      (
        await extension.send(
          await extension.sign('fill', {
            origin: website,
            accountId: id,
            requestId: ticket.fillRequestId,
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await extension.send(
          await extension.sign('fill', {
            origin: website,
            accountId: id,
            requestId: ticket.fillRequestId,
          }),
        )
      ).status,
    ).toBe(409);
    expect(JSON.stringify(f.sql.prepare('SELECT * FROM vault_events').all())).not.toContain(
      secret,
    );
  });
  it('revokes broad operations and extension permissions without granting access to old pairings', async () => {
    grantAll();
    const extension = await pair(),
      created = await executeVault(f.env, p, newWebsite());
    expect(
      (
        await extension.send(
          await extension.sign('fill', {
            origin: 'https://new.example.org',
            accountId: created.accountId,
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (await request(`/extensions/${extension.pairingId}`, { allWebsites: true }, 'PATCH'))
        .status,
    ).toBe(200);
    expect(
      (
        await extension.send(
          await extension.sign('fill', {
            origin: 'https://new.example.org',
            accountId: created.accountId,
          }),
        )
      ).status,
    ).toBe(200);
    await request(`/extensions/${extension.pairingId}`, { allWebsites: false }, 'PATCH');
    expect(
      (
        await extension.send(
          await extension.sign('fill', {
            origin: 'https://new.example.org',
            accountId: created.accountId,
          }),
        )
      ).status,
    ).toBe(403);
    await request(
      '/permissions',
      { connectionId, serviceId: '*', operation: 'create' },
      'DELETE',
    );
    await expect(executeVault(f.env, p, newWebsite())).rejects.toThrow('NOT_AUTHORIZED');
  });
  it('creates a credential by origin through the MCP schema without exposing any secret', async () => {
    grantAll();
    const { operation: _, ...input } = newWebsite();
    const response = await handleVaultMcp(
      new Request(`${machine}/vault/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'vault_create_credential', arguments: input },
        }),
      }),
      f.env,
      ctx,
      p,
    );
    const output = await response.text();
    expect(output).toContain('stored');
    expect(output).toContain('serviceId');
    const row = f.sql.prepare('SELECT * FROM vault_accounts').get()!;
    const credential = await decryptCredential(
      f.env,
      owner,
      String(row.id),
      String(row.service_id),
      1,
      String(row.ciphertext),
    );
    expect(output).not.toContain(credential.password);
    expect(JSON.stringify(f.sql.prepare('SELECT * FROM vault_events').all())).not.toContain(
      credential.password,
    );
  });
});

describe('password policies, vault_reset_password, and owner set password', () => {
  async function mcpCall(name: string, args: Record<string, unknown>, principal = p) {
    const response = await handleVaultMcp(
      new Request(`${machine}/vault/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      }),
      f.env,
      ctx,
      principal,
    );
    const text = await response.text();
    const rpc = JSON.parse(text) as {
      result?: { content?: { text: string }[]; isError?: boolean };
    };
    const payload = JSON.parse(rpc.result!.content![0]!.text) as Record<string, unknown>;
    return { text, payload, isError: !!rpc.result?.isError };
  }

  it('defaults to 32-character historical password with no policy row, and honors maxLength on create and subsequent rotate', async () => {
    const defaultRes = await mcpCall('vault_create_credential', {
      serviceId,
      label: 'default-login',
      username: 'user-default',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(defaultRes.isError).toBe(false);
    expect(defaultRes.payload.passwordLength).toBe(32);
    expect(f.sql.prepare('SELECT * FROM vault_password_policies').all()).toEqual([]);

    const capped = await mcpCall('vault_create_credential', {
      serviceId,
      label: 'capped-login',
      username: 'user-capped',
      maxLength: 25,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(capped.isError).toBe(false);
    expect(capped.payload.status).toBe('stored');
    expect(capped.payload.passwordLength).toBe(25);
    const accountId = String(capped.payload.accountId);
    const row = f.sql.prepare('SELECT * FROM vault_accounts WHERE id=?').get(accountId)!;
    const createdCred = await decryptCredential(
      f.env,
      owner,
      accountId,
      serviceId,
      1,
      String(row.ciphertext),
    );
    expect(createdCred.password).toHaveLength(25);
    expect(capped.text).not.toContain(createdCred.password);
    expect(
      f.sql.prepare('SELECT policy FROM vault_password_policies WHERE service_id=?').get(serviceId),
    ).toBeTruthy();

    const rotateKey = crypto.randomUUID();
    const firstRotate = await mcpCall('vault_rotate_password', {
      serviceId,
      accountId,
      idempotencyKey: rotateKey,
    });
    expect(firstRotate.payload.status).toBe('approval_required');
    expect(
      (await request(`/requests/${firstRotate.payload.requestId}`, { approve: true })).status,
    ).toBe(200);
    const secondRotate = await mcpCall('vault_rotate_password', {
      serviceId,
      accountId,
      idempotencyKey: rotateKey,
    });
    expect(secondRotate.isError).toBe(false);
    expect(secondRotate.payload.status).toBe('rotation_pending');
    expect(secondRotate.payload.passwordLength).toBe(25);
    const afterRotate = f.sql.prepare('SELECT * FROM vault_accounts WHERE id=?').get(accountId)!;
    expect(
      (await decryptCredential(f.env, owner, accountId, serviceId, 1, String(afterRotate.ciphertext)))
        .password,
    ).toBe(createdCred.password);
    const pendingCred = await decryptCredential(
      f.env,
      owner,
      accountId,
      serviceId,
      2,
      String(afterRotate.pending_ciphertext),
    );
    expect(pendingCred.password).toHaveLength(25);
    expect(pendingCred.password).not.toBe(createdCred.password);
    expect(secondRotate.text).not.toContain(pendingCred.password);
  });

  it('requires explicit reset grant for vault_reset_password and stores supplied or generated passwords without leaking plaintext', async () => {
    const id = await imported();
    const denied = await mcpCall('vault_reset_password', {
      serviceId,
      accountId: id,
      password: 'SiteResetPassword!234',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(denied.isError).toBe(true);
    expect(denied.payload.code).toBe('NOT_AUTHORIZED');

    f.sql
      .prepare('INSERT INTO vault_permissions VALUES(?,?,?)')
      .run(connectionId, serviceId, 'reset');

    const supplied = 'SiteChosenReset!9876';
    const resetRes = await mcpCall('vault_reset_password', {
      serviceId,
      accountId: id,
      password: supplied,
      maxLength: 25,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(resetRes.isError).toBe(false);
    expect(resetRes.payload.status).toBe('stored');
    expect(resetRes.payload.source).toBe('supplied');
    expect(resetRes.payload.passwordLength).toBe(supplied.length);
    expect(resetRes.text).not.toContain(supplied);
    expect(JSON.stringify(f.sql.prepare('SELECT * FROM vault_events').all())).not.toContain(
      supplied,
    );
    expect(JSON.stringify(f.sql.prepare('SELECT * FROM vault_requests').all())).not.toContain(
      supplied,
    );

    const extension = await pair();
    const fill = await extension.send(
      await extension.sign('fill', { origin: website, accountId: id }),
    );
    expect(fill.status).toBe(200);
    expect(await fill.json()).toEqual({
      username: 'test-user',
      password: supplied,
      email: 'test@example.com',
    });

    const generatedRes = await mcpCall('vault_reset_password', {
      serviceId,
      accountId: id,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(generatedRes.isError).toBe(false);
    expect(generatedRes.payload.source).toBe('generated');
    expect(generatedRes.payload.passwordLength).toBe(25);
    const fillAfterGen = await extension.send(
      await extension.sign('fill', { origin: website, accountId: id }),
    );
    const filled = (await fillAfterGen.json()) as { password: string };
    expect(filled.password).toHaveLength(25);
    expect(generatedRes.text).not.toContain(filled.password);
  });

  it('lets only the owner set a password directly via dashboard API and validates confirmation', async () => {
    const id = await imported();
    const mismatch = await request(`/accounts/${id}/password`, {
      password: 'OwnerChosen!9876',
      confirm: 'Different!9876',
    });
    expect(mismatch.status).toBe(400);
    const untouched = f.sql.prepare('SELECT * FROM vault_accounts WHERE id=?').get(id)!;
    expect(
      (await decryptCredential(f.env, owner, id, serviceId, 1, String(untouched.ciphertext)))
        .password,
    ).toBe(secret);

    const ownerSecret = 'OwnerChosen!2468';
    const ok = await request(`/accounts/${id}/password`, {
      password: ownerSecret,
      confirm: ownerSecret,
    });
    expect(ok.status).toBe(200);
    const okText = await ok.text();
    expect(okText).not.toContain(ownerSecret);
    expect(JSON.stringify(f.sql.prepare('SELECT * FROM vault_events').all())).not.toContain(
      ownerSecret,
    );

    const extension = await pair();
    const fill = await extension.send(
      await extension.sign('fill', { origin: website, accountId: id }),
    );
    expect(fill.status).toBe(200);
    expect((await fill.json()) as Record<string, unknown>).toMatchObject({
      username: 'test-user',
      password: ownerSecret,
    });

    const otherAccountId = crypto.randomUUID();
    const otherCipher = await encryptCredential(f.env, other, otherAccountId, otherService, 1, {
      username: 'other-user',
      password: 'OtherUserSecret!1234',
    });
    f.sql
      .prepare('INSERT INTO vault_accounts(id,owner_id,service_id,label,ciphertext) VALUES(?,?,?,?,?)')
      .run(otherAccountId, other, otherService, 'other-login', otherCipher);
    const crossUser = await request(`/accounts/${otherAccountId}/password`, {
      password: 'HackedPassword!1234',
      confirm: 'HackedPassword!1234',
    });
    expect(crossUser.status).toBe(404);
  });
});
