import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { fetchApi } from '../worker/src/index';
import { hash } from '../worker/src/model';
import { boxA, boxB, setup } from './helpers';

const app = 'https://mail.example.com', issuer = 'https://mcp.mail.example.com', resource = `${issuer}/mcp`;
let fixture: ReturnType<typeof setup>;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: { keys: Awaited<ReturnType<typeof exportJWK>>[] };
const metadata = new Map<string, object>();
const secret = () => btoa(String.fromCharCode(...randomBytes(32))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
beforeAll(async () => {
  keys = await generateKeyPair('RS256');
  jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'oauth-test-key', alg: 'RS256' }] };
});
beforeEach(() => {
  fixture = setup();
  metadata.clear();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (String(url) === `${fixture.env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`) return Response.json(jwks);
    if (metadata.has(String(url))) return Response.json(metadata.get(String(url)));
    throw new Error(`Unexpected network request: ${String(url)}`);
  });
});
afterEach(() => { fixture.close(); vi.restoreAllMocks(); });
async function session(email = 'owner@example.net') {
  return new SignJWT({ email, type: 'app' }).setProtectedHeader({ alg: 'RS256', kid: 'oauth-test-key' })
    .setJti(crypto.randomUUID()).setIssuer(fixture.env.ACCESS_TEAM_DOMAIN).setAudience(fixture.env.ACCESS_AUD).setSubject(email)
    .setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
}
async function request(url: string, init?: RequestInit) {
  const pending: Promise<unknown>[] = [];
  const result = await fetchApi(new Request(url, init), fixture.env, { waitUntil(p: Promise<unknown>) { pending.push(p); } } as unknown as ExecutionContext);
  await Promise.all(pending);
  if (!result) throw new Error('Request was not handled');
  return result;
}
async function register(redirect = 'http://127.0.0.1:1455/callback', extra: Record<string, unknown> = {}) {
  const response = await request(`${issuer}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
    client_name: 'Codex test', redirect_uris: [redirect], token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], ...extra,
  }) });
  expect(response.status).toBe(201);
  const client = await response.json() as { client_id: string };
  return { id: client.client_id, redirect };
}
type Client = Awaited<ReturnType<typeof register>>;
async function consent(client?: Client, overrides: Record<string, string> = {}, email?: string, existingSession?: string) {
  client ||= await register();
  const verifier = secret();
  const query = new URLSearchParams({ client_id: client.id, redirect_uri: client.redirect, response_type: 'code',
    resource, state: 'client-state', scope: 'mail:read offline_access', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), ...overrides });
  const jwt = existingSession || await session(email);
  const url = `${app}/oauth/authorize?${query}`;
  const response = await request(url, { headers: { 'cf-access-jwt-assertion': jwt } });
  const html = await response.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1] || '';
  const cookie = response.headers.get('set-cookie')?.split(';')[0] || '';
  return { client, verifier, jwt, url, response, html, handle, cookie };
}
type Consent = Awaited<ReturnType<typeof consent>>;
async function approve(c: Consent, fields: Record<string, string> = {}, headers: Record<string, string> = {}) {
  return request(`${app}/oauth/authorize`, { method: 'POST', headers: {
    'Content-Type': 'application/x-www-form-urlencoded', Origin: app, 'cf-access-jwt-assertion': c.jwt, Cookie: c.cookie, ...headers,
  }, body: new URLSearchParams({ handle: c.handle, mailboxId: boxA, decision: 'approve', read: 'yes', ...fields }) });
}
async function token(body: Record<string, string>) {
  return request(`${issuer}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
}
async function callbackURL(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('location')).toBeNull();
  const html = await response.clone().text();
  const href = html.match(/id="oauth-return" href="([^"]+)"/)?.[1];
  expect(href).toBeTruthy();
  return new URL(href!.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))));
}
async function code(c: Consent, fields: Record<string, string> = {}) {
  expect(c.response.status, c.html).toBe(200);
  const response = await approve(c, fields);
  expect(response.status, await response.clone().text()).toBe(200);
  const redirect = (await callbackURL(response));
  expect(redirect.searchParams.get('state')).toBe('client-state');
  expect(redirect.searchParams.get('iss')).toBe(issuer);
  return { grant_type: 'authorization_code', client_id: c.client.id, redirect_uri: c.client.redirect,
    code: redirect.searchParams.get('code')!, code_verifier: c.verifier, resource };
}
async function connect(fields: Record<string, string> = {}, client?: Client, existingSession?: string) {
  const c = await consent(client, {}, undefined, existingSession);
  const response = await token(await code(c, fields));
  expect(response.status, await response.clone().text()).toBe(200);
  const tokens = await response.json() as { access_token: string; refresh_token: string; expires_in: number; scope: string };
  return { ...tokens, client: c.client };
}
async function rpc(access: string, method = 'tools/list', params: object = {}) {
  return request(resource, { method: 'POST', headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
}

describe('MCP OAuth discovery and approval', () => {
  it('advertises the protected resource, PKCE, CIMD, DCR and the Access-protected authorization page', async () => {
    const unauthorized = await request(resource);
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get('www-authenticate')).toContain(`${issuer}/.well-known/oauth-protected-resource/mcp`);
    const protectedResource = await (await request(`${issuer}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(protectedResource).toMatchObject({ resource, authorization_servers: [issuer] });
    const discovery = await (await request(`${issuer}/.well-known/oauth-authorization-server`)).json();
    expect(discovery).toMatchObject({ issuer, authorization_endpoint: `${app}/oauth/authorize`, token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`, client_id_metadata_document_supported: true, code_challenge_methods_supported: ['S256'] });
    expect((await request(`${app}/oauth/authorize`)).status).toBe(401);
    expect((await request(`${issuer}/oauth/authorize`)).status).toBe(404);
  });
  it.each(['http://127.0.0.1:1455/callback', 'cursor://anysphere.cursor-mcp/oauth/callback', 'https://chatgpt.com/connector_platform_oauth_redirect'])('supports a registered callback: %s', async redirect => {
    const result = await connect({}, await register(redirect));
    expect(result.access_token).toBeTruthy();
    expect(result.expires_in).toBe(3600);
    expect(result.refresh_token).toBeTruthy();
  });
  it('resolves a URL client ID with CIMD without client registration', async () => {
    const id = 'https://chatgpt.com/oauth/client.json', redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
    metadata.set(id, { client_id: id, client_name: 'ChatGPT', redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
    const result = await connect({}, { id, redirect });
    expect(result.access_token).toBeTruthy();
  });
  it('supports ChatGPT-style CIMD private_key_jwt authentication and rejects replayed assertions', async () => {
    const id = 'https://chatgpt.com/oauth/client.json', redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
    metadata.set(id, { client_id: id, client_name: 'ChatGPT', redirect_uris: [redirect], token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'], token_endpoint_auth_signing_alg: 'RS256', jwks_uri: 'https://chatgpt.com/oauth/jwks.json' });
    metadata.set('https://chatgpt.com/oauth/jwks.json', jwks);
    const c = await consent({ id, redirect });
    expect(c.html).toContain('Client domain: <strong>chatgpt.com</strong>');
    const assertion = await new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: 'oauth-test-key' })
      .setIssuer(id).setSubject(id).setAudience(`${issuer}/oauth/token`).setJti(crypto.randomUUID()).setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
    const assertionFields = { client_assertion: assertion, client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' };
    const response = await token({ ...await code(c), ...assertionFields });
    expect(response.status, await response.clone().text()).toBe(200);
    const granted = await response.json() as { refresh_token: string };
    const replay = await token({ grant_type: 'refresh_token', client_id: id, refresh_token: granted.refresh_token, resource, ...assertionFields });
    expect(replay.status).toBe(401);
  });
  it.each([{ code_challenge: '', code_challenge_method: '' }, { code_challenge_method: 'plain' }, { redirect_uri: 'https://attacker.example/callback' }, { resource: 'https://other.example/mcp' }] as Record<string, string>[])('rejects invalid authorization parameters without redirecting: %j', async overrides => {
    const result = await consent(undefined, overrides);
    expect(result.response.status).toBe(400);
    expect(result.response.headers.get('location')).toBeNull();
  });
  it('escapes client metadata and requires explicit mailbox selection', async () => {
    const c = await consent(await register(undefined, { client_name: '<img src=x onerror=alert(1)>' }));
    expect(c.html).not.toContain('<img');
    expect(c.html).toContain('&#60;img');
    expect(c.html).toContain('disabled selected>Choose the exact email address');
    expect(c.response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(c.response.headers.get('cache-control')).toContain('no-store');
    expect((await approve(c, { mailboxId: '' })).status).toBe(400);
  });
  it('binds consent to the exact Access session, signed identity, origin and a single use', async () => {
    const c = await consent();
    expect((await approve(c, {}, { Cookie: '', 'cf-access-jwt-assertion': await session() })).status).toBe(400);
    expect((await approve(c, {}, { Origin: 'https://attacker.example' })).status).toBe(403);
    const other = await consent();
    expect((await approve(other, {}, { 'cf-access-jwt-assertion': await session('other@example.net') })).status).toBe(404);
    const valid = await consent();
    expect((await approve(valid)).status).toBe(200);
    expect((await approve(valid)).status).toBe(400);
    expect(fixture.sql.prepare('SELECT COUNT(*) AS n FROM oauth_connections').get()?.n).toBe(1);
  });
  it.each(['approve', 'deny'])('recovers an absent secondary cookie only for the original Access session: %s', async decision => {
    const c = await consent(await register('https://www.cursor.com/agents/mcp/oauth/callback'));
    const response = await approve(c, { decision }, { Cookie: '' });
    expect(response.status, await response.clone().text()).toBe(200);
    const callback = (await callbackURL(response));
    expect(callback.origin).toBe('https://www.cursor.com');
    expect(callback.searchParams.get('state')).toBe('client-state');
    if (decision === 'approve') {
      const exchanged = await token({ grant_type: 'authorization_code', client_id: c.client.id,
        redirect_uri: c.client.redirect, code: callback.searchParams.get('code')!, code_verifier: c.verifier, resource });
      expect(exchanged.status).toBe(200);
    } else expect(callback.searchParams.get('error')).toBe('access_denied');
    expect((await approve(c, { decision }, { Cookie: '' })).status).toBe(400);
  });
  it('does not recover absent cookies without verified Access, across sessions, or across origins', async () => {
    const c = await consent();
    expect((await approve(c, {}, { Cookie: '', 'cf-access-jwt-assertion': '' })).status).toBe(401);
    expect((await approve(c, {}, { Cookie: '', 'cf-access-jwt-assertion': await session() })).status).toBe(400);
    expect((await approve(c, {}, { Cookie: '', Origin: 'https://attacker.example' })).status).toBe(403);
    expect((await approve(c, {}, { Cookie: '' })).status).toBe(200);
  });
  it('rejects pre-fix identity-only consents and expired consents even in the original session', async () => {
    const old = await consent();
    fixture.sql.prepare('UPDATE oauth_consents SET handle_hash=?').run(await hash(old.handle));
    expect((await approve(old, {}, { Cookie: '' })).status).toBe(400);
    const expired = await consent();
    fixture.sql.exec("UPDATE oauth_consents SET expires_at='2000-01-01'");
    expect((await approve(expired, {}, { Cookie: '' })).status).toBe(400);
  });
  it('does not treat the local-development identity as an authenticated consent session', async () => {
    const c = await consent();
    fixture.env.APP_ORIGIN = 'http://localhost';
    fixture.env.LOCAL_DEV = 'true';
    const response = await request(c.url.replace(app, 'http://localhost'));
    expect(response.status).toBe(401);
  });
  it('never replaces an existing mismatched transaction cookie', async () => {
    const c = await consent();
    expect((await approve(c, {}, { Cookie: `${c.cookie.split('=')[0]}=wrong` })).status).toBe(400);
    expect(fixture.sql.prepare('SELECT COUNT(*) AS n FROM oauth_connections').get()?.n).toBe(0);
  });
  it.each(['approve', 'deny'])('keeps the browser form origin for %s while protecting the callback', async decision => {
    const c = await consent();
    // Fetch's origin-header algorithm sends Origin: null for a navigate-mode
    // POST under no-referrer. The consent page must preserve same-origin POSTs.
    expect(c.response.headers.get('referrer-policy')).toBe('same-origin');
    expect(c.html).toContain('<form method="post" action="/oauth/authorize">');
    const response = await approve(c, { decision }, {
      Origin: app, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document',
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    const redirect = (await callbackURL(response));
    expect(redirect.origin).toBe(new URL(c.client.redirect).origin);
    expect(redirect.searchParams.get('state')).toBe('client-state');
    if (decision === 'approve') {
      const exchanged = await token({ grant_type: 'authorization_code', client_id: c.client.id,
        redirect_uri: c.client.redirect, code: redirect.searchParams.get('code')!, code_verifier: c.verifier, resource });
      expect(exchanged.status).toBe(200);
      const granted = await exchanged.json() as { access_token: string };
      expect((await rpc(granted.access_token)).status).toBe(200);
    } else expect(redirect.searchParams.get('error')).toBe('access_denied');
  });
  it.each(['approve', 'deny'])('finishes %s before navigating to Cursor, with a safe manual fallback', async decision => {
    const c = await consent(await register('https://www.cursor.com/agents/mcp/oauth/callback'), { state: '</script><script>alert(1)</script>&state' });
    expect(c.response.headers.get('content-security-policy')).toContain("form-action 'self';");
    const response = await approve(c, { decision });
    const html = await response.clone().text();
    const nonce = html.match(/<script nonce="([^"]+)"/)![1];
    expect(response.headers.get('content-security-policy')).toContain(`script-src 'nonce-${nonce}'`);
    expect(response.headers.get('content-security-policy')).toContain("form-action 'none'");
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(html).not.toContain('<form');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain("window.location.replace(document.getElementById('oauth-return').href)");
    expect(html).toContain('rel="noreferrer"');
    expect((await callbackURL(response)).searchParams.get('state')).toBe('</script><script>alert(1)</script>&state');
  });
  it.each(['null', '', 'https://attacker.example', issuer])('still rejects consent from untrusted origin %j', async origin => {
    const c = await consent();
    const rejected = await approve(c, {}, { Origin: origin, 'Sec-Fetch-Site': 'same-origin' });
    expect(rejected.status).toBe(403);
    expect(fixture.sql.prepare('SELECT COUNT(*) AS n FROM oauth_connections').get()?.n).toBe(0);
    // A rejected origin must not consume the legitimate user's approval.
    expect((await approve(c)).status).toBe(200);
  });
  it('cancels without granting access and returns the original state', async () => {
    const response = await approve(await consent(), { decision: 'deny', mailboxId: '' });
    expect(response.status).toBe(200);
    const url = (await callbackURL(response));
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('state')).toBe('client-state');
    expect(fixture.sql.prepare('SELECT COUNT(*) AS n FROM oauth_connections').get()?.n).toBe(0);
  });
});

describe('MCP OAuth tokens and mailbox permissions', () => {
  it('completes discovery, registration, PKCE, refresh and a tool call with the official MCP SDK client', async () => {
    let clientInfo: OAuthClientInformationMixed | undefined, savedTokens: OAuthTokens | undefined;
    let verifier = '', authorizationUrl: URL | undefined;
    const redirect = 'http://127.0.0.1:1455/callback';
    const provider: OAuthClientProvider = {
      redirectUrl: redirect,
      clientMetadata: { client_name: 'SDK interoperability test', redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
      clientInformation: () => clientInfo,
      saveClientInformation: value => { clientInfo = value; },
      tokens: () => savedTokens,
      saveTokens: value => { savedTokens = value; },
      redirectToAuthorization: url => { authorizationUrl = url; },
      saveCodeVerifier: value => { verifier = value; },
      codeVerifier: () => verifier,
    };
    const fetchFn = (url: string | URL, init?: RequestInit) => request(String(url), init);
    expect(await auth(provider, { serverUrl: resource, fetchFn })).toBe('REDIRECT');
    expect(authorizationUrl?.origin).toBe(app);
    const jwt = await session();
    const page = await request(String(authorizationUrl), { headers: { 'cf-access-jwt-assertion': jwt } });
    const html = await page.text();
    const approval = await approve({ client: { id: clientInfo!.client_id, redirect }, verifier, jwt, url: String(authorizationUrl), response: page, html,
      handle: html.match(/name="handle" value="([^"]+)"/)![1], cookie: page.headers.get('set-cookie')!.split(';')[0] });
    expect(approval.status).toBe(200);
    const authorizationCode = (await callbackURL(approval)).searchParams.get('code')!;
    expect(await auth(provider, { serverUrl: resource, authorizationCode, fetchFn })).toBe('AUTHORIZED');
    const initialRefresh = savedTokens!.refresh_token;
    expect(await auth(provider, { serverUrl: resource, fetchFn })).toBe('AUTHORIZED');
    expect(savedTokens!.refresh_token).not.toBe(initialRefresh);
    const client = new McpClient({ name: 'MailHQ integration test', version: '1.0.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(resource), { authProvider: provider, fetch: fetchFn }));
      const result = await client.callTool({ name: 'get_mailbox', arguments: {} });
      expect(JSON.stringify(result)).toContain('research@example.com');
      const search = await client.callTool({ name: 'search_mail', arguments: { query: 'invoice' } });
      expect(search.isError).not.toBe(true);
      expect(search.content).toEqual([{ type: 'text', text: JSON.stringify({ messages: [], total: 0, nextCursor: null }) }]);
      expect((await client.listTools()).tools.map(t => t.name)).not.toContain('send_mail');
    } finally { await client.close(); }
  });
  it('enforces PKCE, client, redirect and resource binding at token exchange', async () => {
    const c = await consent();
    const body = await code(c);
    for (const override of [{ code_verifier: 'wrong' }, { client_id: (await register()).id }, { redirect_uri: 'https://attacker.example/callback' }, { resource: 'https://other.example/mcp' }]) {
      expect((await token({ ...body, ...override })).status).toBe(400);
    }
    expect((await token(body)).status).toBe(200);
    expect((await token(body)).status).toBe(400);
  });
  it('restricts tools and data to the approved mailbox', async () => {
    const granted = await connect();
    expect(granted.scope).not.toContain('mail:send');
    const tools = await (await rpc(granted.access_token)).json() as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map(t => t.name)).toContain('read_mail');
    expect(tools.result.tools.map(t => t.name)).toContain('search_mail');
    expect(tools.result.tools.map(t => t.name)).not.toContain('send_mail');
    const info = await (await rpc(granted.access_token, 'tools/call', { name: 'get_mailbox', arguments: {} })).json() as { result: { content: { text: string }[] } };
    expect(JSON.parse(info.result.content[0].text)).toMatchObject({ id: boxA, permissions: ['read'] });
    fixture.sql.prepare("INSERT INTO messages(id,mailbox_id,thread_id,direction,folder,status,sender,recipients,subject,body_key,size,created_at) VALUES('other-message',?,'other-thread','inbound','inbox','received','sender@example.net','[]','Private','private',10,'2026-10-08')").run(boxB);
    const foreign = await (await rpc(granted.access_token, 'tools/call', { name: 'read_mail', arguments: { messageId: 'other-message' } })).json() as { result: { isError: boolean; content: { text: string }[] } };
    expect(foreign.result.isError).toBe(true);
    expect(JSON.stringify(foreign)).not.toContain('Private');
    const search = await (await rpc(granted.access_token, 'tools/call', { name: 'search_mail', arguments: { query: 'Private' } })).json() as { result: { isError?: boolean; content: { text: string }[] } };
    expect(search.result.isError).not.toBe(true);
    expect(JSON.parse(search.result.content[0].text)).toEqual({ messages: [], total: 0, nextCursor: null });
  });
  it('reuses one sign-in for independent mailbox grants, refreshes and revocation in the same client', async () => {
    const client = await register();
    const sharedSession = await session();
    const first = await connect({ send: 'yes' }, client, sharedSession);
    const second = await connect({ mailboxId: boxB }, client, sharedSession);
    const tools = await (await rpc(first.access_token)).json() as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map(t => t.name)).toContain('send_mail');
    const mailboxId = async (access: string) => {
      const info = await (await rpc(access, 'tools/call', { name: 'get_mailbox', arguments: {} })).json() as { result: { content: { text: string }[] } };
      return JSON.parse(info.result.content[0].text).id;
    };
    expect(await Promise.all([mailboxId(first.access_token), mailboxId(second.access_token)])).toEqual([boxA, boxB]);
    const secondTools = await (await rpc(second.access_token)).json() as { result: { tools: { name: string }[] } };
    expect(secondTools.result.tools.map(t => t.name)).not.toContain('send_mail');
    const refreshed = await token({ grant_type: 'refresh_token', client_id: client.id, refresh_token: first.refresh_token, resource });
    expect(refreshed.status).toBe(200);
    const renewed = await refreshed.json() as { access_token: string; refresh_token: string };
    expect(await mailboxId(renewed.access_token)).toBe(boxA);
    const secondId = fixture.sql.prepare('SELECT id FROM oauth_connections WHERE mailbox_id=?').get(boxB)!.id;
    expect((await request(`${app}/api/oauth/connections/${secondId}`, { method: 'DELETE', headers: { Origin: app, 'cf-access-jwt-assertion': sharedSession } })).status).toBe(200);
    expect((await rpc(second.access_token)).status).toBe(401);
    expect((await token({ grant_type: 'refresh_token', client_id: client.id, refresh_token: second.refresh_token, resource })).status).toBe(400);
    expect(await mailboxId(renewed.access_token)).toBe(boxA);
    expect(fixture.send).not.toHaveBeenCalled();
  });
  it('rotates refresh tokens and honors narrowed token scopes', async () => {
    const granted = await connect({ send: 'yes' });
    const response = await token({ grant_type: 'refresh_token', client_id: granted.client.id, refresh_token: granted.refresh_token, resource, scope: 'mail:read' });
    expect(response.status).toBe(200);
    const next = await response.json() as typeof granted;
    expect(next.refresh_token).not.toBe(granted.refresh_token);
    expect(next.scope).toBe('mail:read');
    const tools = await (await rpc(next.access_token)).json() as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map(t => t.name)).not.toContain('send_mail');
  });
  it('supports send-only approval without granting read access', async () => {
    const granted = await connect({ read: '', send: 'yes' });
    const tools = await (await rpc(granted.access_token)).json() as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map(t => t.name)).toEqual(['get_mailbox', 'send_mail', 'reply_to_mail']);
    const search = await (await rpc(granted.access_token, 'tools/call', { name: 'search_mail', arguments: { query: 'invoice' } })).json() as { result: { isError: boolean } };
    expect(search.result.isError).toBe(true);
  });
  it('advertises three independent permissions and leaves admin unselected on consent', async () => {
    const discovery = await (await request(`${issuer}/.well-known/oauth-authorization-server`)).json() as { scopes_supported: string[] };
    expect(discovery.scopes_supported).toEqual(expect.arrayContaining(['mail:read', 'mail:write', 'mail:admin']));
    const page = await consent();
    expect(page.html).toContain('name="admin" value="yes">');
    expect(page.html).not.toContain('name="admin" value="yes" checked');
    const granted = await connect({ read: '', admin: 'yes' });
    expect(granted.scope).toContain('mail:admin');
    const tools = await (await rpc(granted.access_token)).json() as { result: { tools: { name: string }[] } };
    const names = tools.result.tools.map(t => t.name);
    expect(names).toEqual(expect.arrayContaining(['create_ai_filter', 'update_ai_filter', 'delete_ai_filter', 'list_ai_filters', 'update_mailbox_settings']));
    for (const name of ['read_mail', 'search_mail', 'send_mail', 'run_ai_filter', 'get_ai_filter_results']) expect(names).not.toContain(name);
    const created = await (await rpc(granted.access_token, 'tools/call', { name: 'create_ai_filter', arguments: { name: 'Interviews', instructions: 'Actual interview invitations' } })).json() as { result: { content: { text: string }[]; isError?: boolean } };
    expect(created.result.isError).not.toBe(true);
    const filter = JSON.parse(created.result.content[0].text).filter;
    expect(filter.mailbox_id).toBe(boxA);
    const changed = await (await rpc(granted.access_token, 'tools/call', { name: 'update_mailbox_settings', arguments: { name: 'Hiring inbox' } })).json() as { result: { isError?: boolean } };
    expect(changed.result.isError).not.toBe(true);
    expect(fixture.sql.prepare('SELECT name FROM mailboxes WHERE id=?').get(boxA)?.name).toBe('Hiring inbox');
  });
  it('requires both admin and read for scans and removes admin tools when a token is narrowed', async () => {
    const granted = await connect({ admin: 'yes' });
    const tools = await (await rpc(granted.access_token)).json() as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map(t => t.name)).toContain('run_ai_filter');
    const response = await token({ grant_type: 'refresh_token', client_id: granted.client.id, refresh_token: granted.refresh_token, resource, scope: 'mail:read' });
    expect(response.status).toBe(200);
    const next = await response.json() as typeof granted;
    const restricted = await (await rpc(next.access_token)).json() as typeof tools;
    for (const name of ['create_ai_filter', 'run_ai_filter', 'update_mailbox_settings']) expect(restricted.result.tools.map(t => t.name)).not.toContain(name);
    const denied = await (await rpc(next.access_token, 'tools/call', { name: 'list_ai_filters', arguments: {} })).json() as { result: { isError: boolean } };
    expect(denied.result.isError).toBe(true);
  });
  it('supports WRITE approval while preserving old SEND grants without adding ADMIN', async () => {
    for (const permission of ['write', 'send']) {
      const granted = await connect({ read: '', [permission]: 'yes' });
      const tools = await (await rpc(granted.access_token)).json() as { result: { tools: { name: string }[] } };
      expect(tools.result.tools.map(t => t.name)).toEqual(['get_mailbox', 'send_mail', 'reply_to_mail']);
      const escalated = await token({ grant_type: 'refresh_token', client_id: granted.client.id, refresh_token: granted.refresh_token, resource, scope: 'mail:admin' });
      expect(escalated.status).toBe(400);
    }
  });
  it.each(['revoked', 'expired', 'paused'])('blocks access and refresh when %s', async mode => {
    const granted = await connect();
    if (mode === 'revoked') fixture.sql.exec("UPDATE oauth_connections SET revoked_at='2020-01-01'");
    if (mode === 'expired') fixture.sql.exec("UPDATE oauth_connections SET expires_at='2020-01-01'");
    if (mode === 'paused') fixture.sql.exec("UPDATE mailboxes SET status='paused'");
    expect((await rpc(granted.access_token)).status).toBe(401);
    const refreshed = await token({ grant_type: 'refresh_token', client_id: granted.client.id, refresh_token: granted.refresh_token, resource });
    expect(refreshed.status).toBe(400);
    expect(await refreshed.json()).toMatchObject({ error: 'invalid_grant' });
  });
  it('lists and revokes only connections belonging to the signed-in owner', async () => {
    const granted = await connect();
    const id = fixture.sql.prepare('SELECT id FROM oauth_connections').get()!.id as string;
    const headers = { 'cf-access-jwt-assertion': await session(), Origin: app };
    const response = await request(`${app}/api/oauth/connections`, { headers });
    expect(await response.json()).toMatchObject({ connections: [{ id, scopes: ['read'], address: 'research@example.com' }] });
    const wrongOwner = await request(`${app}/api/oauth/connections/${id}`, { method: 'DELETE', headers: { ...headers, 'cf-access-jwt-assertion': await session('other@example.net') } });
    expect(wrongOwner.status).toBe(404);
    expect((await request(`${app}/api/oauth/connections/${id}`, { method: 'DELETE', headers })).status).toBe(200);
    expect((await rpc(granted.access_token)).status).toBe(401);
    expect((await token({ grant_type: 'refresh_token', client_id: granted.client.id, refresh_token: granted.refresh_token })).status).toBe(400);
  });
  it('rejects a code if its connection was revoked before the first token exchange', async () => {
    const body = await code(await consent());
    fixture.sql.exec("UPDATE oauth_connections SET revoked_at='2020-01-01'");
    expect((await token(body)).status).toBe(400);
  });
  it('keeps existing manual mailbox tokens working', async () => {
    const access = `mhq_${secret()}`;
    fixture.sql.prepare('INSERT INTO agent_tokens(id,mailbox_id,name,token_hash,prefix,scopes,expires_at) VALUES(?,?,?,?,?,?,?)')
      .run(crypto.randomUUID(), boxA, 'Existing agent', await hash(access), access.slice(0, 8), '["read"]', '2099-01-01');
    expect((await rpc(access)).status).toBe(200);
  });
});

describe('Agent Vault OAuth isolation', () => {
  const vaultIssuer = 'https://vault.mail.example.com', vaultResource = `${vaultIssuer}/vault/mcp`;
  const vaultService = '10000000-0000-4000-8000-000000000001';
  beforeEach(async () => {
    const { readFileSync } = await import('node:fs');
    fixture.sql.exec(readFileSync('migrations/0010_agent_vault.sql', 'utf8'));
    fixture.sql.exec(readFileSync('migrations/0011_vault_website_policy.sql', 'utf8'));
    fixture.sql.exec(readFileSync('migrations/0012_vault_pairing_inbox.sql', 'utf8'));
    fixture.sql.exec(readFileSync('migrations/0013_vault_password_policy.sql', 'utf8'));
    fixture.sql.exec(readFileSync('migrations/0014_vault_reset_permission.sql', 'utf8'));
    fixture.env.VAULT_MCP_HOST = 'vault.mail.example.com';
    fixture.sql.prepare('INSERT INTO users(id) VALUES(?)').run('owner@example.net');
    fixture.sql.prepare('INSERT INTO vault_services(id,owner_id,service_key,origin) VALUES(?,?,?,?)').run(vaultService,'owner@example.net','example','https://example.com');
  });
  async function vaultConnect(allWebsites = false) {
    const reg = await request(`${vaultIssuer}/oauth/register`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({client_name:'Grok vault test',redirect_uris:['http://127.0.0.1:1455/callback'],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']})});
    expect(reg.status,await reg.clone().text()).toBe(201);
    const client = await reg.json() as {client_id:string}, verifier=secret(), jwt=await session();
    const query=new URLSearchParams({client_id:client.client_id,redirect_uri:'http://127.0.0.1:1455/callback',response_type:'code',resource:vaultResource,scope:'vault:list vault:create vault:use offline_access',state:'vault-state',code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')});
    const page=await request(`${app}/vault/oauth/authorize?${query}`,{headers:{'cf-access-jwt-assertion':jwt}});
    const html=await page.text();expect(page.status,html).toBe(200);expect(html).toContain('Agent Vault');expect(html).not.toContain('name="mailboxId"');
    const handle=html.match(/name="handle" value="([^"]+)"/)![1];
    expect(html).toContain('All websites except blocked domains');
    expect(html).not.toContain('checked');
    const form=new URLSearchParams({handle,decision:'approve'});form.append('permission',`${allWebsites ? '*' : vaultService}:create`);form.append('permission',`${allWebsites ? '*' : vaultService}:fill`);
    const approved=await request(`${app}/vault/oauth/authorize`,{method:'POST',headers:{Origin:app,'Content-Type':'application/x-www-form-urlencoded','cf-access-jwt-assertion':jwt,Cookie:page.headers.get('set-cookie')!.split(';')[0]},body:form});
    const callback=await callbackURL(approved);
    const exchanged=await request(`${vaultIssuer}/oauth/token`,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:client.client_id,redirect_uri:'http://127.0.0.1:1455/callback',code:callback.searchParams.get('code')!,code_verifier:verifier,resource:vaultResource})});
    expect(exchanged.status,await exchanged.clone().text()).toBe(200);return exchanged.json() as Promise<{access_token:string;refresh_token:string}>;
  }
  async function vaultRpc(token:string){return request(vaultResource,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});}
  it('uses separate discovery and PKCE consent, and exposes the extension capability tools',async()=>{
    const metadata=await (await request(`${vaultIssuer}/.well-known/oauth-protected-resource/vault/mcp`)).json();expect(metadata).toMatchObject({resource:vaultResource,authorization_servers:[vaultIssuer]});
    const tokens=await vaultConnect();const result=await vaultRpc(tokens.access_token);expect(result.status).toBe(200);const text=await result.text();expect(text).toContain('vault_request_fill');expect(text).not.toContain('send_mail');
  });
  it('rejects email tokens at the vault and vault tokens at the email endpoint',async()=>{
    const email=await connect(),vault=await vaultConnect();expect((await vaultRpc(email.access_token)).status).toBe(401);expect((await rpc(vault.access_token)).status).toBe(401);
  });
  it('revokes vault connections immediately without revoking the email connection',async()=>{
    const email=await connect(),vault=await vaultConnect();fixture.sql.exec("UPDATE vault_connections SET revoked_at='2026-10-19T00:00:00Z'");expect((await vaultRpc(vault.access_token)).status).toBe(401);expect((await rpc(email.access_token)).status).toBe(200);
  });
  it('can consent to all unblocked websites with no configured services',async()=>{
    fixture.sql.exec('DELETE FROM vault_services');
    const tokens=await vaultConnect(true);
    expect((await vaultRpc(tokens.access_token)).status).toBe(200);
    expect(fixture.sql.prepare('SELECT operation FROM vault_all_websites_permissions ORDER BY operation').all()).toEqual([{operation:'create'},{operation:'fill'}]);
    expect(fixture.sql.prepare('SELECT * FROM vault_permissions').all()).toEqual([]);
  });
  it('does not add all-websites access to an individual-website consent',async()=>{
    await vaultConnect();
    expect(fixture.sql.prepare('SELECT * FROM vault_all_websites_permissions').all()).toEqual([]);
  });
});

describe('Agent Vault owner reveal',()=>{
  const service='10000000-0000-4000-8000-000000000001',account='40000000-0000-4000-8000-000000000001',marker='SYNTHETIC_OWNER_REVEAL_SECRET';
  beforeEach(async()=>{
    const {readFileSync}=await import('node:fs');fixture.sql.exec(readFileSync('migrations/0010_agent_vault.sql','utf8'));
    fixture.env.VAULT_ENCRYPTION_KEY=btoa(String.fromCharCode(...randomBytes(32)));fixture.env.VAULT_KEY_ID='v1';fixture.env.VAULT_REVEAL_AUD='separate-reveal-audience';
    fixture.sql.prepare('INSERT INTO users(id) VALUES(?)').run('owner@example.net');fixture.sql.prepare('INSERT INTO vault_services(id,owner_id,service_key,origin) VALUES(?,?,?,?)').run(service,'owner@example.net','example','https://example.com');
    const {encryptCredential}=await import('../worker/src/vault-crypto');const cipher=await encryptCredential(fixture.env,'owner@example.net',account,service,1,{username:'owner-user',password:marker});
    fixture.sql.prepare('INSERT INTO vault_accounts(id,owner_id,service_id,label,ciphertext) VALUES(?,?,?,?,?)').run(account,'owner@example.net',service,'test-account',cipher);
  });
  async function revealSession(email='owner@example.net'){
    return new SignJWT({email,type:'app'}).setProtectedHeader({alg:'RS256',kid:'oauth-test-key'}).setJti(crypto.randomUUID()).setIssuer(fixture.env.ACCESS_TEAM_DOMAIN).setAudience(fixture.env.VAULT_REVEAL_AUD!).setSubject(email).setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
  }
  it('requires a separate Access audience, ownership, exact session and one-use confirmation',async()=>{
    const url=`${app}/vault/reveal?account=${account}`;
    expect((await request(url,{headers:{'cf-access-jwt-assertion':await session()}})).status).toBe(403);
    expect((await request(url,{headers:{'cf-access-jwt-assertion':await revealSession('other@example.net')}})).status).toBe(403);
    const jwt=await revealSession(),page=await request(url,{headers:{'cf-access-jwt-assertion':jwt}}),html=await page.text();expect(page.status).toBe(200);expect(html).not.toContain(marker);const nonce=html.match(/name="nonce" value="([^"]+)"/)![1];
    const submit=(assertion:string)=>request(url,{method:'POST',headers:{Origin:app,'Content-Type':'application/x-www-form-urlencoded','cf-access-jwt-assertion':assertion},body:new URLSearchParams({nonce,mode:'export'})});
    expect((await submit(await revealSession())).status).toBe(403);
    const exported=await submit(jwt);expect(exported.status).toBe(200);expect(exported.headers.get('cache-control')).toBe('no-store');expect(exported.headers.get('content-disposition')).toContain('attachment');expect(await exported.text()).toContain(marker);
    expect((await submit(jwt)).status).toBe(403);expect(JSON.stringify(fixture.sql.prepare('SELECT * FROM vault_events').all())).not.toContain(marker);
  });
});
