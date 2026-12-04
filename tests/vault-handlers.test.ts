import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchApi } from '../worker/src/index';
import { openVaultSecret } from '../worker/src/vault/crypto';
import { handleVaultRequest } from '../worker/src/vault/routes';
import { dispatchVaultTool } from '../worker/src/vault/mcp';
import {
  LEGACY_ALPHABET,
  passwordSatisfiesPolicy,
  resolvePasswordPolicy,
} from '../worker/src/vault/password';
import {
  commitPending,
  createCredential,
  decideApproval,
  resetPassword,
  rotatePassword,
  setOwnerPassword,
  type VaultActor,
  type VaultScope,
} from '../worker/src/vault/service';
import { decidePairing } from '../worker/src/vault/extension';
import { setup } from './helpers';
import type { Env, Principal } from '../worker/src/model';

const owner = 'owner@example.net';
const key = '33333333-3333-4333-8333-333333333333';

function vaultFixture() {
  const fixture = setup();
  fixture.sql.exec(readFileSync('migrations/0013_vault_password_policy.sql', 'utf8'));
  fixture.sql.exec(readFileSync('migrations/0014_vault_credentials.sql', 'utf8'));
  const env = fixture.env as Env;
  env.CONFIG_ENCRYPTION_KEY = Buffer.from(new Uint8Array(32).fill(9)).toString('base64');
  env.VAULT_HOST = 'vault.example.com';
  return { ...fixture, env };
}

function actor(
  scopes: VaultScope[] = ['list', 'create', 'use', 'rotate', 'delete', 'reset'],
  allWebsites = true,
): VaultActor {
  return {
    actor: 'vault:test',
    ownerId: owner,
    connectionId: '22222222-2222-4222-8222-222222222222',
    scopes,
    allWebsites,
    serviceIds: [],
  };
}

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const logs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
});

function spyLogs() {
  logs.length = 0;
  for (const method of ['log', 'info', 'warn', 'error'] as const)
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
}

function extensionCanonical(value: unknown): string {
  return Array.isArray(value)
    ? `[${value.map((item) => extensionCanonical(item)).join(',')}]`
    : value && typeof value === 'object'
      ? `{${Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => `${JSON.stringify(key)}:${extensionCanonical(item)}`)
          .join(',')}}`
      : JSON.stringify(value);
}

async function secret(env: Env, accountId: string) {
  const stored = (await vaultDb(
    env,
    'SELECT ciphertext AS value FROM vault_accounts WHERE id=?',
    accountId,
  )) as { value: string } | null;
  if (!stored?.value) return null;
  return openVaultSecret(env, accountId, stored.value);
}

function vaultDb(env: Env, query: string, ...params: unknown[]) {
  return env.DB.prepare(query)
    .bind(...params)
    .first();
}

describe('vault credential handlers', () => {
  it('keeps the historical 32-character password when no policy is given', async () => {
    const { env, close } = vaultFixture();
    spyLogs();
    const created = await createCredential(env, actor(), {
      origin: 'https://jobs.example',
      label: 'ada',
      username: 'ada@example.net',
      idempotencyKey: key,
    });
    expect(created).toMatchObject({
      status: 'stored',
      passwordLength: 32,
      origin: 'https://jobs.example',
    });
    const password = await secret(env, created.accountId as string);
    expect(password).toHaveLength(32);
    expect([...(password ?? '')].every((char) => LEGACY_ALPHABET.includes(char))).toBe(true);
    expect(JSON.stringify(created)).not.toContain(password);
    expect(logs.join('\n')).not.toContain(password!);
    const policy = await vaultDb(
      env,
      'SELECT policy FROM vault_password_policies WHERE service_id=?',
      created.serviceId,
    );
    expect(policy).toBeNull();
    const again = await createCredential(env, actor(), {
      origin: 'https://jobs.example',
      label: 'ada',
      username: 'ada@example.net',
      idempotencyKey: key,
    });
    expect(again).toMatchObject({ accountId: created.accountId });
    const count = await vaultDb(env, 'SELECT COUNT(*) AS count FROM vault_accounts');
    expect(count).toMatchObject({ count: 1 });
    close();
  });

  it('applies maxLength on create and rotate, including the top-level shorthand', async () => {
    const { env, close } = vaultFixture();
    const created = await dispatchVaultTool(env, actor(), 'vault_create_credential', {
      origin: 'https://career17.sapsf.com',
      label: 'scotia',
      username: 'ada@example.net',
      idempotencyKey: key,
      maxLength: 25,
      minLength: 8,
      passwordPolicy: { require: ['upper', 'lower', 'digit'] },
    });
    expect(created).toMatchObject({ status: 'stored', passwordLength: 25 });
    const accountId = (created as { accountId: string }).accountId;
    const serviceId = (created as { serviceId: string }).serviceId;
    const password = await secret(env, accountId);
    const policy = resolvePasswordPolicy({
      minLength: 8,
      maxLength: 25,
      require: ['upper', 'lower', 'digit'],
    }).policy;
    expect(passwordSatisfiesPolicy(password!, policy)).toBe(true);
    expect(JSON.stringify(created)).not.toContain(password);
    const rotateKey = '44444444-4444-4444-8444-444444444444';
    const waiting = await rotatePassword(env, actor(), {
      serviceId,
      accountId,
      idempotencyKey: rotateKey,
    });
    expect(waiting).toMatchObject({ status: 'approval_required' });
    const before = await vaultDb(
      env,
      'SELECT ciphertext, pending_ciphertext FROM vault_accounts WHERE id=?',
      accountId,
    );
    expect(before).toMatchObject({ pending_ciphertext: null });
    await decideApproval(
      env,
      { actor: owner, userId: owner, scopes: ['read', 'send'] },
      (waiting as { approvalId: string }).approvalId,
      'approve',
    );
    const pending = await rotatePassword(env, actor(), {
      serviceId,
      accountId,
      idempotencyKey: rotateKey,
    });
    expect(pending).toMatchObject({ status: 'pending', passwordLength: 25 });
    const during = (await vaultDb(
      env,
      'SELECT ciphertext, pending_ciphertext FROM vault_accounts WHERE id=?',
      accountId,
    )) as { ciphertext: string; pending_ciphertext: string };
    expect(during.ciphertext).toBe((before as { ciphertext: string }).ciphertext);
    const replacement = await openVaultSecret(env, accountId, during.pending_ciphertext);
    expect(replacement).toHaveLength(25);
    expect(JSON.stringify(pending)).not.toContain(replacement);
    await commitPending(env, { actor: owner, userId: owner, scopes: ['read', 'send'] }, accountId);
    const current = await secret(env, accountId);
    expect(current).toBe(replacement);
    await expect(
      dispatchVaultTool(env, actor(), 'vault_create_credential', {
        origin: 'https://career17.sapsf.com',
        label: 'other',
        username: 'ada@example.net',
        idempotencyKey: key,
        maxLength: 14,
      }),
    ).rejects.toThrow(/different request/);
    close();
  });

  it('stores a reset password without returning it and requires the reset grant', async () => {
    const { env, close } = vaultFixture();
    spyLogs();
    const supplied = 'Portal^14ab';
    const created = await createCredential(env, actor(), {
      origin: 'https://njoyn.example',
      label: 'njoyn',
      username: 'ada@example.net',
      idempotencyKey: key,
      maxLength: 25,
    });
    await expect(
      resetPassword(
        env,
        actor(['create']),
        {
          serviceId: created.serviceId as string,
          accountId: created.accountId as string,
          idempotencyKey: '55555555-5555-4555-8555-555555555555',
        },
        supplied,
      ),
    ).rejects.toThrow(/reset access/);
    const reset = await dispatchVaultTool(env, actor(), 'vault_reset_password', {
      serviceId: created.serviceId,
      accountId: created.accountId,
      idempotencyKey: '55555555-5555-4555-8555-555555555555',
      password: supplied,
      maxLength: 25,
    });
    expect(reset).toMatchObject({
      status: 'stored',
      source: 'supplied',
      passwordLength: supplied.length,
    });
    expect(JSON.stringify(reset)).not.toContain(supplied);
    expect(await secret(env, created.accountId as string)).toBe(supplied);
    const audit = await vaultDb(
      env,
      "SELECT detail FROM audit_events WHERE action='vault.password_reset'",
    );
    expect(JSON.stringify(audit)).not.toContain(supplied);
    expect(logs.join('\n')).not.toContain(supplied);
    const generated = await resetPassword(env, actor(), {
      serviceId: created.serviceId as string,
      accountId: created.accountId as string,
      idempotencyKey: '66666666-6666-4666-8666-666666666666',
      maxLength: 14,
    });
    expect(generated).toMatchObject({ source: 'generated', passwordLength: 14 });
    const next = await secret(env, created.accountId as string);
    expect(next).toHaveLength(14);
    expect(JSON.stringify(generated)).not.toContain(next);
    await expect(
      dispatchVaultTool(env, actor(), 'vault_reset_password', {
        serviceId: created.serviceId,
        accountId: created.accountId,
        idempotencyKey: '77777777-7777-4777-8777-777777777777',
        password: 'bad pass',
      }),
    ).rejects.toThrow(/Password is invalid/);
    close();
  });

  it('lets only the owning session replace a password, with a confirm field and no echo', async () => {
    const { env, close } = vaultFixture();
    const who = actor();
    who.ownerId = 'local-development';
    const created = await createCredential(env, who, {
      origin: 'https://workday.example',
      label: 'workday',
      username: 'ada@example.net',
      idempotencyKey: key,
    });
    const accountId = created.accountId as string;
    const before = await secret(env, accountId);
    const principal: Principal = {
      actor: 'local-development',
      userId: 'local-development',
      scopes: ['read', 'send'],
    };
    await expect(
      setOwnerPassword(env, principal, accountId, 'Correct-Horse-9', 'Correct-Horse-8'),
    ).rejects.toThrow(/do not match/);
    expect(await secret(env, accountId)).toBe(before);
    const response = await fetchApi(
      new Request(`http://localhost/api/vault/accounts/${accountId}/password`, {
        method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'Correct-Horse-9', confirm: 'Correct-Horse-9' }),
      }),
      env,
      ctx,
    );
    expect(response?.status).toBe(200);
    const body = await response!.json();
    expect(body).toEqual({ ok: true, accountId });
    expect(JSON.stringify(body)).not.toContain('Correct-Horse-9');
    expect(await secret(env, accountId)).toBe('Correct-Horse-9');
    const audit = (await vaultDb(
      env,
      "SELECT detail FROM audit_events WHERE action='vault.password_set'",
    )) as { detail: string };
    expect(audit.detail).not.toContain('Correct-Horse-9');
    expect(JSON.parse(audit.detail)).toMatchObject({ source: 'owner', length: 15, accountId });
    const dashboard = await fetchApi(
      new Request('http://localhost/api/vault', { headers: { origin: 'http://localhost' } }),
      env,
      ctx,
    );
    expect(dashboard?.status).toBe(200);
    const page = (await dashboard!.json()) as {
      accounts: {
        accountId: string;
        username: string;
        hasPassword: boolean;
        hasPending: boolean;
      }[];
    };
    expect(JSON.stringify(page)).not.toContain('Correct-Horse-9');
    expect(page.accounts).toEqual([
      expect.objectContaining({
        accountId,
        username: 'ada@example.net',
        hasPassword: true,
        hasPending: false,
      }),
    ]);
    const stranger = await fetchApi(
      new Request(`http://localhost/api/vault/accounts/${accountId}/password`, {
        method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'Correct-Horse-9', confirm: 'Correct-Horse-9' }),
      }),
      { ...env, LOCAL_DEV: 'true' },
      ctx,
    );
    expect(stranger?.status).toBe(200);
    await expect(
      setOwnerPassword(
        env,
        { actor: 'other@example.net', userId: 'other@example.net', scopes: ['read', 'send'] },
        accountId,
        'Correct-Horse-9',
        'Correct-Horse-9',
      ),
    ).rejects.toThrow(/Not found/);
    close();
  });

  it('releases a password only through a signed extension fill', async () => {
    const { env, close } = vaultFixture();
    const created = await createCredential(env, actor(), {
      origin: 'https://portal.example',
      label: 'portal',
      username: 'ada',
      idempotencyKey: key,
      maxLength: 20,
    });
    const listed = await dispatchVaultTool(env, actor(), 'vault_list_accounts', {});
    expect(JSON.stringify(listed)).not.toContain(await secret(env, created.accountId as string));
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ]);
    const publicKey = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const registered = await handleVaultRequest(
      new Request('https://vault.example.com/vault/extension/register', {
        method: 'POST',
        body: JSON.stringify({
          publicKey,
          ownerEmail: owner,
          deviceName: 'Test browser',
        }),
      }),
      env,
      ctx,
    );
    expect(registered?.status).toBe(200);
    const pairing = (await registered!.json()) as { pairingId: string; fingerprint: string };
    expect(pairing.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    await decidePairing(
      env,
      { actor: owner, userId: owner, scopes: ['read', 'send'] },
      pairing.pairingId,
      'approve',
      true,
    );
    const password = (await secret(env, created.accountId as string))!;
    async function fill(nonce: string) {
      const message = {
        pairingId: pairing.pairingId,
        nonce,
        time: Date.now(),
        action: 'fill',
        origin: 'https://portal.example',
        accountId: created.accountId,
        candidate: 'current',
      };
      const signature = btoa(
        String.fromCharCode(
          ...new Uint8Array(
            await crypto.subtle.sign(
              { name: 'ECDSA', hash: 'SHA-256' },
              pair.privateKey,
              new TextEncoder().encode(extensionCanonical(message)),
            ),
          ),
        ),
      );
      return handleVaultRequest(
        new Request('https://vault.example.com/vault/extension', {
          method: 'POST',
          body: JSON.stringify({ ...message, signature }),
        }),
        env,
        ctx,
      );
    }
    const filled = await fill(crypto.randomUUID());
    expect(filled?.status).toBe(200);
    const released = (await filled!.json()) as { password?: string; username?: string };
    expect(released.password).toBe(password);
    expect(released.username).toBe('ada');
    const replay = await fill('99999999-9999-4999-8999-999999999999');
    const again = await fill('99999999-9999-4999-8999-999999999999');
    expect(replay?.status).toBe(200);
    const replayed = (await again!.json()) as { error?: string; password?: string };
    expect(replayed).toMatchObject({ error: 'NONCE_REUSED' });
    expect(JSON.stringify(replayed)).not.toContain(password);
    const queued = await dispatchVaultTool(env, actor(), 'vault_request_fill', {
      serviceId: created.serviceId,
      accountId: created.accountId,
      idempotencyKey: '88888888-8888-4888-8888-888888888888',
      mode: 'login',
    });
    expect(JSON.stringify(queued)).not.toContain(password);
    close();
  });
});
