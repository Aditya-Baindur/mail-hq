import { z } from 'zod';
import {
  aliasSchema,
  canonical,
  idSchema,
  operationSchema,
  scopeFor,
  serviceOrigin,
  VaultError,
  type Operation,
} from '../../vault-shared/protocol';
import { hash, now, rateLimit, uid, type Env } from './model';
import { decryptCredential, encryptCredential, generatePassword } from './vault-crypto';
import { checkWebsitePolicy, permittedOperationSql, unblockedWebsiteSql } from './vault-policy';
export type VaultPrincipal = { owner: string; connectionId: string; scopes: string[] };
export type VaultService = {
  id: string;
  owner_id: string;
  service_key: string;
  origin: string;
  enabled: number;
  password_length: number;
};
export type VaultAccount = {
  id: string;
  owner_id: string;
  service_id: string;
  label: string;
  ciphertext: string | null;
  pending_ciphertext: string | null;
  version: number;
  state: string;
  lock_id: string | null;
};
type ActionRow = {
  id: string;
  owner_id: string;
  connection_id: string;
  service_id: string;
  account_id: string;
  operation: Operation;
  action_hash: string;
  status: string;
  approval: string;
  expires_at: string | null;
  result: string | null;
};
export const actionSchema = z
  .object({
    serviceId: idSchema.optional(),
    origin: z.string().max(2048).optional(),
    accountId: idSchema.optional(),
    operation: operationSchema,
    idempotencyKey: idSchema,
    label: aliasSchema.optional(),
    username: z.string().min(1).max(100).optional(),
    email: z.string().email().max(254).optional(),
    mode: z.enum(['login', 'signup']).optional(),
  })
  .strict()
  .refine(
    (input) =>
      input.operation === 'create'
        ? !!input.serviceId !== !!input.origin
        : !!input.serviceId && !input.origin,
    'Choose a serviceId, or an origin when creating a credential',
  );
export type VaultAction = z.infer<typeof actionSchema>;
export async function vaultEvent(
  env: Env,
  owner: string,
  actor: string,
  operation: string,
  outcome: string,
  serviceId?: string,
  accountId?: string,
  approval = false,
) {
  const id = uid();
  await env.DB.prepare(
    'INSERT INTO vault_events(id,owner_id,actor,service_id,account_id,operation,outcome,approval_required) VALUES(?,?,?,?,?,?,?,?)',
  )
    .bind(
      id,
      owner,
      actor,
      serviceId || null,
      accountId || null,
      operation,
      outcome,
      Number(approval),
    )
    .run();
  return id;
}
export async function liveConnection(env: Env, p: VaultPrincipal) {
  const row = await env.DB.prepare(
    'SELECT id,scopes FROM vault_connections WHERE id=? AND owner_id=? AND revoked_at IS NULL AND expires_at>?',
  )
    .bind(p.connectionId, p.owner, now())
    .first<{ id: string; scopes: string }>();
  if (!row) throw new VaultError('CONNECTION_REVOKED_OR_EXPIRED', 401);
  return JSON.parse(row.scopes) as string[];
}
export async function authorizeVault(
  env: Env,
  p: VaultPrincipal,
  serviceId: string,
  operation: Operation,
) {
  const granted = await liveConnection(env, p);
  if (!p.scopes.includes(scopeFor[operation]) || !granted.includes(scopeFor[operation]))
    throw new VaultError('NOT_AUTHORIZED', 403);
  const row = await env.DB.prepare(
    `SELECT s.* FROM vault_services s JOIN vault_connections c ON c.owner_id=s.owner_id
    WHERE s.id=? AND s.owner_id=? AND s.enabled=1 AND c.id=?
    AND ${permittedOperationSql()} AND ${unblockedWebsiteSql()}`,
  )
    .bind(serviceId, p.owner, p.connectionId, operation, operation)
    .first<VaultService>();
  if (!row) throw new VaultError('NOT_AUTHORIZED', 403);
  return row;
}
async function websiteForCreate(env: Env, p: VaultPrincipal, origin: string) {
  const current = await liveConnection(env, p);
  if (
    !p.scopes.includes('vault:create') ||
    !current.includes('vault:create') ||
    !(await env.DB.prepare(
      "SELECT 1 FROM vault_all_websites_permissions WHERE connection_id=? AND operation='create'",
    )
      .bind(p.connectionId)
      .first())
  )
    throw new VaultError('NOT_AUTHORIZED', 403);
  const website = serviceOrigin(origin);
  await checkWebsitePolicy(env, p.owner, website);
  // A disabled mapping cannot be bypassed by asking to discover the origin again.
  if (
    await env.DB.prepare(
      'SELECT id FROM vault_services WHERE owner_id=? AND origin=? AND enabled=0',
    )
      .bind(p.owner, website)
      .first()
  )
    throw new VaultError('NOT_AUTHORIZED', 403);
  // One atomic insertion prevents concurrent requests from creating duplicate
  // mappings. Existing manually configured mappings retain their policy.
  const id = uid();
  await env.DB.prepare(
    `INSERT INTO vault_services(id,owner_id,service_key,origin)
    SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM vault_services WHERE owner_id=? AND origin=?)`,
  )
    .bind(id, p.owner, `site-${id}`, website, p.owner, website)
    .run();
  const service = await env.DB.prepare(
    'SELECT id FROM vault_services WHERE owner_id=? AND origin=? ORDER BY id LIMIT 1',
  )
    .bind(p.owner, website)
    .first<{ id: string }>();
  if (!service) throw new VaultError('SERVICE_UNAVAILABLE', 503);
  return service.id;
}
export async function listVaultAccounts(env: Env, p: VaultPrincipal) {
  const current = await liveConnection(env, p);
  if (!p.scopes.includes('vault:list') || !current.includes('vault:list'))
    throw new VaultError('NOT_AUTHORIZED', 403);
  await rateLimit(env, `vault:list:${p.connectionId}`, 60);
  const rows = await env.DB.prepare(
    `SELECT a.* FROM vault_accounts a JOIN vault_services s ON s.id=a.service_id
    JOIN vault_connections c ON c.owner_id=s.owner_id
    WHERE a.owner_id=? AND s.owner_id=? AND s.enabled=1 AND a.state!='deleted'
    AND c.id=? AND ${unblockedWebsiteSql()}
    AND (EXISTS(SELECT 1 FROM vault_permissions p WHERE p.service_id=s.id AND p.connection_id=c.id)
      OR EXISTS(SELECT 1 FROM vault_all_websites_permissions g WHERE g.connection_id=c.id))
    ORDER BY a.created_at DESC LIMIT 200`,
  )
    .bind(p.owner, p.owner, p.connectionId)
    .all<VaultAccount>();
  const accounts = [];
  for (const a of rows.results) {
    const credential = await decryptCredential(
      env,
      p.owner,
      a.id,
      a.service_id,
      a.version,
      a.ciphertext!,
    );
    accounts.push({
      id: a.id,
      serviceId: a.service_id,
      label: a.label,
      username: credential.username,
      state: a.state,
    });
  }
  const services = await env.DB.prepare(
    `SELECT s.id,s.service_key,s.origin,p.operation FROM vault_services s JOIN (
      SELECT connection_id,service_id,operation FROM vault_permissions
      UNION SELECT g.connection_id,s.id AS service_id,g.operation FROM vault_all_websites_permissions g
      JOIN vault_connections c ON c.id=g.connection_id JOIN vault_services s ON s.owner_id=c.owner_id
    ) p ON p.service_id=s.id
    WHERE s.owner_id=? AND s.enabled=1 AND p.connection_id=? AND ${unblockedWebsiteSql()}`,
  )
    .bind(p.owner, p.connectionId)
    .all();
  return {
    accounts,
    services: services.results,
    allWebsitesOperations: (
      await env.DB.prepare(
        'SELECT operation FROM vault_all_websites_permissions WHERE connection_id=?',
      )
        .bind(p.connectionId)
        .all<{ operation: Operation }>()
    ).results.map((g) => g.operation),
    auditId: await vaultEvent(env, p.owner, p.connectionId, 'list', 'succeeded'),
  };
}
export async function executeVault(env: Env, p: VaultPrincipal, raw: unknown) {
  const parsed = actionSchema.parse(raw),
    input = { ...parsed, serviceId: parsed.serviceId || '' },
    sensitive = ['rotate', 'delete'].includes(input.operation);
  if (input.operation === 'create') {
    if (!input.username || !input.label || input.accountId || input.mode)
      throw new VaultError('INVALID_REQUEST');
  } else if (
    !input.accountId ||
    input.username ||
    input.email ||
    input.label ||
    (input.mode && input.operation !== 'fill')
  )
    throw new VaultError('INVALID_REQUEST');
  await rateLimit(env, `vault:execute:${p.connectionId}`, 30);
  let service: VaultService;
  try {
    if (input.origin) input.serviceId = await websiteForCreate(env, p, input.origin);
    service = await authorizeVault(env, p, input.serviceId, input.operation);
  } catch (e) {
    await vaultEvent(env, p.owner, p.connectionId, input.operation, 'denied');
    throw e;
  }
  const accountState = input.accountId
    ? await env.DB.prepare(
        'SELECT state FROM vault_accounts WHERE id=? AND owner_id=? AND service_id=?',
      )
        .bind(input.accountId, p.owner, service.id)
        .first<{ state: string }>()
    : null;
  if (input.accountId && !accountState) throw new VaultError('ACCOUNT_UNAVAILABLE', 404);
  const actionHash = await hash(
    canonical({ ...input, owner: p.owner, connection: p.connectionId, origin: service.origin }),
  );
  await env.DB.prepare(
    `INSERT OR IGNORE INTO vault_requests(id,owner_id,connection_id,service_id,account_id,operation,idempotency_key,action_hash,approval,expires_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(
      uid(),
      p.owner,
      p.connectionId,
      service.id,
      input.accountId || uid(),
      input.operation,
      input.idempotencyKey,
      actionHash,
      sensitive ? 'pending' : 'none',
      sensitive ? new Date(Date.now() + 300000).toISOString() : null,
    )
    .run();
  const action = await env.DB.prepare(
    'SELECT * FROM vault_requests WHERE connection_id=? AND idempotency_key=? AND owner_id=?',
  )
    .bind(p.connectionId, input.idempotencyKey, p.owner)
    .first<ActionRow>();
  if (!action || action.action_hash !== actionHash)
    throw new VaultError('IDEMPOTENCY_CONFLICT', 409);
  if (action.result) return JSON.parse(action.result);
  // Completed requests remain retryable after deletion, but a fresh action
  // cannot operate on the retained, credential-free tombstone.
  if (accountState?.state === 'deleted') throw new VaultError('ACCOUNT_UNAVAILABLE', 404);
  if (action.status === 'running') throw new VaultError('OUTCOME_UNKNOWN', 409);
  if (
    sensitive &&
    (action.approval !== 'approved' || !action.expires_at || action.expires_at <= now())
  )
    return {
      status: 'approval_required',
      requestId: action.id,
      auditId: await vaultEvent(
        env,
        p.owner,
        p.connectionId,
        input.operation,
        'approval_required',
        service.id,
        action.account_id,
        true,
      ),
    };
  const claimed = await env.DB.prepare(
    `UPDATE vault_requests SET status='running',approval=CASE WHEN approval='approved' THEN 'consumed' ELSE approval END
    WHERE id=? AND status='pending' AND (approval='none' OR (approval='approved' AND expires_at>?))
    AND EXISTS(SELECT 1 FROM vault_connections WHERE id=? AND owner_id=? AND revoked_at IS NULL AND expires_at>?)
    AND EXISTS(SELECT 1 FROM vault_services s JOIN vault_connections c ON c.owner_id=s.owner_id
      WHERE s.id=? AND s.owner_id=? AND s.enabled=1 AND c.id=? AND ${permittedOperationSql()}
      AND ${unblockedWebsiteSql()}) RETURNING id`,
  )
    .bind(
      action.id,
      now(),
      p.connectionId,
      p.owner,
      now(),
      service.id,
      p.owner,
      p.connectionId,
      input.operation,
      input.operation,
    )
    .first();
  if (!claimed) throw new VaultError('REQUEST_NOT_AVAILABLE', 409);
  try {
    if (input.operation === 'create') {
      await rateLimit(env, `vault:create:${p.owner}`, 100, 86400);
      const ciphertext = await encryptCredential(
        env,
        p.owner,
        action.account_id,
        service.id,
        1,
        {
          username: input.username!,
          ...(input.email ? { email: input.email } : {}),
          password: generatePassword(service.password_length),
        },
      );
      await env.DB.prepare(
        'INSERT INTO vault_accounts(id,owner_id,service_id,label,ciphertext) VALUES(?,?,?,?,?)',
      )
        .bind(action.account_id, p.owner, service.id, input.label!, ciphertext)
        .run();
      return await finish('stored');
    }
    if (input.operation === 'fill') {
      const requestId = uid(),
        expiresAt = new Date(Date.now() + 60000).toISOString();
      await env.DB.prepare(
        'INSERT INTO vault_fill_requests(id,owner_id,connection_id,account_id,origin,mode,expires_at) VALUES(?,?,?,?,?,?,?)',
      )
        .bind(
          requestId,
          p.owner,
          p.connectionId,
          action.account_id,
          service.origin,
          input.mode || 'login',
          expiresAt,
        )
        .run();
      return await finish('fill_requested', {
        fillRequestId: requestId,
        expiresAt,
        origin: service.origin,
      });
    }
    const account = await env.DB.prepare(
      "UPDATE vault_accounts SET lock_id=? WHERE id=? AND owner_id=? AND state!='deleted' AND lock_id IS NULL RETURNING *",
    )
      .bind(action.id, action.account_id, p.owner)
      .first<VaultAccount>();
    if (!account?.ciphertext) throw new VaultError('ACCOUNT_UNAVAILABLE', 409);
    if (input.operation === 'delete') {
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE vault_accounts SET ciphertext=NULL,pending_ciphertext=NULL,state='deleted',lock_id=NULL WHERE id=? AND owner_id=? AND lock_id=?",
        ).bind(account.id, p.owner, action.id),
        env.DB.prepare('DELETE FROM vault_fill_requests WHERE account_id=?').bind(account.id),
      ]);
      return await finish('deleted');
    }
    if (account.pending_ciphertext) throw new VaultError('ROTATION_ALREADY_PENDING', 409);
    const credential = await decryptCredential(
      env,
      p.owner,
      account.id,
      service.id,
      account.version,
      account.ciphertext,
    );
    const pending = await encryptCredential(
      env,
      p.owner,
      account.id,
      service.id,
      account.version + 1,
      { ...credential, password: generatePassword(service.password_length) },
    );
    await env.DB.prepare(
      "UPDATE vault_accounts SET pending_ciphertext=?,state='rotation_pending' WHERE id=? AND lock_id=?",
    )
      .bind(pending, account.id, action.id)
      .run();
    return await finish('rotation_pending');
  } catch (e) {
    return await finish('failed', { code: e instanceof VaultError ? e.code : 'UNAVAILABLE' });
  } finally {
    await env.DB.prepare(
      'UPDATE vault_accounts SET lock_id=NULL WHERE id=? AND owner_id=? AND lock_id=?',
    )
      .bind(action.account_id, p.owner, action.id)
      .run();
  }
  async function finish(status: string, extra: Record<string, unknown> = {}) {
    const result = {
      status,
      ...extra,
      accountId: action!.account_id,
      serviceId: service.id,
      requestId: action!.id,
      auditId: await vaultEvent(
        env,
        p.owner,
        p.connectionId,
        input.operation,
        status,
        service.id,
        action!.account_id,
        sensitive,
      ),
    };
    await env.DB.prepare("UPDATE vault_requests SET status='complete',result=? WHERE id=?")
      .bind(JSON.stringify(result), action!.id)
      .run();
    return result;
  }
}
