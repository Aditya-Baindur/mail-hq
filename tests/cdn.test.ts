import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { fetchApi } from '../worker/src/index';
import { handleCdn } from '../worker/src/cdn';
import { setup } from './helpers';
let f: ReturnType<typeof setup>;
let pair: Awaited<ReturnType<typeof generateKeyPair>>, jwk: Awaited<ReturnType<typeof exportJWK>>;
beforeAll(async () => { pair = await generateKeyPair('RS256'); jwk = { ...await exportJWK(pair.publicKey), kid: 'cdn-test', alg: 'RS256' }; });
beforeEach(() => {
  f = setup(); f.env.LOCAL_DEV = undefined;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (String(input) === f.env.ACCESS_TEAM_DOMAIN + '/cdn-cgi/access/certs') return Response.json({ keys: [jwk] });
    throw new Error('Unexpected network request');
  });
});
afterEach(() => { f.close(); vi.restoreAllMocks(); });
async function session(email = 'owner@example.net') {
  return new SignJWT({ email, type: 'app' }).setProtectedHeader({ alg: 'RS256', kid: 'cdn-test' }).setIssuer(f.env.ACCESS_TEAM_DOMAIN)
    .setAudience(f.env.ACCESS_AUD).setSubject(email).setIssuedAt().setExpirationTime('5m').sign(pair.privateKey);
}
async function request(path = '/files', options: RequestInit = {}, email?: string) {
  return fetchApi(new Request(f.env.APP_ORIGIN + '/api/cdn' + path, { ...options, headers: { 'cf-access-jwt-assertion': await session(email), origin: f.env.APP_ORIGIN, ...options.headers } }), f.env, { waitUntil() {} } as unknown as ExecutionContext);
}
describe('owner-only CDN integration', () => {
  it('requires an authenticated owner even when the caller supplies a forged forwarding identity', async () => {
    const forwarded = vi.fn(); f.env.CDN = { fetch: forwarded } as unknown as Fetcher;
    expect((await request('/files', { headers: { 'x-cdn-owner': 'owner@example.net' } }, 'other@example.net'))?.status).toBe(403);
    expect((await request('/files', { headers: { 'cf-access-jwt-assertion': 'forged' } }))?.status).toBe(401);
    expect(forwarded).not.toHaveBeenCalled();
  });
  it('rejects a cross-origin mutation before contacting the CDN', async () => {
    const forwarded = vi.fn(); f.env.CDN = { fetch: forwarded } as unknown as Fetcher;
    expect((await request('/delete', { method: 'POST', headers: { origin: 'https://cdn.example.com' }, body: '{}' }))?.status).toBe(403);
    expect(forwarded).not.toHaveBeenCalled();
  });
  it('reports an unconfigured installation without contacting the public CDN', async () => {
    expect((await request())?.status).toBe(503);
  });
  it('streams uploads, forwards conditional headers, and replaces user-supplied credentials', async () => {
    const forwarded = vi.fn(async (input: Request) => {
      expect(input.url).toBe('https://cdn-management.internal/agent/v1/object?key=images%2Ftest.bin');
      expect(input.headers.get('x-cdn-owner')).toBe('owner@example.net');
      expect(input.headers.get('authorization')).toBeNull(); expect(input.headers.get('cookie')).toBeNull();
      expect(input.headers.get('cf-access-jwt-assertion')).toBeNull(); expect(input.headers.get('if-match')).toBe('original-etag');
      expect(Array.from(new Uint8Array(await input.arrayBuffer()))).toEqual([0, 1, 255]);
      return Response.json({ key: 'images/test.bin' }, { status: 201 });
    }); f.env.CDN = { fetch: forwarded } as unknown as Fetcher;
    const response = await request('/object?key=images%2Ftest.bin', { method: 'PUT', body: new Uint8Array([0, 1, 255]), headers: {
      'x-cdn-owner': 'attacker@example.net', authorization: 'Bearer forged', cookie: 'secret-cookie', 'content-type': 'application/octet-stream', 'if-match': 'original-etag',
    } });
    expect(response?.status).toBe(201); expect(forwarded).toHaveBeenCalledOnce();
  });
  it('only forwards the explicitly supported file and connection endpoints', async () => {
    const forwarded = vi.fn(async () => Response.json({ connections: [] })); f.env.CDN = { fetch: forwarded } as unknown as Fetcher;
    expect((await request('/connections'))?.status).toBe(200); expect((forwarded.mock.calls[0] as unknown as [Request])[0].url).toBe('https://cdn-management.internal/api/connections');
    expect((await request('/oauth/authorize'))?.status).toBe(404); expect((await request('/unknown'))?.status).toBe(404);
    expect(forwarded).toHaveBeenCalledOnce();
  });
  it('never turns the local development identity into production CDN access', async () => {
    f.env.CDN = { fetch: vi.fn() } as unknown as Fetcher; f.env.LOCAL_DEV = 'true';
    await expect(handleCdn(new Request('http://localhost/api/cdn/files'), f.env, { actor: 'local-development', isAdmin: true, scopes: ['admin'] })).rejects.toThrow('Only the Mail HQ owner');
  });
});
