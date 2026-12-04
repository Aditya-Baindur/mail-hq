import { z } from 'zod';
import {
  PASSWORD_MAX,
  PASSWORD_MIN,
  PasswordPolicyError,
  parseStoredPasswordPolicy,
  redactVaultResult,
  resolvePasswordPolicy,
  sealVaultPassword,
  upsertPasswordPolicy,
  openVaultPassword,
  type PasswordPolicyInput,
  type ResolvedPasswordPolicy,
} from './password';
import { canonical } from './canonical';
import { macSecret, openVaultSecret, sealVaultSecret } from './crypto';
import { AppError, audit, hash, now, rateLimit, uid, type Env, type Principal } from '../model';

export const VAULT_SCOPES = ['list', 'create', 'use', 'rotate', 'delete', 'reset'] as const;
export type VaultScope = (typeof VAULT_SCOPES)[number];

export type VaultActor = {
  actor: string;
  ownerId: string;
  connectionId: string;
  scopes: VaultScope[];
  allWebsites: boolean;
  serviceIds: string[];
};

export type PolicyFields = {
  passwordPolicy?: PasswordPolicyInput;
  minLength?: number;
  maxLength?: number;
};

type ServiceRow = {
  id: string;
  origin: string;
  label: string;
  password_length: number;
  blocked: number;
  password_policy: string | null;
};

type AccountRow = ServiceRow & {
  account_id: string;
  service_id: string;
  username: string;
  email: string | null;
  account_label: string;
  ciphertext: string;
  pending_ciphertext: string | null;
};

const labelSchema = z.string().regex(/^[a-z][a-z0-9-]{1,47}$/);
const originSchema = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.origin === value;
    } catch {
      return false;
    }
  }, 'origin must be an exact https origin');

export function policyInputOf(input: PolicyFields): PasswordPolicyInput | undefined {
  if (input.passwordPolicy == null && input.minLength == null && input.maxLength == null)
    return undefined;
  return {
    ...(input.passwordPolicy ?? {}),
    ...(input.minLength != null ? { minLength: input.minLength } : {}),
    ...(input.maxLength != null ? { maxLength: input.maxLength } : {}),
  };
}

function sameSecret(left: string, right: string) {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function assertSupplied(password: string, bounds: { min: number; max: number }) {
  const chars = [...password];
  if (
    password.length < bounds.min ||
    password.length > bounds.max ||
    chars.some((char) => /\s/u.test(char) || /[\u0000-\u001f\u007f]/u.test(char))
  )
    throw new AppError(400, 'Password is invalid');
}

function appError(error: unknown): never {
  if (error instanceof PasswordPolicyError) throw new AppError(400, error.message);
  throw error;
}

function assertScope(actor: VaultActor, scope: VaultScope) {
  if (!actor.scopes.includes(scope))
    throw new AppError(403, `This connection does not have ${scope} access.`);
}

function assertServiceGrant(actor: VaultActor, serviceId: string) {
  if (actor.allWebsites || actor.serviceIds.includes(serviceId)) return;
  throw new AppError(404, 'Not found');
}

async function fingerprint(env: Env, tool: string, input: unknown, password?: string) {
  const body =
    password === undefined
      ? { tool, input }
      : { tool, input, passwordMac: await macSecret(env, 'vault-idempotency', password) };
  return hash(canonical(body));
}

async function replay(env: Env, connectionId: string, key: string, digest: string) {
  const row = await env.DB.prepare(
    'SELECT action_hash, result FROM vault_actions WHERE connection_id=? AND idempotency_key=?',
  )
    .bind(connectionId, key)
    .first<{ action_hash: string; result: string }>();
  if (!row) return null;
  if (row.action_hash !== digest)
    throw new AppError(409, 'This idempotency key was already used for a different request.');
  return redactVaultResult(JSON.parse(row.result) as Record<string, unknown>);
}

function actionInsert(
  env: Env,
  connectionId: string,
  key: string,
  digest: string,
  result: Record<string, unknown>,
) {
  const safe = redactVaultResult(result);
  return {
    safe,
    statement: env.DB.prepare(
      'INSERT INTO vault_actions(connection_id, idempotency_key, action_hash, result) VALUES(?,?,?,?)',
    ).bind(connectionId, key, digest, JSON.stringify(safe)),
  };
}

const serviceSelect = `SELECT s.id, s.origin, s.label, s.password_length, s.blocked, p.policy AS password_policy
  FROM vault_services s LEFT JOIN vault_password_policies p ON p.service_id=s.id`;

async function serviceById(env: Env, ownerId: string, serviceId: string) {
  const row = await env.DB.prepare(`${serviceSelect} WHERE s.id=? AND s.owner_id=?`)
    .bind(serviceId, ownerId)
    .first<ServiceRow>();
  if (!row || row.blocked) throw new AppError(404, 'Not found');
  return row;
}

async function accountById(env: Env, ownerId: string, accountId: string) {
  const row = await env.DB.prepare(
    `SELECT a.id AS account_id, a.service_id, a.label AS account_label, a.username, a.email, a.ciphertext, a.pending_ciphertext,
            s.id, s.origin, s.label, s.password_length, s.blocked, p.policy AS password_policy
     FROM vault_accounts a
     JOIN vault_services s ON s.id=a.service_id
     LEFT JOIN vault_password_policies p ON p.service_id=s.id
     WHERE a.id=? AND a.owner_id=?`,
  )
    .bind(accountId, ownerId)
    .first<AccountRow>();
  if (!row || row.blocked) throw new AppError(404, 'Not found');
  return row;
}

function servicePassword(row: { password_length: number; password_policy: string | null }) {
  return { password_length: row.password_length, password_policy: row.password_policy };
}

function policyStatements(
  serviceId: string,
  opened: { policy: ResolvedPasswordPolicy; persist: boolean; legacyPasswordLength: number | null },
) {
  const statements: { sql: string; params: readonly unknown[] }[] = [];
  if (opened.persist) {
    const write = upsertPasswordPolicy(serviceId, opened.policy);
    statements.push({ sql: write.sql, params: write.params });
  }
  if (opened.legacyPasswordLength != null) {
    statements.push({
      sql: 'UPDATE vault_services SET password_length=? WHERE id=?',
      params: [opened.legacyPasswordLength, serviceId],
    });
  }
  return statements;
}

function serviceLabel(origin: string) {
  const host = new URL(origin).hostname
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return labelSchema.safeParse(host).success ? host : 'website';
}

async function ensureService(
  env: Env,
  actor: VaultActor,
  input: { serviceId?: string; origin?: string },
) {
  if (input.serviceId && input.origin)
    throw new AppError(400, 'Pass serviceId or origin, not both.');
  if (input.serviceId) {
    if (!z.string().uuid().safeParse(input.serviceId).success)
      throw new AppError(400, 'Invalid service');
    assertServiceGrant(actor, input.serviceId);
    return serviceById(env, actor.ownerId, input.serviceId);
  }
  const origin = originSchema.safeParse(input.origin);
  if (!origin.success) throw new AppError(400, 'origin must be an exact https origin');
  const existing = await env.DB.prepare(`${serviceSelect} WHERE s.owner_id=? AND s.origin=?`)
    .bind(actor.ownerId, origin.data)
    .first<ServiceRow>();
  if (existing) {
    if (existing.blocked) throw new AppError(404, 'Not found');
    assertServiceGrant(actor, existing.id);
    return existing;
  }
  if (!actor.allWebsites)
    throw new AppError(
      403,
      'This connection cannot add websites. Approve all-websites create access.',
    );
  const id = uid();
  await env.DB.prepare('INSERT INTO vault_services(id, owner_id, origin, label) VALUES(?,?,?,?)')
    .bind(id, actor.ownerId, origin.data, serviceLabel(origin.data))
    .run();
  return serviceById(env, actor.ownerId, id);
}

async function approval(
  env: Env,
  actor: VaultActor,
  accountId: string,
  idempotencyKey: string,
  kind: 'rotate' | 'delete',
) {
  const existing = await env.DB.prepare(
    'SELECT id, status FROM vault_approvals WHERE connection_id=? AND idempotency_key=? AND kind=?',
  )
    .bind(actor.connectionId, idempotencyKey, kind)
    .first<{ id: string; status: string }>();
  if (existing) return existing;
  const id = uid();
  await env.DB.prepare(
    `INSERT INTO vault_approvals(id, owner_id, connection_id, idempotency_key, account_id, kind, status)
     VALUES(?,?,?,?,?,?, 'pending')`,
  )
    .bind(id, actor.ownerId, actor.connectionId, idempotencyKey, accountId, kind)
    .run();
  await audit(env, actor.actor, 'vault.approval_requested', undefined, {
    approvalId: id,
    accountId,
    kind,
  });
  return { id, status: 'pending' };
}

export async function createCredential(
  env: Env,
  actor: VaultActor,
  input: {
    serviceId?: string;
    origin?: string;
    label: string;
    username: string;
    email?: string;
    idempotencyKey: string;
  } & PolicyFields,
) {
  assertScope(actor, 'create');
  await rateLimit(env, `vault:${actor.connectionId}:create`, 30);
  const digest = await fingerprint(env, 'vault_create_credential', {
    serviceId: input.serviceId ?? null,
    origin: input.origin ?? null,
    label: input.label,
    username: input.username,
    email: input.email ?? null,
    policy: policyInputOf(input) ?? null,
  });
  const cached = await replay(env, actor.connectionId, input.idempotencyKey, digest);
  if (cached) return cached;
  try {
    const service = await ensureService(env, actor, input);
    const accountId = uid();
    const opened = await openVaultPassword({
      passwordPolicy: policyInputOf(input),
      service: servicePassword(service),
      encrypt: (password) => sealVaultSecret(env, accountId, password),
    });
    const email = input.email?.trim() ? input.email.trim() : null;
    const result = {
      status: 'stored',
      accountId,
      serviceId: service.id,
      origin: service.origin,
      label: input.label,
      username: input.username,
      passwordLength: opened.policy.length,
    };
    const action = actionInsert(env, actor.connectionId, input.idempotencyKey, digest, result);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO vault_accounts(id, service_id, owner_id, label, username, email, ciphertext)
         VALUES(?,?,?,?,?,?,?)`,
      ).bind(
        accountId,
        service.id,
        actor.ownerId,
        input.label,
        input.username,
        email,
        opened.ciphertext,
      ),
      ...policyStatements(service.id, opened).map((statement) =>
        env.DB.prepare(statement.sql).bind(...statement.params),
      ),
      action.statement,
    ]);
    await audit(env, actor.actor, 'vault.credential_created', undefined, {
      accountId,
      serviceId: service.id,
      source: 'create',
      length: opened.policy.length,
    });
    return action.safe;
  } catch (error) {
    appError(error);
  }
}

export async function rotatePassword(
  env: Env,
  actor: VaultActor,
  input: { serviceId: string; accountId: string; idempotencyKey: string } & PolicyFields,
) {
  assertScope(actor, 'rotate');
  await rateLimit(env, `vault:${actor.connectionId}:rotate`, 30);
  const digest = await fingerprint(env, 'vault_rotate_password', {
    serviceId: input.serviceId,
    accountId: input.accountId,
    policy: policyInputOf(input) ?? null,
  });
  const cached = await replay(env, actor.connectionId, input.idempotencyKey, digest);
  if (cached) return cached;
  const account = await accountById(env, actor.ownerId, input.accountId);
  if (account.service_id !== input.serviceId) throw new AppError(404, 'Not found');
  assertServiceGrant(actor, account.service_id);
  const gate = await approval(env, actor, account.account_id, input.idempotencyKey, 'rotate');
  if (gate.status === 'pending')
    return {
      status: 'approval_required',
      approvalId: gate.id,
      accountId: account.account_id,
      serviceId: account.service_id,
    };
  if (gate.status === 'denied')
    return { status: 'denied', accountId: account.account_id, serviceId: account.service_id };
  if (gate.status === 'done')
    throw new AppError(409, 'This idempotency key was already used for a different request.');
  try {
    const opened = await openVaultPassword({
      passwordPolicy: policyInputOf(input),
      service: servicePassword(account),
      encrypt: (password) => sealVaultSecret(env, account.account_id, password),
    });
    const result = {
      status: 'pending',
      accountId: account.account_id,
      serviceId: account.service_id,
      passwordLength: opened.policy.length,
    };
    const action = actionInsert(env, actor.connectionId, input.idempotencyKey, digest, result);
    await env.DB.batch([
      env.DB.prepare(
        'UPDATE vault_accounts SET pending_ciphertext=?, updated_at=? WHERE id=? AND owner_id=?',
      ).bind(opened.ciphertext, now(), account.account_id, actor.ownerId),
      env.DB.prepare(`UPDATE vault_approvals SET status='done' WHERE id=?`).bind(gate.id),
      ...policyStatements(account.service_id, opened).map((statement) =>
        env.DB.prepare(statement.sql).bind(...statement.params),
      ),
      action.statement,
    ]);
    await audit(env, actor.actor, 'vault.password_rotated', undefined, {
      accountId: account.account_id,
      serviceId: account.service_id,
      source: 'rotate',
      length: opened.policy.length,
      pending: true,
    });
    return action.safe;
  } catch (error) {
    appError(error);
  }
}

export async function resetPassword(
  env: Env,
  actor: VaultActor,
  input: { serviceId: string; accountId: string; idempotencyKey: string } & PolicyFields,
  password?: string,
) {
  assertScope(actor, 'reset');
  await rateLimit(env, `vault:${actor.connectionId}:reset`, 30);
  const digest = await fingerprint(
    env,
    'vault_reset_password',
    {
      serviceId: input.serviceId,
      accountId: input.accountId,
      policy: policyInputOf(input) ?? null,
      supplied: password != null,
    },
    password,
  );
  const cached = await replay(env, actor.connectionId, input.idempotencyKey, digest);
  if (cached) return cached;
  const account = await accountById(env, actor.ownerId, input.accountId);
  if (account.service_id !== input.serviceId) throw new AppError(404, 'Not found');
  assertServiceGrant(actor, account.service_id);
  try {
    const requested = policyInputOf(input);
    let ciphertext: string;
    let length: number;
    let source: 'reset-generated' | 'reset-supplied';
    let persisted: {
      policy: ResolvedPasswordPolicy;
      persist: boolean;
      legacyPasswordLength: number | null;
    } | null = null;
    if (password == null) {
      const opened = await openVaultPassword({
        passwordPolicy: requested,
        service: servicePassword(account),
        encrypt: (value) => sealVaultSecret(env, account.account_id, value),
      });
      ciphertext = opened.ciphertext;
      length = opened.policy.length;
      source = 'reset-generated';
      persisted = opened;
    } else {
      const resolved = requested
        ? resolvePasswordPolicy(requested, servicePassword(account))
        : null;
      assertSupplied(
        password,
        resolved
          ? { min: resolved.policy.minLength, max: resolved.policy.maxLength }
          : { min: PASSWORD_MIN, max: PASSWORD_MAX },
      );
      ciphertext = await sealVaultPassword(password, (value) =>
        sealVaultSecret(env, account.account_id, value),
      );
      length = password.length;
      source = 'reset-supplied';
      if (resolved) persisted = { ...resolved, legacyPasswordLength: null };
    }
    const result = {
      status: 'stored',
      accountId: account.account_id,
      serviceId: account.service_id,
      passwordLength: length,
      source: source === 'reset-generated' ? 'generated' : 'supplied',
    };
    const action = actionInsert(env, actor.connectionId, input.idempotencyKey, digest, result);
    await env.DB.batch([
      env.DB.prepare(
        'UPDATE vault_accounts SET ciphertext=?, pending_ciphertext=NULL, updated_at=? WHERE id=? AND owner_id=?',
      ).bind(ciphertext, now(), account.account_id, actor.ownerId),
      ...(persisted
        ? policyStatements(account.service_id, persisted).map((statement) =>
            env.DB.prepare(statement.sql).bind(...statement.params),
          )
        : []),
      action.statement,
    ]);
    await audit(env, actor.actor, 'vault.password_reset', undefined, {
      accountId: account.account_id,
      serviceId: account.service_id,
      source,
      length,
    });
    return action.safe;
  } catch (error) {
    appError(error);
  }
}

export async function deleteCredential(
  env: Env,
  actor: VaultActor,
  input: { serviceId: string; accountId: string; idempotencyKey: string },
) {
  assertScope(actor, 'delete');
  await rateLimit(env, `vault:${actor.connectionId}:delete`, 30);
  const digest = await fingerprint(env, 'vault_delete_account_credential', input);
  const cached = await replay(env, actor.connectionId, input.idempotencyKey, digest);
  if (cached) return cached;
  const account = await accountById(env, actor.ownerId, input.accountId);
  if (account.service_id !== input.serviceId) throw new AppError(404, 'Not found');
  assertServiceGrant(actor, account.service_id);
  const gate = await approval(env, actor, account.account_id, input.idempotencyKey, 'delete');
  if (gate.status === 'pending')
    return {
      status: 'approval_required',
      approvalId: gate.id,
      accountId: account.account_id,
      serviceId: account.service_id,
    };
  if (gate.status === 'denied')
    return { status: 'denied', accountId: account.account_id, serviceId: account.service_id };
  if (gate.status === 'done')
    throw new AppError(409, 'This idempotency key was already used for a different request.');
  const result = {
    status: 'deleted',
    accountId: account.account_id,
    serviceId: account.service_id,
  };
  const action = actionInsert(env, actor.connectionId, input.idempotencyKey, digest, result);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM vault_accounts WHERE id=? AND owner_id=?').bind(
      account.account_id,
      actor.ownerId,
    ),
    env.DB.prepare(`UPDATE vault_approvals SET status='done' WHERE id=?`).bind(gate.id),
    action.statement,
  ]);
  await audit(env, actor.actor, 'vault.credential_deleted', undefined, {
    accountId: account.account_id,
    serviceId: account.service_id,
  });
  return action.safe;
}

export async function requestFill(
  env: Env,
  actor: VaultActor,
  input: { serviceId: string; accountId: string; idempotencyKey: string; mode: 'login' | 'signup' },
) {
  assertScope(actor, 'use');
  await rateLimit(env, `vault:${actor.connectionId}:fill`, 60);
  const digest = await fingerprint(env, 'vault_request_fill', input);
  const cached = await replay(env, actor.connectionId, input.idempotencyKey, digest);
  if (cached) return cached;
  const account = await accountById(env, actor.ownerId, input.accountId);
  if (account.service_id !== input.serviceId) throw new AppError(404, 'Not found');
  assertServiceGrant(actor, account.service_id);
  const requestId = uid();
  const result = {
    status: 'queued',
    requestId,
    accountId: account.account_id,
    serviceId: account.service_id,
    mode: input.mode,
  };
  const action = actionInsert(env, actor.connectionId, input.idempotencyKey, digest, result);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO vault_fill_requests(id, owner_id, connection_id, account_id, origin, mode)
       VALUES(?,?,?,?,?,?)`,
    ).bind(
      requestId,
      actor.ownerId,
      actor.connectionId,
      account.account_id,
      account.origin,
      input.mode,
    ),
    action.statement,
  ]);
  await audit(env, actor.actor, 'vault.fill_queued', undefined, {
    requestId,
    accountId: account.account_id,
    mode: input.mode,
  });
  return action.safe;
}

export async function listAccounts(env: Env, actor: VaultActor) {
  assertScope(actor, 'list');
  await rateLimit(env, `vault:${actor.connectionId}:list`, 120);
  const rows = await env.DB.prepare(
    `SELECT a.id AS account_id, a.service_id, a.label AS account_label, a.username, a.email,
            a.pending_ciphertext IS NOT NULL AS has_pending, s.origin, s.label, s.blocked
     FROM vault_accounts a JOIN vault_services s ON s.id=a.service_id
     WHERE a.owner_id=? AND s.blocked=0
     ORDER BY s.origin, a.label`,
  )
    .bind(actor.ownerId)
    .all<{
      account_id: string;
      service_id: string;
      account_label: string;
      username: string;
      email: string | null;
      has_pending: number;
      origin: string;
      label: string;
      blocked: number;
    }>();
  const accounts = rows.results.filter(
    (row) => actor.allWebsites || actor.serviceIds.includes(row.service_id),
  );
  return redactVaultResult({
    accounts: accounts.map((row) => ({
      serviceId: row.service_id,
      accountId: row.account_id,
      origin: row.origin,
      label: row.account_label,
      username: row.username,
      email: row.email,
      hasPending: !!row.has_pending,
    })),
    allWebsitesOperations: actor.allWebsites ? actor.scopes : [],
  });
}

export async function readCredentialForExtension(
  env: Env,
  ownerId: string,
  accountId: string,
  slot: 'current' | 'pending',
) {
  const row = await env.DB.prepare(
    `SELECT a.id, a.username, a.email, a.ciphertext, a.pending_ciphertext, a.service_id, s.origin, s.blocked
     FROM vault_accounts a JOIN vault_services s ON s.id=a.service_id
     WHERE a.id=? AND a.owner_id=?`,
  )
    .bind(accountId, ownerId)
    .first<{
      id: string;
      username: string;
      email: string | null;
      ciphertext: string;
      pending_ciphertext: string | null;
      service_id: string;
      origin: string;
      blocked: number;
    }>();
  if (!row || row.blocked) return null;
  const sealed = slot === 'pending' ? row.pending_ciphertext : row.ciphertext;
  if (!sealed) return { ...row, password: null as string | null };
  return { ...row, password: await openVaultSecret(env, row.id, sealed) };
}

export async function setOwnerPassword(
  env: Env,
  principal: Principal,
  accountId: string,
  password: string,
  confirm: string,
) {
  if (!principal.userId) throw new AppError(401, 'Sign in again.');
  await rateLimit(env, `vault-owner:${principal.userId}`, 10);
  const row = await env.DB.prepare(
    'SELECT id, service_id FROM vault_accounts WHERE id=? AND owner_id=?',
  )
    .bind(accountId, principal.userId)
    .first<{ id: string; service_id: string }>();
  if (!row) throw new AppError(404, 'Not found');
  if (!sameSecret(password, confirm)) throw new AppError(400, 'Those passwords do not match.');
  assertSupplied(password, { min: PASSWORD_MIN, max: PASSWORD_MAX });
  const ciphertext = await sealVaultPassword(password, (value) =>
    sealVaultSecret(env, row.id, value),
  );
  await env.DB.prepare(
    'UPDATE vault_accounts SET ciphertext=?, pending_ciphertext=NULL, updated_at=? WHERE id=? AND owner_id=?',
  )
    .bind(ciphertext, now(), row.id, principal.userId)
    .run();
  await audit(env, principal.actor, 'vault.password_set', undefined, {
    accountId: row.id,
    serviceId: row.service_id,
    source: 'owner',
    length: password.length,
  });
  return { ok: true as const, accountId: row.id };
}

export async function commitPending(env: Env, principal: Principal, accountId: string) {
  if (!principal.userId) throw new AppError(401, 'Sign in again.');
  const row = await env.DB.prepare(
    `UPDATE vault_accounts SET ciphertext=pending_ciphertext, pending_ciphertext=NULL, updated_at=?
     WHERE id=? AND owner_id=? AND pending_ciphertext IS NOT NULL RETURNING id, service_id`,
  )
    .bind(now(), accountId, principal.userId)
    .first<{ id: string; service_id: string }>();
  if (!row) throw new AppError(409, 'There is no replacement password to commit.');
  await audit(env, principal.actor, 'vault.password_committed', undefined, {
    accountId: row.id,
    serviceId: row.service_id,
  });
  return { ok: true as const, accountId: row.id };
}

export async function decideApproval(
  env: Env,
  principal: Principal,
  approvalId: string,
  decision: 'approve' | 'deny',
) {
  if (!principal.userId) throw new AppError(401, 'Sign in again.');
  const status = decision === 'approve' ? 'approved' : 'denied';
  const row = await env.DB.prepare(
    `UPDATE vault_approvals SET status=? WHERE id=? AND owner_id=? AND status='pending'
     RETURNING id, account_id, kind`,
  )
    .bind(status, approvalId, principal.userId)
    .first<{ id: string; account_id: string; kind: string }>();
  if (!row) throw new AppError(404, 'Not found');
  await audit(env, principal.actor, 'vault.approval_decided', undefined, {
    approvalId: row.id,
    accountId: row.account_id,
    kind: row.kind,
    decision,
  });
  return { ok: true as const, approvalId: row.id, status };
}

function policySummary(raw: string | null) {
  if (!raw) return null;
  try {
    const policy = parseStoredPasswordPolicy(raw);
    if (!policy) return null;
    return { length: policy.length, minLength: policy.minLength, maxLength: policy.maxLength };
  } catch {
    return null;
  }
}

export async function vaultDashboard(env: Env, principal: Principal) {
  if (!principal.userId) throw new AppError(401, 'Sign in again.');
  const ownerId = principal.userId;
  const [accounts, pairings, approvals, connections] = await Promise.all([
    env.DB.prepare(
      `SELECT a.id AS account_id, a.service_id, a.label, a.username, a.email,
              a.ciphertext != '' AS has_password, a.pending_ciphertext IS NOT NULL AS has_pending,
              s.origin, s.label AS service_label, s.blocked, p.policy
       FROM vault_accounts a JOIN vault_services s ON s.id=a.service_id
       LEFT JOIN vault_password_policies p ON p.service_id=s.id
       WHERE a.owner_id=? ORDER BY s.origin, a.label`,
    )
      .bind(ownerId)
      .all<{
        account_id: string;
        service_id: string;
        label: string;
        username: string;
        email: string | null;
        has_password: number;
        has_pending: number;
        origin: string;
        service_label: string;
        blocked: number;
        policy: string | null;
      }>(),
    env.DB.prepare(
      `SELECT id, device_name, fingerprint, status, all_websites, expires_at, created_at
       FROM vault_pairings WHERE owner_id=? AND status!='revoked' ORDER BY created_at DESC LIMIT 20`,
    )
      .bind(ownerId)
      .all<{
        id: string;
        device_name: string;
        fingerprint: string;
        status: string;
        all_websites: number;
        expires_at: string | null;
        created_at: string;
      }>(),
    env.DB.prepare(
      `SELECT v.id, v.kind, v.status, v.account_id, a.username, a.label, s.origin
       FROM vault_approvals v
       JOIN vault_accounts a ON a.id=v.account_id
       JOIN vault_services s ON s.id=a.service_id
       WHERE v.owner_id=? AND v.status='pending' ORDER BY v.created_at`,
    )
      .bind(ownerId)
      .all<{
        id: string;
        kind: string;
        status: string;
        account_id: string;
        username: string;
        label: string;
        origin: string;
      }>(),
    env.DB.prepare(
      `SELECT id, name, scopes, all_websites, expires_at, revoked_at
       FROM vault_connections WHERE owner_id=? ORDER BY created_at DESC LIMIT 30`,
    )
      .bind(ownerId)
      .all<{
        id: string;
        name: string;
        scopes: string;
        all_websites: number;
        expires_at: string;
        revoked_at: string | null;
      }>(),
  ]);
  return {
    accounts: accounts.results.map((row) => ({
      accountId: row.account_id,
      serviceId: row.service_id,
      origin: row.origin,
      serviceLabel: row.service_label,
      label: row.label,
      username: row.username,
      email: row.email,
      hasPassword: !!row.has_password,
      hasPending: !!row.has_pending,
      blocked: !!row.blocked,
      policy: policySummary(row.policy),
    })),
    pairings: pairings.results.map((row) => ({
      id: row.id,
      deviceName: row.device_name,
      fingerprint: row.fingerprint,
      status:
        row.status === 'pending' && row.expires_at && row.expires_at <= now()
          ? 'expired'
          : row.status,
      allWebsites: !!row.all_websites,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    })),
    approvals: approvals.results.map((row) => ({
      id: row.id,
      kind: row.kind,
      status: row.status,
      accountId: row.account_id,
      username: row.username,
      label: row.label,
      origin: row.origin,
    })),
    connections: connections.results.map((row) => ({
      id: row.id,
      name: row.name,
      scopes: JSON.parse(row.scopes) as string[],
      allWebsites: !!row.all_websites,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
    })),
    vaultMcpUrl: env.VAULT_HOST ? `https://${env.VAULT_HOST}/vault/mcp` : '',
  };
}

export async function revokeVaultConnection(env: Env, principal: Principal, connectionId: string) {
  if (!principal.userId) throw new AppError(401, 'Sign in again.');
  const row = await env.DB.prepare(
    'UPDATE vault_connections SET revoked_at=? WHERE id=? AND owner_id=? AND revoked_at IS NULL RETURNING id, grant_id',
  )
    .bind(now(), connectionId, principal.userId)
    .first<{ id: string; grant_id: string | null }>();
  if (!row) throw new AppError(404, 'Not found');
  await audit(env, principal.actor, 'vault.connection_revoked', undefined, {
    connectionId: row.id,
  });
  return row;
}
