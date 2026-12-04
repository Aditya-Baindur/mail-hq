import { AppError, type Env, type Principal } from './model';

export function canManageCdn(env: Env, principal: Principal) {
  return !!env.CDN && !!principal.isAdmin && !!env.OWNER_EMAIL && principal.actor === env.OWNER_EMAIL.trim().toLowerCase();
}

export async function handleCdn(request: Request, env: Env, principal: Principal) {
  if (!principal.isAdmin || !env.OWNER_EMAIL || principal.actor !== env.OWNER_EMAIL.trim().toLowerCase())
    throw new AppError(403, 'Only the Mail HQ owner can manage the CDN.');
  if (!env.CDN) throw new AppError(503, 'CDN management is not connected to this installation.');
  const incoming = new URL(request.url), path = incoming.pathname.slice('/api/cdn'.length);
  let target: string;
  if (path === '/setup') target = '/setup';
  else if (/^\/(tokens|connections)(\/[a-f0-9-]{36})?$/.test(path) || path === '/activity') target = '/api' + path;
  else if (['/me', '/files', '/info', '/object', '/upload', '/copy', '/move', '/delete', '/folders'].includes(path)) target = '/agent/v1' + path;
  else throw new AppError(404, 'CDN endpoint not found.');
  const headers = new Headers({ 'x-cdn-owner': principal.actor });
  for (const name of ['content-type', 'content-length', 'if-match']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // No user-supplied identity, cookies or authorization header crosses the binding.
  // Streaming retains the existing CDN upload limit and avoids buffering files.
  const forwarded = new Request(`https://cdn-management.internal${target}${incoming.search}`, request);
  for (const name of [...forwarded.headers.keys()]) forwarded.headers.delete(name);
  headers.forEach((value, name) => forwarded.headers.set(name, value));
  return env.CDN.fetch(forwarded);
}
