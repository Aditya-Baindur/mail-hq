import { Hono } from 'hono';
import { z } from 'zod';
import {
  aliasSchema,
  credentialsSchema,
  errorCode,
  idSchema,
  operationSchema,
  scopes,
  serviceOrigin,
  VaultError,
} from '../../vault-shared/protocol';
import { dashboardAuth, checkOrigin } from './auth';
import { accountPrincipal } from './accounts';
import { AppError, limitedBody, now, rateLimit, uid, type Env, type Principal } from './model';
import {
  actionSchema,
  executeVault,
  setOwnerPassword,
  vaultEvent,
  type VaultPrincipal,
  type VaultAccount,
} from './vault';
import { PASSWORD_MAX, PASSWORD_MIN } from './vault/password';
import { encryptCredential, decryptCredential } from './vault-crypto';
import { blockedDomain, unblockedWebsiteSql } from './vault-policy';
const app = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();
app.onError((e, c) =>
  c.json(
    { error: errorCode(e) },
    e instanceof VaultError || e instanceof AppError ? (e.status as 400) : 400,
  ),
);
app.use('*', async (c, next) => {
  c.set('principal', await accountPrincipal(c.env, await dashboardAuth(c.req.raw, c.env)));
  checkOrigin(c.req.raw, c.env);
  await rateLimit(c.env, `vault:dashboard:${c.get('principal').userId}`, 120);
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Content-Type-Options', 'nosniff');
  await next();
});
async function body<T extends z.ZodType>(request: Request, schema: T) {
  return schema.parse(JSON.parse(new TextDecoder().decode(await limitedBody(request, 16384))));
}
export async function dashboardVaultPrincipal(
  env: Env,
  owner: string,
  serviceId: string,
): Promise<VaultPrincipal> {
  if (
    !(await env.DB.prepare(
      'SELECT id FROM vault_services WHERE id=? AND owner_id=? AND enabled=1',
    )
      .bind(serviceId, owner)
      .first())
  )
    throw new VaultError('NOT_AUTHORIZED', 403);
  let connection = await env.DB.prepare(
    "SELECT id FROM vault_connections WHERE owner_id=? AND client_id='dashboard' AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 1",
  )
    .bind(owner, now())
    .first<{ id: string }>();
  if (!connection) {
    const id = uid();
    await env.DB.prepare(
      'INSERT INTO vault_connections(id,owner_id,user_id,client_id,name,scopes,expires_at) VALUES(?,?,?,?,?,?,?)',
    )
      .bind(
        id,
        owner,
        owner,
        'dashboard',
        'Owner dashboard',
        JSON.stringify(scopes),
        new Date(Date.now() + 3600000).toISOString(),
      )
      .run();
    connection = { id };
  }
  await env.DB.batch(
    ['create', 'fill', 'rotate', 'reset', 'delete'].map((op) =>
      env.DB.prepare('INSERT OR IGNORE INTO vault_permissions VALUES(?,?,?)').bind(
        connection!.id,
        serviceId,
        op,
      ),
    ),
  );
  return { owner, connectionId: connection.id, scopes: [...scopes] };
}
app.get('/', async (c) => {
  const owner = c.get('principal').userId!;
  const [
    services,
    accounts,
    connections,
    permissions,
    requests,
    events,
    extensions,
    blocked,
    pairings,
  ] = await Promise.all([
    c.env.DB.prepare(
      'SELECT s.*, p.policy AS password_policy FROM vault_services s LEFT JOIN vault_password_policies p ON p.service_id=s.id WHERE s.owner_id=?',
    )
      .bind(owner)
      .all(),
    c.env.DB.prepare(
      "SELECT id,service_id,label,state,version,last_used_at,created_at FROM vault_accounts WHERE owner_id=? AND state!='deleted' ORDER BY created_at DESC LIMIT 200",
    )
      .bind(owner)
      .all(),
    c.env.DB.prepare(
      "SELECT id,name,scopes,expires_at,revoked_at FROM vault_connections WHERE owner_id=? AND client_id!='dashboard' ORDER BY created_at DESC LIMIT 100",
    )
      .bind(owner)
      .all(),
    c.env.DB.prepare(
      `SELECT p.* FROM vault_permissions p JOIN vault_connections c ON c.id=p.connection_id WHERE c.owner_id=?
        UNION SELECT g.connection_id,'*' AS service_id,g.operation FROM vault_all_websites_permissions g
        JOIN vault_connections c ON c.id=g.connection_id WHERE c.owner_id=?`,
    )
      .bind(owner, owner)
      .all(),
    c.env.DB.prepare(
      "SELECT id,connection_id,service_id,account_id,operation,approval,expires_at,created_at FROM vault_requests WHERE owner_id=? AND approval='pending' AND status='pending' AND expires_at>? ORDER BY created_at DESC LIMIT 100",
    )
      .bind(owner, now())
      .all(),
    c.env.DB.prepare(
      'SELECT * FROM vault_events WHERE owner_id=? ORDER BY created_at DESC LIMIT 100',
    )
      .bind(owner)
      .all(),
    c.env.DB.prepare(
      'SELECT id,extension_id,fingerprint,expires_at,revoked_at,all_websites,device_name FROM vault_extensions WHERE owner_id=?',
    )
      .bind(owner)
      .all(),
    c.env.DB.prepare(
      'SELECT domain FROM vault_blocked_domains WHERE owner_id=? ORDER BY domain',
    )
      .bind(owner)
      .all<{ domain: string }>(),
    c.env.DB.prepare(
      `SELECT id,extension_id,fingerprint,device_name,created_at,expires_at FROM vault_extensions
        WHERE requested_owner_id=? AND owner_id IS NULL AND revoked_at IS NULL AND expires_at>?
        ORDER BY created_at DESC LIMIT 20`,
    )
      .bind(owner, now())
      .all(),
  ]);
  return c.json({
    services: services.results,
    accounts: accounts.results,
    connections: connections.results,
    permissions: permissions.results,
    requests: requests.results,
    events: events.results,
    extensions: extensions.results,
    pendingPairings: pairings.results,
    pairingEmail: owner,
    blockedDomains: blocked.results.map((b) => b.domain),
    mcpUrl: c.env.VAULT_MCP_HOST ? `https://${c.env.VAULT_MCP_HOST}/vault/mcp` : null,
    revealEnabled: !!c.env.VAULT_REVEAL_AUD,
  });
});
app.post('/blocked-domains', async (c) => {
  const input = await body(c.req.raw, z.object({ domain: z.string().max(253) }).strict());
  const domain = blockedDomain(input.domain),
    owner = c.get('principal').userId!;
  const result = await c.env.DB.prepare(
    `INSERT OR IGNORE INTO vault_blocked_domains(owner_id,domain)
    SELECT ?,? WHERE (SELECT count(*) FROM vault_blocked_domains WHERE owner_id=?)<200 RETURNING domain`,
  )
    .bind(owner, domain, owner)
    .first();
  if (
    !result &&
    !(await c.env.DB.prepare(
      'SELECT domain FROM vault_blocked_domains WHERE owner_id=? AND domain=?',
    )
      .bind(owner, domain)
      .first())
  )
    throw new VaultError('BLOCKLIST_LIMIT', 409);
  await vaultEvent(c.env, owner, c.get('principal').actor, 'website.block', 'succeeded');
  return c.json({ domain });
});
app.delete('/blocked-domains', async (c) => {
  const input = await body(c.req.raw, z.object({ domain: z.string().max(253) }).strict());
  const owner = c.get('principal').userId!;
  await c.env.DB.prepare('DELETE FROM vault_blocked_domains WHERE owner_id=? AND domain=?')
    .bind(owner, blockedDomain(input.domain))
    .run();
  await vaultEvent(c.env, owner, c.get('principal').actor, 'website.unblock', 'succeeded');
  return c.json({ ok: true });
});
app.post('/services', async (c) => {
  const input = await body(
    c.req.raw,
    z
      .object({
        key: aliasSchema,
        origin: z.string(),
        passwordLength: z.number().int().min(20).max(64).default(32),
      })
      .strict(),
  );
  const origin = serviceOrigin(input.origin),
    id = uid(),
    owner = c.get('principal').userId!;
  await c.env.DB.prepare(
    'INSERT INTO vault_services(id,owner_id,service_key,origin,password_length) VALUES(?,?,?,?,?)',
  )
    .bind(id, owner, input.key, origin, input.passwordLength)
    .run();
  await vaultEvent(c.env, owner, c.get('principal').actor, 'service.connect', 'succeeded', id);
  return c.json({ id }, 201);
});
app.patch('/services/:id', async (c) => {
  const input = await body(
      c.req.raw,
      z
        .object({ enabled: z.boolean(), passwordLength: z.number().int().min(20).max(64) })
        .strict(),
    ),
    owner = c.get('principal').userId!;
  if (
    !(await c.env.DB.prepare(
      'UPDATE vault_services SET enabled=?,password_length=? WHERE id=? AND owner_id=? RETURNING id',
    )
      .bind(Number(input.enabled), input.passwordLength, c.req.param('id'), owner)
      .first())
  )
    throw new VaultError('NOT_FOUND', 404);
  await vaultEvent(
    c.env,
    owner,
    c.get('principal').actor,
    'service.policy',
    'succeeded',
    c.req.param('id'),
  );
  return c.json({ ok: true });
});
app.delete('/connections/:id', async (c) => {
  const owner = c.get('principal').userId!;
  if (
    !(await c.env.DB.prepare(
      'UPDATE vault_connections SET revoked_at=? WHERE id=? AND owner_id=? RETURNING id',
    )
      .bind(now(), c.req.param('id'), owner)
      .first())
  )
    throw new VaultError('NOT_FOUND', 404);
  await vaultEvent(c.env, owner, c.get('principal').actor, 'connection.revoke', 'succeeded');
  return c.json({ ok: true });
});
app.delete('/permissions', async (c) => {
  const input = await body(
      c.req.raw,
      z
        .object({
          connectionId: idSchema,
          serviceId: z.union([idSchema, z.literal('*')]),
          operation: operationSchema,
        })
        .strict(),
    ),
    owner = c.get('principal').userId!;
  if (input.serviceId === '*') {
    await c.env.DB.prepare(
      `DELETE FROM vault_all_websites_permissions WHERE connection_id=? AND operation=?
      AND connection_id IN(SELECT id FROM vault_connections WHERE owner_id=?)`,
    )
      .bind(input.connectionId, input.operation, owner)
      .run();
  } else
    await c.env.DB.prepare(
      'DELETE FROM vault_permissions WHERE connection_id=? AND service_id=? AND operation=? AND connection_id IN(SELECT id FROM vault_connections WHERE owner_id=?)',
    )
      .bind(input.connectionId, input.serviceId, input.operation, owner)
      .run();
  await vaultEvent(c.env, owner, c.get('principal').actor, 'permission.revoke', 'succeeded');
  return c.json({ ok: true });
});
app.post('/actions', async (c) => {
  const input = await body(c.req.raw, actionSchema),
    owner = c.get('principal').userId!;
  if (!input.serviceId) throw new VaultError('INVALID_REQUEST');
  return c.json(
    await executeVault(
      c.env,
      await dashboardVaultPrincipal(c.env, owner, input.serviceId),
      input,
    ),
  );
});
app.post('/requests/:id', async (c) => {
  const { approve } = await body(c.req.raw, z.object({ approve: z.boolean() }).strict()),
    owner = c.get('principal').userId!;
  const result = await c.env.DB.prepare(
    `UPDATE vault_requests SET approval=? WHERE id=? AND owner_id=? AND status='pending' AND approval='pending' AND expires_at>?
    AND EXISTS(SELECT 1 FROM vault_connections c WHERE c.id=vault_requests.connection_id AND c.owner_id=? AND c.revoked_at IS NULL AND c.expires_at>?) RETURNING id`,
  )
    .bind(approve ? 'approved' : 'denied', c.req.param('id'), owner, now(), owner, now())
    .first();
  if (!result) throw new VaultError('APPROVAL_EXPIRED', 409);
  await vaultEvent(
    c.env,
    owner,
    c.get('principal').actor,
    approve ? 'approval.grant' : 'approval.deny',
    'succeeded',
  );
  return c.json({ ok: true });
});
app.post('/accounts/import', async (c) => {
  const input = await body(
      c.req.raw,
      z
        .object({ serviceId: idSchema, label: aliasSchema, credentials: credentialsSchema })
        .strict(),
    ),
    owner = c.get('principal').userId!;
  if (
    !(await c.env.DB.prepare('SELECT id FROM vault_services WHERE id=? AND owner_id=?')
      .bind(input.serviceId, owner)
      .first())
  )
    throw new VaultError('NOT_FOUND', 404);
  const id = uid(),
    cipher = await encryptCredential(c.env, owner, id, input.serviceId, 1, input.credentials);
  await c.env.DB.prepare(
    'INSERT INTO vault_accounts(id,owner_id,service_id,label,ciphertext) VALUES(?,?,?,?,?)',
  )
    .bind(id, owner, input.serviceId, input.label, cipher)
    .run();
  await vaultEvent(
    c.env,
    owner,
    c.get('principal').actor,
    'credential.import',
    'succeeded',
    input.serviceId,
    id,
  );
  return c.json({ id }, 201);
});
app.post('/accounts/:id/password', async (c) => {
  const parsed = z
    .object({
      password: z.string().min(1).max(PASSWORD_MAX),
      confirm: z.string().min(1).max(PASSWORD_MAX),
    })
    .strict()
    .safeParse(JSON.parse(new TextDecoder().decode(await limitedBody(c.req.raw, 4096))));
  if (!parsed.success) throw new VaultError('INVALID_PASSWORD', 400);
  const p = c.get('principal');
  return c.json(
    await setOwnerPassword(
      c.env,
      p.userId!,
      p.actor,
      idSchema.parse(c.req.param('id')),
      parsed.data.password,
      parsed.data.confirm,
    ),
  );
});
app.post('/accounts/:id/rotation', async (c) => {
  const { decision } = await body(
      c.req.raw,
      z.object({ decision: z.enum(['website_updated', 'discard']) }).strict(),
    ),
    owner = c.get('principal').userId!;
  const result = await c.env.DB.prepare(
    `UPDATE vault_accounts SET ciphertext=CASE WHEN ?='website_updated' THEN pending_ciphertext ELSE ciphertext END,
    version=version+CASE WHEN ?='website_updated' THEN 1 ELSE 0 END,pending_ciphertext=NULL,state='stored'
    WHERE id=? AND owner_id=? AND pending_ciphertext IS NOT NULL AND lock_id IS NULL RETURNING id`,
  )
    .bind(decision, decision, c.req.param('id'), owner)
    .first();
  if (!result) throw new VaultError('ROTATION_UNAVAILABLE', 409);
  await vaultEvent(
    c.env,
    owner,
    c.get('principal').actor,
    `rotation.${decision}`,
    'succeeded',
    undefined,
    c.req.param('id'),
  );
  return c.json({ ok: true });
});
app.post('/rekey', async (c) => {
  const owner = c.get('principal').userId!;
  await rateLimit(c.env, `vault:rekey:${owner}`, 2);
  const rows = await c.env.DB.prepare(
    `SELECT * FROM vault_accounts WHERE owner_id=? AND ciphertext IS NOT NULL AND lock_id IS NULL
    AND (json_extract(ciphertext,'$.keyId')!=? OR (pending_ciphertext IS NOT NULL AND json_extract(pending_ciphertext,'$.keyId')!=?)) LIMIT 100`,
  )
    .bind(owner, c.env.VAULT_KEY_ID || '', c.env.VAULT_KEY_ID || '')
    .all<VaultAccount>();
  let count = 0;
  for (const a of rows.results) {
    const current = await encryptCredential(
      c.env,
      owner,
      a.id,
      a.service_id,
      a.version,
      await decryptCredential(c.env, owner, a.id, a.service_id, a.version, a.ciphertext!),
    );
    const pending = a.pending_ciphertext
      ? await encryptCredential(
          c.env,
          owner,
          a.id,
          a.service_id,
          a.version + 1,
          await decryptCredential(
            c.env,
            owner,
            a.id,
            a.service_id,
            a.version + 1,
            a.pending_ciphertext,
          ),
        )
      : null;
    const r = await c.env.DB.prepare(
      'UPDATE vault_accounts SET ciphertext=?,pending_ciphertext=? WHERE id=? AND owner_id=? AND ciphertext=? AND pending_ciphertext IS ? AND lock_id IS NULL',
    )
      .bind(current, pending, a.id, owner, a.ciphertext, a.pending_ciphertext)
      .run();
    count += r.meta.changes;
  }
  await vaultEvent(c.env, owner, c.get('principal').actor, 'vault.rekey', 'succeeded');
  return c.json({ count });
});
app.get('/pairings/:id', async (c) => {
  const pairing = await c.env.DB.prepare(
    `SELECT id,extension_id,fingerprint,device_name,created_at,expires_at FROM vault_extensions
    WHERE id=? AND owner_id IS NULL AND revoked_at IS NULL AND expires_at>?
    AND (requested_owner_id IS NULL OR requested_owner_id=?)`,
  )
    .bind(c.req.param('id'), now(), c.get('principal').userId!)
    .first();
  if (!pairing) throw new VaultError('PAIRING_EXPIRED', 404);
  return c.json(pairing);
});
app.post('/pairings/:id', async (c) => {
  const { serviceIds, allWebsites, fingerprint } = await body(
      c.req.raw,
      z
        .object({
          serviceIds: z.array(idSchema).max(100).default([]),
          allWebsites: z.boolean().default(false),
          fingerprint: z
            .string()
            .regex(/^[a-f0-9]{24}$/)
            .optional(),
        })
        .strict()
        .refine((v) => v.allWebsites || v.serviceIds.length > 0),
    ),
    owner = c.get('principal').userId!,
    id = idSchema.parse(c.req.param('id'));
  // Knowledge of a request ID or another owner's email never authorizes pairing.
  const pending = await c.env.DB.prepare(
    `SELECT fingerprint,requested_owner_id FROM vault_extensions
    WHERE id=? AND owner_id IS NULL AND revoked_at IS NULL AND expires_at>?
    AND (requested_owner_id IS NULL OR requested_owner_id=?)`,
  )
    .bind(id, now(), owner)
    .first<{ fingerprint: string; requested_owner_id: string | null }>();
  if (!pending) throw new VaultError('PAIRING_EXPIRED', 404);
  if ((pending.requested_owner_id || fingerprint) && fingerprint !== pending.fingerprint)
    throw new VaultError('FINGERPRINT_CONFIRMATION_REQUIRED', 400);
  for (const service of serviceIds)
    if (
      !(await c.env.DB.prepare(
        `SELECT s.id FROM vault_services s WHERE s.id=? AND s.owner_id=? AND s.enabled=1 AND ${unblockedWebsiteSql()}`,
      )
        .bind(service, owner)
        .first())
    )
      throw new VaultError('NOT_AUTHORIZED', 403);
  // Atomic claim; grants insert only for the authenticated owner that won it.
  const claimed = await c.env.DB.prepare(
    `UPDATE vault_extensions SET owner_id=?,expires_at=?,all_websites=?
    WHERE id=? AND owner_id IS NULL AND revoked_at IS NULL AND expires_at>?
    AND (requested_owner_id IS NULL OR requested_owner_id=?) AND fingerprint=? RETURNING id`,
  )
    .bind(
      owner,
      new Date(Date.now() + 30 * 86400000).toISOString(),
      Number(allWebsites),
      id,
      now(),
      owner,
      pending.fingerprint,
    )
    .first();
  if (!claimed) throw new VaultError('PAIRING_EXPIRED', 409);
  if (serviceIds.length)
    await c.env.DB.batch(
      [...new Set(serviceIds)].map((s) =>
        c.env.DB.prepare('INSERT INTO vault_extension_services VALUES(?,?)').bind(id, s),
      ),
    );
  await vaultEvent(c.env, owner, c.get('principal').actor, 'extension.pair', 'succeeded');
  return c.json({ ok: true });
});
app.delete('/pairings/:id', async (c) => {
  const owner = c.get('principal').userId!,
    id = idSchema.parse(c.req.param('id'));
  const denied = await c.env.DB.prepare(
    `UPDATE vault_extensions SET revoked_at=?
    WHERE id=? AND owner_id IS NULL AND revoked_at IS NULL AND expires_at>?
    AND (requested_owner_id IS NULL OR requested_owner_id=?) RETURNING id`,
  )
    .bind(now(), id, now(), owner)
    .first();
  if (!denied) throw new VaultError('PAIRING_EXPIRED', 404);
  await vaultEvent(c.env, owner, c.get('principal').actor, 'extension.deny', 'denied');
  return c.json({ ok: true });
});
app.patch('/extensions/:id', async (c) => {
  const { allWebsites } = await body(
    c.req.raw,
    z.object({ allWebsites: z.boolean() }).strict(),
  );
  const owner = c.get('principal').userId!;
  const result = await c.env.DB.prepare(
    `UPDATE vault_extensions SET all_websites=?
    WHERE id=? AND owner_id=? AND revoked_at IS NULL AND expires_at>? RETURNING id`,
  )
    .bind(Number(allWebsites), c.req.param('id'), owner, now())
    .first();
  if (!result) throw new VaultError('PAIRING_REVOKED_OR_EXPIRED', 404);
  await vaultEvent(
    c.env,
    owner,
    c.get('principal').actor,
    'extension.website_policy',
    'succeeded',
  );
  return c.json({ ok: true });
});
app.delete('/extensions/:id', async (c) => {
  const owner = c.get('principal').userId!;
  if (
    !(await c.env.DB.prepare(
      'UPDATE vault_extensions SET revoked_at=? WHERE id=? AND owner_id=? RETURNING id',
    )
      .bind(now(), c.req.param('id'), owner)
      .first())
  )
    throw new VaultError('NOT_FOUND', 404);
  await vaultEvent(c.env, owner, c.get('principal').actor, 'extension.revoke', 'succeeded');
  return c.json({ ok: true });
});
export const handleVaultApi = (request: Request, env: Env, ctx: ExecutionContext) => {
  const url = new URL(request.url);
  url.pathname = url.pathname.slice('/api/vault'.length) || '/';
  return app.fetch(new Request(url, request), env, ctx);
};
