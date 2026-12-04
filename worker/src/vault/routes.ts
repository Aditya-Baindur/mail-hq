import { Hono } from 'hono';
import { z } from 'zod';
import { AppError, limitedBody, type Env, type Principal } from '../model';
import { decidePairing, handleExtension, registerExtension } from './extension';
import { handleVaultOAuth, revokeVaultAccess } from './oauth';
import { PASSWORD_MAX } from './password';
import { commitPending, decideApproval, setOwnerPassword, vaultDashboard } from './service';

type VaultApp = Hono<{ Bindings: Env; Variables: { principal: Principal } }>;

async function readJson(request: Request) {
  try {
    return JSON.parse(new TextDecoder().decode(await limitedBody(request))) as unknown;
  } catch {
    throw new AppError(400, 'Invalid JSON');
  }
}

export function registerVaultRoutes(app: VaultApp) {
  app.get('/api/vault', async (c) => c.json(await vaultDashboard(c.env, c.get('principal'))));
  app.post('/api/vault/accounts/:id/password', async (c) => {
    const accountId = z.string().uuid().parse(c.req.param('id'));
    const parsed = z
      .object({
        password: z.string().min(1).max(PASSWORD_MAX),
        confirm: z.string().min(1).max(PASSWORD_MAX),
      })
      .strict()
      .safeParse(await readJson(c.req.raw));
    if (!parsed.success) throw new AppError(400, 'Password is invalid');
    return c.json(
      await setOwnerPassword(
        c.env,
        c.get('principal'),
        accountId,
        parsed.data.password,
        parsed.data.confirm,
      ),
    );
  });
  app.post('/api/vault/accounts/:id/commit', async (c) => {
    const accountId = z.string().uuid().parse(c.req.param('id'));
    return c.json(await commitPending(c.env, c.get('principal'), accountId));
  });
  app.post('/api/vault/approvals/:id', async (c) => {
    const approvalId = z.string().uuid().parse(c.req.param('id'));
    const parsed = z
      .object({ decision: z.enum(['approve', 'deny']) })
      .strict()
      .safeParse(await readJson(c.req.raw));
    if (!parsed.success) throw new AppError(400, 'Invalid request');
    return c.json(
      await decideApproval(c.env, c.get('principal'), approvalId, parsed.data.decision),
    );
  });
  app.post('/api/vault/pairings/:id', async (c) => {
    const pairingId = z.string().uuid().parse(c.req.param('id'));
    const parsed = z
      .object({
        decision: z.enum(['approve', 'deny', 'revoke']),
        allWebsites: z.boolean().optional(),
      })
      .strict()
      .safeParse(await readJson(c.req.raw));
    if (!parsed.success) throw new AppError(400, 'Invalid request');
    return c.json(
      await decidePairing(
        c.env,
        c.get('principal'),
        pairingId,
        parsed.data.decision,
        parsed.data.allWebsites === true,
      ),
    );
  });
  app.delete('/api/vault/connections/:id', async (c) => {
    const connectionId = z.string().uuid().parse(c.req.param('id'));
    return c.json(await revokeVaultAccess(c.env, c.get('principal'), connectionId));
  });
}

export async function handleVaultRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response | null> {
  const url = new URL(request.url);
  const onVaultHost = !!env.VAULT_HOST && url.hostname === env.VAULT_HOST;
  const authorize = url.origin === env.APP_ORIGIN && url.pathname === '/vault/oauth/authorize';
  if (!onVaultHost && !authorize) return null;
  if (onVaultHost && url.pathname === '/vault/extension/register' && request.method === 'POST')
    return registerExtension(request, env);
  if (onVaultHost && url.pathname === '/vault/extension' && request.method === 'POST')
    return handleExtension(request, env);
  if (!env.VAULT_HOST)
    return new Response('Vault host is not configured.', {
      status: 404,
      headers: { 'Cache-Control': 'no-store' },
    });
  return handleVaultOAuth(request, env, ctx);
}
