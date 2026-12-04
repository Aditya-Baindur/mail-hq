import OAuthProvider, {
  AuthorizationError,
  CimdFetchError,
  OAuthError,
  getOAuthApi,
  type OAuthHelpers,
  type OAuthProviderOptions,
  type OAuthResourceAuth,
} from '@cloudflare/workers-oauth-provider';
import { z } from 'zod';
import { accountPrincipal } from '../accounts';
import { checkOrigin, dashboardAuth } from '../auth';
import { AppError, audit, hash, now, rateLimit, uid, type Env, type Principal } from '../model';
import { oauthUserId } from '../oauth';
import { handleVaultMcp } from './mcp';
import { VAULT_SCOPES, revokeVaultConnection, type VaultActor, type VaultScope } from './service';

type OAuthProps = { vaultConnectionId?: string };
const lifetime = 30 * 86400;
const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function issuer(env: Env) {
  if (!env.VAULT_HOST) throw new AppError(404, 'Vault host is not configured.');
  return `https://${env.VAULT_HOST}`;
}

export function vaultOAuthOptions(env: Env): OAuthProviderOptions<Env> {
  const base = issuer(env);
  const resource = `${base}/vault/mcp`;
  return {
    apiRoute: [resource, '/vault/mcp'],
    apiHandler: {
      async fetch(request, runtimeEnv, ctx) {
        const context = ctx as ExecutionContext<OAuthProps> & {
          props?: OAuthProps;
          auth: OAuthResourceAuth;
        };
        try {
          const actor = await vaultPrincipal(runtimeEnv, context.props ?? {}, context.auth);
          return await handleVaultMcp(request, runtimeEnv, ctx, actor);
        } catch (error) {
          return vaultFailure(error);
        }
      },
    },
    defaultHandler: {
      fetch: (request, runtimeEnv) =>
        authorizeVault(
          request,
          runtimeEnv,
          (runtimeEnv as Env & { OAUTH_PROVIDER: OAuthHelpers }).OAUTH_PROVIDER,
        ),
    },
    authorizeEndpoint: `${env.APP_ORIGIN}/vault/oauth/authorize`,
    tokenEndpoint: `${base}/oauth/token`,
    clientRegistrationEndpoint: `${base}/oauth/register`,
    resourceMetadata: {
      resource,
      authorization_servers: [base],
      resource_name: 'Agent Vault',
    },
    requiredScopes: [],
    scopesSupported: [...VAULT_SCOPES.map((scope) => `vault:${scope}`), 'offline_access'],
    clientIdMetadataDocumentEnabled: true,
    allowPrivateUseRedirectUris: true,
    accessTokenTTL: 3600,
    refreshTokenTTL: lifetime,
    clientRegistrationTTL: 90 * 86400,
    async tokenExchangeCallback(input) {
      const row = await connection(input.env, input.props?.vaultConnectionId);
      if (!row || row.user_id !== input.userId || row.client_id !== input.clientId)
        throw new OAuthError('invalid_grant', {
          description: 'Agent Vault access has expired or was revoked. Connect again.',
        });
      await input.env.DB.prepare('UPDATE vault_connections SET grant_id=? WHERE id=?')
        .bind(input.grantId, row.id)
        .run();
    },
    onError: ({ code, internal }) => {
      if (code === 'server_error')
        console.error('vault.oauth_failed', internal.category, internal.reason);
    },
  };
}

function vaultFailure(error: unknown) {
  const status = error instanceof AppError ? error.status : error instanceof z.ZodError ? 400 : 500;
  if (status === 500)
    console.error('vault.request_failed', error instanceof Error ? error.name : 'unknown');
  const message =
    error instanceof AppError
      ? error.message
      : status === 400
        ? 'Invalid request'
        : 'Vault is temporarily unavailable';
  return Response.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function connection(env: Env, id: unknown) {
  if (typeof id !== 'string' || !z.string().uuid().safeParse(id).success) return null;
  return env.DB.prepare(
    `SELECT * FROM vault_connections WHERE id=? AND revoked_at IS NULL AND expires_at>?`,
  )
    .bind(id, now())
    .first<{
      id: string;
      user_id: string;
      owner_id: string;
      client_id: string;
      scopes: string;
      all_websites: number;
    }>();
}

async function vaultPrincipal(
  env: Env,
  props: OAuthProps,
  auth: OAuthResourceAuth,
): Promise<VaultActor> {
  const row = await connection(env, props.vaultConnectionId);
  if (!row || row.user_id !== auth.userId || row.client_id !== auth.clientId)
    throw new AppError(401, 'This connection has expired or was revoked.');
  const permitted = JSON.parse(row.scopes) as VaultScope[];
  const scopes = permitted.filter(
    (scope) => auth.scope.includes(`vault:${scope}`) && VAULT_SCOPES.includes(scope),
  );
  if (!scopes.length) throw new AppError(403, 'This connection has no vault permissions.');
  const grants = await env.DB.prepare(
    'SELECT service_id FROM vault_connection_services WHERE connection_id=?',
  )
    .bind(row.id)
    .all<{ service_id: string }>();
  await rateLimit(env, `vault-oauth:${row.id}`, 120);
  await env.DB.prepare(
    'UPDATE vault_connections SET last_used_at=? WHERE id=? AND (last_used_at IS NULL OR last_used_at<?)',
  )
    .bind(now(), row.id, new Date(Date.now() - 60_000).toISOString())
    .run();
  return {
    actor: `vault:${row.id}`,
    ownerId: row.owner_id,
    connectionId: row.id,
    scopes,
    allWebsites: row.all_websites === 1,
    serviceIds: grants.results.map((grant) => grant.service_id),
  };
}

export async function handleVaultOAuth(request: Request, env: Env, ctx: ExecutionContext) {
  try {
    const url = new URL(request.url);
    if (url.hostname === env.VAULT_HOST && !url.pathname.startsWith('/.well-known/')) {
      await rateLimit(
        env,
        `vault-oauth-ip:${await hash(request.headers.get('cf-connecting-ip') || 'local')}:${url.pathname}`,
        url.pathname === '/oauth/register' ? 30 : 240,
      );
    }
    let next = request;
    if (request.method === 'POST' && url.pathname !== '/vault/mcp') {
      const body = await request.arrayBuffer();
      if (body.byteLength > 32 * 1024) throw new AppError(413, 'Request is too large');
      next = new Request(request.url, { method: 'POST', headers: request.headers, body });
    }
    return await new OAuthProvider(vaultOAuthOptions(env)).fetch(next, env, ctx);
  } catch (error) {
    return vaultFailure(error);
  }
}

async function consentSessionKey(request: Request, handle: string) {
  const assertion = request.headers.get('cf-access-jwt-assertion');
  if (!assertion)
    throw new AppError(401, 'Sign in through Cloudflare Access and start connecting again.');
  return hash(`vault-consent-v1:${handle}:${assertion}`);
}

async function claimConsent(env: Env, request: Request, handle: string, userId: string) {
  const row = await env.DB.prepare(
    'DELETE FROM oauth_consents WHERE handle_hash=? AND user_id=? AND expires_at>? RETURNING handle_hash',
  )
    .bind(await consentSessionKey(request, handle), userId, now())
    .first();
  if (!row)
    throw new AppError(
      400,
      'This authorization page expired, was used, or your sign-in session changed. Start connecting again from your app.',
    );
  const digest = await hash(handle);
  const name = `__Host-oauth-consent-${digest.slice(0, 16)}`;
  const cookies = request.headers.get('Cookie') || '';
  if (cookies.split(';').some((part) => part.split('=')[0].trim() === name)) return request;
  const headers = new Headers(request.headers);
  headers.set('Cookie', `${cookies ? `${cookies}; ` : ''}${name}=${digest}`);
  return new Request(request.url, { method: request.method, headers });
}

function finishConsent(redirectTo: string, headers: Headers) {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  headers.delete('Location');
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set(
    'Content-Security-Policy',
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
  );
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Return to your app</title></head><body><main><h1>Return to your app</h1><p>Your choice has been saved.</p><a id="oauth-return" href="${escapeHtml(redirectTo)}" rel="noreferrer">Continue</a></main><script nonce="${nonce}">window.location.replace(document.getElementById('oauth-return').href);</script></body></html>`,
    { headers },
  );
}

function consentPage(
  clientName: string,
  redirectHost: string,
  handle: string,
  actor: string,
  services: { id: string; origin: string }[],
) {
  const boxes = services
    .map(
      (service) =>
        `<label><input type="checkbox" name="service" value="${escapeHtml(service.id)}"> ${escapeHtml(service.origin)}</label>`,
    )
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Agent Vault</title>
  <style>body{margin:0;background:#f5f4f0;color:#242723;font:15px/1.6 system-ui,sans-serif}main{max-width:520px;margin:6vh auto;padding:32px;background:#fff;border:1px solid #deded8;border-radius:16px}label{display:block;margin:10px 0}button{font:inherit;padding:12px;border:1px solid #bdc4ba;border-radius:8px;cursor:pointer;background:#293e34;color:#fff}button.secondary{background:#fff;color:#242723}</style></head><body><main>
  <strong>Agent Vault</strong><h1>Connect ${escapeHtml(clientName)}</h1>
  <p>Access returns to <strong>${escapeHtml(redirectHost || 'the requesting application')}</strong>. Passwords are not returned to the app.</p>
  <form method="post" action="/vault/oauth/authorize"><input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <label><input type="checkbox" name="list" value="yes" checked> List websites and usernames</label>
  <label><input type="checkbox" name="create" value="yes"> Create credentials</label>
  <label><input type="checkbox" name="use" value="yes"> Queue autofill</label>
  <label><input type="checkbox" name="rotate" value="yes"> Rotate passwords after your approval</label>
  <label><input type="checkbox" name="delete" value="yes"> Delete saved credentials after your approval</label>
  <label><input type="checkbox" name="reset" value="yes"> Reset a password (generate one, or store a password the app already set). The password is not returned.</label>
  <label><input type="checkbox" name="allWebsites" value="yes"> All websites except blocked domains, including future websites</label>
  ${boxes}
  <p>Existing grants do not gain the reset permission until you approve it here.</p>
  <button type="submit" name="decision" value="approve">Allow access</button>
  <button class="secondary" type="submit" name="decision" value="deny" formnovalidate>Cancel</button>
  </form><footer>Signed in as ${escapeHtml(actor)}</footer></main></body></html>`;
}

async function authorizeVault(request: Request, env: Env, oauth: OAuthHelpers) {
  const url = new URL(request.url);
  if (url.origin !== env.APP_ORIGIN || url.pathname !== '/vault/oauth/authorize')
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  try {
    const principal = await accountPrincipal(env, await dashboardAuth(request, env));
    checkOrigin(request, env);
    const userId = await oauthUserId(principal.actor);
    await rateLimit(env, `vault-consent:${userId}`, 30);
    if (request.method === 'GET') {
      const auth = await oauth.parseAuthRequest(request);
      if (auth.codeChallengeMethod !== 'S256' || !auth.codeChallenge)
        throw new AppError(400, 'This client must use PKCE with S256.');
      const details = await oauth.describeConsent(auth);
      const services = await env.DB.prepare(
        'SELECT id, origin FROM vault_services WHERE owner_id=? AND blocked=0 ORDER BY origin',
      )
        .bind(principal.userId!)
        .all<{ id: string; origin: string }>();
      const consent = await oauth.beginConsent(auth);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM oauth_consents WHERE expires_at<=?').bind(now()),
        env.DB.prepare(
          'INSERT INTO oauth_consents(handle_hash, user_id, expires_at) VALUES(?,?,?)',
        ).bind(
          await consentSessionKey(request, consent.handle),
          userId,
          new Date(Date.now() + 600_000).toISOString(),
        ),
      ]);
      consent.headers.set('Content-Type', 'text/html; charset=utf-8');
      consent.headers.set('Referrer-Policy', 'same-origin');
      consent.headers.set('X-Content-Type-Options', 'nosniff');
      consent.headers.set(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
      return new Response(
        consentPage(
          details.clientName,
          details.redirectHost || '',
          consent.handle,
          principal.actor,
          services.results,
        ),
        { headers: consent.headers },
      );
    }
    if (request.method !== 'POST') throw new AppError(405, 'Use GET or POST');
    if (!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded'))
      throw new AppError(400, 'Invalid authorization form');
    const form = new URLSearchParams(await request.text());
    const handle = z.string().min(20).max(512).parse(form.get('handle'));
    if (form.get('decision') === 'deny') {
      const bound = await claimConsent(env, request, handle, userId);
      const denied = await oauth.denyConsent(bound, handle);
      return finishConsent(denied.headers.get('Location')!, denied.headers);
    }
    if (form.get('decision') !== 'approve')
      throw new AppError(400, 'Choose whether to allow access');
    const scopes = VAULT_SCOPES.filter((scope) => form.get(scope) === 'yes');
    if (!scopes.length) throw new AppError(400, 'Select at least one permission');
    const allWebsites = form.get('allWebsites') === 'yes';
    const selected = form
      .getAll('service')
      .filter((id) => z.string().uuid().safeParse(id).success)
      .slice(0, 50);
    const writes = scopes.some((scope) => scope !== 'list');
    if (writes && !allWebsites && !selected.length)
      throw new AppError(400, 'Select a website or allow all websites.');
    const bound = await claimConsent(env, request, handle, userId);
    const approved = await oauth.approveConsent(bound, handle, {
      scope: [...scopes.map((scope) => `vault:${scope}`), 'offline_access'],
    });
    const owned = selected.length
      ? await env.DB.prepare(
          `SELECT id FROM vault_services WHERE owner_id=? AND blocked=0 AND id IN (${selected.map(() => '?').join(',')})`,
        )
          .bind(principal.userId!, ...selected)
          .all<{ id: string }>()
      : { results: [] as { id: string }[] };
    const client = await oauth.lookupClient(approved.request.clientId);
    const id = uid();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO vault_connections(id, user_id, owner_id, client_id, name, scopes, all_websites, expires_at)
         VALUES(?,?,?,?,?,?,?,?)`,
      ).bind(
        id,
        userId,
        principal.userId!,
        approved.request.clientId,
        (client?.clientName || 'Vault client').slice(0, 200),
        JSON.stringify(scopes),
        allWebsites ? 1 : 0,
        new Date(Date.now() + lifetime * 1000).toISOString(),
      ),
      ...(!allWebsites
        ? owned.results.map((service) =>
            env.DB.prepare(
              'INSERT INTO vault_connection_services(connection_id, service_id) VALUES(?,?)',
            ).bind(id, service.id),
          )
        : []),
    ]);
    let redirectTo: string;
    try {
      ({ redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId,
        metadata: { vaultConnectionId: id },
        props: { vaultConnectionId: id },
        scope: approved.request.scope,
        revokeExistingGrants: false,
      }));
    } catch (error) {
      await env.DB.prepare('UPDATE vault_connections SET revoked_at=? WHERE id=?')
        .bind(now(), id)
        .run();
      throw error;
    }
    await audit(env, principal.actor, 'vault.authorized', undefined, {
      connectionId: id,
      scopes,
      allWebsites,
    });
    return finishConsent(redirectTo, approved.headers);
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      return new Response(
        error instanceof AuthorizationError
          ? error.description
          : 'This client could not be verified.',
        {
          status: 400,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
        },
      );
    }
    return vaultFailure(error);
  }
}

export async function revokeVaultAccess(env: Env, principal: Principal, connectionId: string) {
  const row = await revokeVaultConnection(env, principal, connectionId);
  if (row.grant_id && env.VAULT_HOST) {
    await getOAuthApi(vaultOAuthOptions(env), env).revokeGrant(
      row.grant_id,
      await oauthUserId(principal.actor),
    );
  }
  return { ok: true as const };
}
