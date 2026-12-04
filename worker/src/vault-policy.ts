import { VaultError, serviceOrigin } from '../../vault-shared/protocol';
import type { Env } from './model';

// Bare hostnames only. URL canonicalization also normalizes IDNs and IPv4
// spellings. Paths, credentials, ports and wildcard syntax are not policy.
export function blockedDomain(value: string) {
  try {
    const raw = value.trim();
    if (!raw || raw.length > 253 || /[\s/@?#\\*%]/u.test(raw)) throw new Error();
    if (raw.includes(':') && !/^\[[0-9a-f:]+\]$/i.test(raw)) throw new Error();
    const host = new URL(`https://${raw}`).hostname.toLowerCase().replace(/\.$/, '');
    if (
      !host.startsWith('[') &&
      !host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    )
      throw new Error();
    return host;
  } catch {
    throw new VaultError('INVALID_DOMAIN');
  }
}

// Callers supply source-code SQL aliases, never user input. Origins are stored
// in URL-canonical HTTPS form. Strip a port and DNS trailing dot for policy;
// credential delivery still requires the unchanged exact origin.
export function unblockedWebsiteSql(service = 's') {
  const origin = `${service}.origin`;
  const host = `lower(rtrim(CASE WHEN substr(${origin},9,1)='['
    THEN substr(${origin},9,instr(${origin},']')-8)
    WHEN instr(substr(${origin},9),':')>0 THEN substr(${origin},9,instr(substr(${origin},9),':')-1)
    ELSE substr(${origin},9) END,'.'))`;
  return `NOT EXISTS(SELECT 1 FROM vault_blocked_domains b WHERE b.owner_id=${service}.owner_id
    AND (${host}=b.domain OR substr(${host},-length(b.domain)-1)='.'||b.domain))`;
}

export function permittedOperationSql(service = 's', connection = 'c', operation = '?') {
  return `(EXISTS(SELECT 1 FROM vault_permissions p WHERE p.service_id=${service}.id
    AND p.connection_id=${connection}.id AND p.operation=${operation})
    OR EXISTS(SELECT 1 FROM vault_all_websites_permissions g
    WHERE g.connection_id=${connection}.id AND g.operation=${operation}))`;
}

export async function checkWebsitePolicy(env: Env, owner: string, origin: string) {
  const host = new URL(serviceOrigin(origin)).hostname.toLowerCase().replace(/\.$/, '');
  const blocked = await env.DB.prepare(
    `SELECT domain FROM vault_blocked_domains
    WHERE owner_id=? AND (?=domain OR substr(?,-length(domain)-1)='.'||domain) LIMIT 1`,
  )
    .bind(owner, host, host)
    .first();
  if (blocked) throw new VaultError('WEBSITE_BLOCKED', 403);
}
