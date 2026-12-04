import OAuthProvider, {
  OAuthError,
  type OAuthHelpers,
  type OAuthProviderOptions,
  type OAuthResourceAuth,
} from '@cloudflare/workers-oauth-provider';
import { z } from 'zod';
import {
  scopes,
  operations,
  scopeFor,
  errorCode,
  VaultError,
} from '../../vault-shared/protocol';
import { dashboardAuth, checkOrigin } from './auth';
import { accountPrincipal } from './accounts';
import { claimConsent, consentSessionKey, finishConsent, oauthUserId } from './oauth';
import { hash, limitedBody, now, rateLimit, uid, type Env } from './model';
import { handleVaultMcp } from './vault-mcp';
import { vaultEvent, type VaultPrincipal } from './vault';
import { unblockedWebsiteSql } from './vault-policy';
const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const lifetime = 30 * 86400;
type Connection = {
  id: string;
  owner_id: string;
  user_id: string;
  client_id: string;
  scopes: string;
};
async function connection(env: Env, id: unknown) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return env.DB.prepare(
    'SELECT * FROM vault_connections WHERE id=? AND revoked_at IS NULL AND expires_at>?',
  )
    .bind(id, now())
    .first<Connection>();
}
function options(env: Env): OAuthProviderOptions<Env> {
  const issuer = `https://${env.VAULT_MCP_HOST}`,
    resource = `${issuer}/vault/mcp`;
  return {
    apiRoute: resource,
    apiHandler: {
      async fetch(request, runtime, ctx) {
        const context = ctx as ExecutionContext<{ vaultConnectionId: string }> & {
          auth: OAuthResourceAuth;
        };
        const row = await connection(runtime, context.props?.vaultConnectionId);
        if (
          !row ||
          row.user_id !== context.auth.userId ||
          row.client_id !== context.auth.clientId
        )
          throw new VaultError('CONNECTION_REVOKED_OR_EXPIRED', 401);
        await rateLimit(runtime, `vault:mcp:${row.id}`, 120);
        const principal: VaultPrincipal = {
          owner: row.owner_id,
          connectionId: row.id,
          scopes: context.auth.scope.filter((s) =>
            (JSON.parse(row.scopes) as string[]).includes(s),
          ),
        };
        return handleVaultMcp(request, runtime, ctx, principal);
      },
    },
    defaultHandler: {
      fetch: (req, runtime) =>
        authorize(
          req,
          runtime,
          (runtime as Env & { OAUTH_PROVIDER: OAuthHelpers }).OAUTH_PROVIDER,
        ),
    },
    authorizeEndpoint: `${env.APP_ORIGIN}/vault/oauth/authorize`,
    tokenEndpoint: `${issuer}/oauth/token`,
    clientRegistrationEndpoint: `${issuer}/oauth/register`,
    resourceMetadata: {
      resource,
      authorization_servers: [issuer],
      resource_name: 'Agent Vault',
    },
    requiredScopes: [],
    scopesSupported: [...scopes, 'offline_access'],
    clientIdMetadataDocumentEnabled: true,
    allowPrivateUseRedirectUris: true,
    accessTokenTTL: 900,
    refreshTokenTTL: lifetime,
    clientRegistrationTTL: 90 * 86400,
    async tokenExchangeCallback(input) {
      const row = await connection(input.env, input.props?.vaultConnectionId);
      if (!row || row.user_id !== input.userId || row.client_id !== input.clientId)
        throw new OAuthError('invalid_grant', {
          description: 'Agent Vault access was revoked or expired.',
        });
      await input.env.DB.prepare('UPDATE vault_connections SET grant_id=? WHERE id=?')
        .bind(input.grantId, row.id)
        .run();
    },
    onError: () => {},
  };
}
export async function handleVaultOAuth(request: Request, env: Env, ctx: ExecutionContext) {
  try {
    if (!env.VAULT_MCP_HOST || env.VAULT_MCP_HOST === env.MCP_HOST)
      throw new VaultError('VAULT_NOT_CONFIGURED', 503);
    const url = new URL(request.url),
      machine = url.hostname === env.VAULT_MCP_HOST;
    if (
      !machine &&
      !(url.origin === env.APP_ORIGIN && url.pathname === '/vault/oauth/authorize')
    )
      return new Response('Not found', { status: 404 });
    if (
      machine &&
      !['/vault/mcp', '/oauth/token', '/oauth/register'].includes(url.pathname) &&
      !url.pathname.startsWith('/.well-known/')
    )
      return new Response('Not found', { status: 404 });
    await rateLimit(
      env,
      `vault:ip:${await hash(request.headers.get('cf-connecting-ip') || 'local')}`,
      180,
    );
    if (request.method === 'POST')
      request = new Request(request.url, {
        method: 'POST',
        headers: request.headers,
        body: await limitedBody(request, 32768),
      });
    // The provider attaches helpers to its environment. Isolate that mutable
    // slot so an email request cannot supply mailbox helpers to vault consent.
    const runtime = { ...env, OAUTH_PROVIDER: undefined };
    return await new OAuthProvider(options(runtime)).fetch(request, runtime, ctx);
  } catch (e) {
    return Response.json(
      { error: errorCode(e) },
      {
        status: e instanceof VaultError ? e.status : 400,
        headers: {
          'Cache-Control': 'no-store',
          'WWW-Authenticate': `Bearer resource_metadata="https://${env.VAULT_MCP_HOST}/.well-known/oauth-protected-resource/vault/mcp"`,
        },
      },
    );
  }
}
async function authorize(request: Request, env: Env, oauth: OAuthHelpers) {
  if (
    new URL(request.url).origin !== env.APP_ORIGIN ||
    new URL(request.url).pathname !== '/vault/oauth/authorize'
  )
    return new Response('Not found', { status: 404 });
  const p = await accountPrincipal(env, await dashboardAuth(request, env));
  checkOrigin(request, env);
  const userId = await oauthUserId(p.actor);
  await rateLimit(env, `vault:consent:${userId}`, 20);
  if (request.method === 'GET') {
    const auth = await oauth.parseAuthRequest(request);
    if (auth.codeChallengeMethod !== 'S256' || !auth.codeChallenge)
      throw new VaultError('PKCE_REQUIRED');
    const details = await oauth.describeConsent(auth),
      consent = await oauth.beginConsent(auth);
    await env.DB.prepare(
      'INSERT INTO oauth_consents(handle_hash,user_id,expires_at) VALUES(?,?,?)',
    )
      .bind(
        await consentSessionKey(request, consent.handle),
        userId,
        new Date(Date.now() + 600000).toISOString(),
      )
      .run();
    const services = await env.DB.prepare(
      `SELECT s.id,s.service_key FROM vault_services s WHERE s.owner_id=? AND s.enabled=1 AND ${unblockedWebsiteSql()}`,
    )
      .bind(p.userId!)
      .all<{ id: string; service_key: string }>();
    const fields = services.results
      .map(
        (s) =>
          `<fieldset><legend>${escape(s.service_key)}</legend>${operations.map((op) => `<label><input type="checkbox" name="permission" value="${s.id}:${op}"> ${op === 'create' ? 'Create saved credentials (does not register a website account)' : op === 'fill' ? 'Request autofill on this exact website' : op === 'rotate' ? 'Request password rotation (human approval)' : op === 'reset' ? 'Reset a password (record a site-chosen or generated password)' : op === 'delete' ? 'Request credential deletion (human approval)' : 'Use saved credentials'}</label>`).join('')}</fieldset>`,
      )
      .join('');
    const allWebsites = `<fieldset><legend>All websites except blocked domains</legend><p>Includes websites added in the future. Your domain blocklist and disabled websites always apply. Passwords fill only on their saved exact website.</p>${operations.map((op) => `<label><input type="checkbox" name="permission" value="*:${op}"> ${op === 'create' ? 'Create saved credentials on new websites' : op === 'fill' ? 'Request autofill on all unblocked websites' : op === 'rotate' ? 'Request password rotation (human approval)' : op === 'reset' ? 'Reset saved passwords on all unblocked websites' : 'Request credential deletion (human approval)'}</label>`).join('')}</fieldset>`;
    consent.headers.set('Content-Type', 'text/html; charset=utf-8');
    consent.headers.set('Referrer-Policy', 'same-origin');
    consent.headers.set('Cache-Control', 'no-store');
    consent.headers.set(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    return new Response(
      `<!doctype html><meta name="viewport" content="width=device-width"><title>Connect Agent Vault</title><style>body{font:16px/1.5 system-ui;max-width:600px;margin:40px auto;padding:24px}label{display:block;margin:12px 0}fieldset{margin:20px 0}button{padding:12px}</style><h1>Connect Agent Vault</h1><p>${escape(details.clientName)} requests access. Return address: ${escape(details.redirectHost || 'native app')}. Client names are not verified.</p><p>Choose access to all unblocked websites or individual websites below. This connection expires in 30 days and grants no email access. Credentials stay inside Mail HQ and your paired Chrome extension.</p><form method="post"><input type="hidden" name="handle" value="${escape(consent.handle)}">${allWebsites}${fields}<button name="decision" value="approve">Allow selected permissions</button> <button name="decision" value="deny">Cancel</button></form>`,
      { headers: consent.headers },
    );
  }
  if (
    request.method !== 'POST' ||
    !request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')
  )
    throw new VaultError('INVALID_REQUEST');
  const form = new URLSearchParams(await request.text()),
    handle = z.string().min(20).max(512).parse(form.get('handle'));
  if (form.get('decision') === 'deny') {
    const bound = await claimConsent(env, request, handle, userId);
    const denied = await oauth.denyConsent(bound, handle);
    return finishConsent(denied.headers.get('Location')!, denied.headers);
  }
  if (form.get('decision') !== 'approve') throw new VaultError('INVALID_REQUEST');
  const selections = z
    .array(z.string().regex(/^(\*|[a-f0-9-]{36}):(create|fill|rotate|reset|delete)$/))
    .min(1)
    .max(100)
    .parse([...new Set(form.getAll('permission'))]);
  const permissions = [];
  for (const selection of selections) {
    const [id, op] = selection.split(':');
    if (id === '*') {
      permissions.push({ id, op: op as (typeof operations)[number] });
      continue;
    }
    const service = await env.DB.prepare(
      `SELECT s.id FROM vault_services s WHERE s.id=? AND s.owner_id=? AND s.enabled=1 AND ${unblockedWebsiteSql()}`,
    )
      .bind(z.string().uuid().parse(id), p.userId!)
      .first<{ id: string }>();
    if (!service) throw new VaultError('NOT_AUTHORIZED', 403);
    permissions.push({ id, op: op as (typeof operations)[number] });
  }
  const granted = [...new Set(['vault:list', ...permissions.map((p) => scopeFor[p.op])])];
  const bound = await claimConsent(env, request, handle, userId),
    approved = await oauth.approveConsent(bound, handle, {
      scope: [...granted, 'offline_access'],
    });
  const client = await oauth.lookupClient(approved.request.clientId),
    id = uid();
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO vault_connections(id,owner_id,user_id,client_id,name,scopes,expires_at) VALUES(?,?,?,?,?,?,?)',
    ).bind(
      id,
      p.userId!,
      userId,
      approved.request.clientId,
      (client?.clientName || 'MCP client').slice(0, 200),
      JSON.stringify(granted),
      new Date(Date.now() + lifetime * 1000).toISOString(),
    ),
    ...permissions.map((v) =>
      v.id === '*'
        ? env.DB.prepare('INSERT INTO vault_all_websites_permissions VALUES(?,?)').bind(
            id,
            v.op,
          )
        : env.DB.prepare('INSERT INTO vault_permissions VALUES(?,?,?)').bind(id, v.id, v.op),
    ),
  ]);
  try {
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId,
      metadata: { vaultConnectionId: id },
      props: { vaultConnectionId: id },
      scope: approved.request.scope,
      revokeExistingGrants: false,
    });
    await vaultEvent(env, p.userId!, p.actor, 'connection.authorize', 'succeeded');
    return finishConsent(redirectTo, approved.headers);
  } catch (e) {
    await env.DB.prepare('UPDATE vault_connections SET revoked_at=? WHERE id=?')
      .bind(now(), id)
      .run();
    throw e;
  }
}
