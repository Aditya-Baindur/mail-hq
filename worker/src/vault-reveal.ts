import { z } from 'zod';
import { checkOrigin, dashboardAuth } from './auth';
import { accountPrincipal } from './accounts';
import { hash, limitedBody, now, rateLimit, uid, type Env } from './model';
import { decryptCredential } from './vault-crypto';
import { vaultEvent, type VaultAccount } from './vault';
import { VaultError } from '../../vault-shared/protocol';
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export async function handleVaultReveal(request: Request, env: Env) {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'Content-Type': 'text/html; charset=utf-8',
  });
  try {
    // A distinct path-scoped Access application is required; ordinary dashboard
    // assertions cannot reveal credentials. Configure MFA on this application.
    if (!env.VAULT_REVEAL_AUD || !request.headers.get('cf-access-jwt-assertion'))
      throw new VaultError('REVEAL_NOT_CONFIGURED', 403);
    const p = await accountPrincipal(
      env,
      await dashboardAuth(request, {
        ...env,
        ACCESS_AUD: env.VAULT_REVEAL_AUD,
        LOCAL_DEV: 'false',
      }),
    );
    checkOrigin(request, env);
    await rateLimit(env, `vault:reveal:${p.userId}`, 10);
    const url = new URL(request.url),
      id = z.string().uuid().parse(url.searchParams.get('account'));
    const account = await env.DB.prepare(
      "SELECT * FROM vault_accounts WHERE id=? AND owner_id=? AND state!='deleted'",
    )
      .bind(id, p.userId!)
      .first<VaultAccount>();
    if (!account?.ciphertext) throw new VaultError('NOT_FOUND', 404);
    const session = await hash(request.headers.get('cf-access-jwt-assertion')!);
    if (request.method === 'GET') {
      const nonce = uid();
      await env.DB.prepare('DELETE FROM vault_reveals WHERE expires_at<=?').bind(now()).run();
      await env.DB.prepare('INSERT INTO vault_reveals VALUES(?,?,?,?,?)')
        .bind(nonce, p.userId!, id, session, new Date(Date.now() + 120000).toISOString())
        .run();
      return new Response(
        `<meta name="viewport" content="width=device-width"><title>Reveal credential · Agent Vault</title><style>body{font:16px/1.6 system-ui;max-width:640px;margin:48px auto;padding:24px}button{padding:12px;margin:8px}</style><h1>Reveal ${esc(account.label)}</h1><p>This displays your saved credentials in this browser. Anyone controlling this browser can read them. Close this tab when finished.</p><form method="post"><input type="hidden" name="nonce" value="${nonce}"><button name="mode" value="reveal">Reveal credential</button><button name="mode" value="export">Download credential JSON</button></form>`,
        { headers },
      );
    }
    if (request.method !== 'POST') throw new VaultError('INVALID_REQUEST');
    const form = new URLSearchParams(new TextDecoder().decode(await limitedBody(request, 1024)));
    const mode = z.enum(['reveal', 'export']).parse(form.get('mode')),
      nonce = z.string().uuid().parse(form.get('nonce'));
    if (
      !(await env.DB.prepare(
        'DELETE FROM vault_reveals WHERE id=? AND owner_id=? AND account_id=? AND session_hash=? AND expires_at>? RETURNING id',
      )
        .bind(nonce, p.userId!, id, session, now())
        .first())
    )
      throw new VaultError('CONFIRMATION_EXPIRED', 403);
    const current = await decryptCredential(
      env,
      p.userId!,
      id,
      account.service_id,
      account.version,
      account.ciphertext,
    );
    const pending = account.pending_ciphertext
      ? await decryptCredential(
          env,
          p.userId!,
          id,
          account.service_id,
          account.version + 1,
          account.pending_ciphertext,
        )
      : undefined;
    await vaultEvent(
      env,
      p.userId!,
      p.actor,
      `credential.${mode}`,
      'succeeded',
      account.service_id,
      id,
      true,
    );
    const data = JSON.stringify(
      { label: account.label, current, ...(pending ? { pending } : {}) },
      null,
      2,
    );
    if (mode === 'export') {
      headers.set('Content-Type', 'application/json');
      headers.set('Content-Disposition', 'attachment; filename="agent-vault-credential.json"');
      return new Response(data, { headers });
    }
    return new Response(
      `<title>Credential · Agent Vault</title><meta name="referrer" content="no-referrer"><h1>${esc(account.label)}</h1><p>Close this tab when finished.</p><pre>${esc(data)}</pre>`,
      { headers },
    );
  } catch {
    return new Response(
      'Credential access denied. Use the owner verification flow and try again.',
      { status: 403, headers },
    );
  }
}
