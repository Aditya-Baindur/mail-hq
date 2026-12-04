'use client';
import { useCallback, useEffect, useState } from 'react';
import { KeyRound, Plus, RefreshCw, ShieldCheck, Unplug } from 'lucide-react';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Badge } from './ui/badge';
import { Checkbox } from './ui/checkbox';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';
import { api, dateLabel, ErrorNote, Modal, Spinner } from './shared';

type Service = {
  id: string;
  service_key: string;
  origin: string;
  enabled: number;
  password_length: number;
  password_policy?: string | null;
};
type Account = {
  id: string;
  service_id: string;
  label: string;
  state: string;
  version: number;
  last_used_at: string | null;
};
type Connection = { id: string; name: string; expires_at: string; revoked_at: string | null };
type Permission = { connection_id: string; service_id: string; operation: string };
type Approval = {
  id: string;
  connection_id: string;
  service_id: string;
  account_id: string;
  operation: string;
  expires_at: string;
};
type Extension = {
  id: string;
  extension_id: string;
  fingerprint: string;
  expires_at: string;
  revoked_at: string | null;
  all_websites: number;
  device_name: string;
};
type Activity = {
  id: string;
  actor: string;
  service_id: string | null;
  account_id: string | null;
  operation: string;
  outcome: string;
  approval_required: number;
  created_at: string;
};
type Data = {
  services: Service[];
  accounts: Account[];
  connections: Connection[];
  permissions: Permission[];
  requests: Approval[];
  events: Activity[];
  extensions: Extension[];
  mcpUrl: string | null;
  revealEnabled: boolean;
  blockedDomains: string[];
  pendingPairings: Pairing[];
  pairingEmail: string;
};
type Pairing = {
  id: string;
  extension_id: string;
  fingerprint: string;
  expires_at: string;
  device_name: string;
  created_at: string;
};
export function passwordChangeBody(password: string, confirm: string) {
  if (!password || !confirm)
    return { ok: false as const, error: 'Enter the password in both fields.' };
  if (password !== confirm) return { ok: false as const, error: 'Those passwords do not match.' };
  if (password.length < 8 || password.length > 64)
    return { ok: false as const, error: 'Password must be 8 to 64 characters.' };
  return { ok: true as const, body: { password, confirm } };
}
export function AgentVault() {
  const [data, setData] = useState<Data | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  const [modal, setModal] = useState<'service' | 'credential' | null>(null),
    [serviceId, setServiceId] = useState(''),
    [label, setLabel] = useState(''),
    [username, setUsername] = useState(''),
    [email, setEmail] = useState(''),
    [password, setPassword] = useState(''),
    [apiCredential, setApiCredential] = useState(''),
    [origin, setOrigin] = useState(''),
    [length, setLength] = useState(32),
    [importing, setImporting] = useState(false);
  const [confirm, setConfirm] = useState<{
    account: Account;
    operation: 'rotate' | 'delete';
  } | null>(null);
  const [setPasswordFor, setSetPasswordFor] = useState<Account | null>(null),
    [newPassword, setNewPassword] = useState(''),
    [confirmPassword, setConfirmPassword] = useState('');
  const [pairing, setPairing] = useState<Pairing | null>(null),
    [pairServices, setPairServices] = useState<string[]>([]),
    [pairAll, setPairAll] = useState(false),
    [fingerprintChecked, setFingerprintChecked] = useState(false),
    [blockDomain, setBlockDomain] = useState('');
  const [tab, setTab] = useState('accounts');
  const extensionGuide = 'https://github.com/Aditya-Baindur/mail-hq/blob/main/docs/agent-vault.md#install-and-pair-chrome';
  const openWebsite = () => {
    setError('');
    setLabel('');
    setOrigin('');
    setLength(32);
    setModal('service');
  };
  const openCredential = () => {
    setError('');
    setServiceId(data?.services.find((s) => s.enabled)?.id || '');
    setLabel('');
    setUsername('');
    setEmail('');
    setPassword('');
    setApiCredential('');
    setImporting(false);
    setModal('credential');
  };
  const refresh = useCallback(async () => {
    try {
      setData(await api<Data>('/vault'));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 15000);
    return () => clearInterval(timer);
  }, [refresh]);
  useEffect(() => {
    const load = () => {
      const query = window.location.hash.split('?')[1] || '',
        id = new URLSearchParams(query).get('pair');
      if (id)
        void api<Pairing>(`/vault/pairings/${encodeURIComponent(id)}`)
          .then((value) => {
            setPairing(value);
            setPairServices([]);
            setPairAll(false);
            setFingerprintChecked(false);
          })
          .catch((e) => setError(e.message));
    };
    load();
    window.addEventListener('hashchange', load);
    return () => window.removeEventListener('hashchange', load);
  }, []);
  async function run(fn: () => Promise<unknown>, message = 'Saved') {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      setNotice(message);
      await refresh();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }
  const mutate = async (path: string, body: unknown, method = 'POST') => {
    const result = await api<{ status?: string; code?: string }>(`/vault${path}`, {
      method,
      body: JSON.stringify(body),
    });
    if (result.status === 'failed') throw new Error(result.code || 'Vault operation failed');
    return result;
  };
  const service = (id: string | null) => data?.services.find((s) => s.id === id);
  const isBlocked = (origin: string) => {
    const host = new URL(origin).hostname.toLowerCase().replace(/\.$/, '');
    return data?.blockedDomains?.some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    );
  };
  const account = (id: string | null) => data?.accounts.find((a) => a.id === id);
  const actor = (id: string) =>
    data?.connections.find((c) => c.id === id)?.name ||
    (id.startsWith('extension:')
      ? 'Chrome extension'
      : id.includes('@') || id === 'local-development'
        ? 'Owner'
        : 'Owner dashboard');
  if (!data)
    return (
      <div className="p-6">
        <ErrorNote message={error} />
        {!error && <Spinner />}
      </div>
    );
  const hasWebsites = data.services.length > 0;
  const hasEnabledWebsite = data.services.some((s) => s.enabled);
  const setupAction = !hasWebsites ? openWebsite : hasEnabledWebsite ? openCredential : () => setTab('services');
  const setupActionLabel = !hasWebsites ? 'Add website' : hasEnabledWebsite ? 'New credential' : 'Review websites';
  return (
    <div className="vault-page flex-1 overflow-auto p-5 sm:p-8">
      <div className="vault-page-inner mx-auto max-w-5xl space-y-6">
        <div className="vault-heading flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
              <KeyRound size={22} />
              Agent Vault
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Save credentials, pair your browser, and choose what your agents can access.
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refresh()}
            aria-label="Refresh vault"
          >
            <RefreshCw size={15} />
          </Button>
        </div>
        {!modal && !confirm && !setPasswordFor && <ErrorNote message={error} />}
        {notice && (
          <p className="text-sm" role="status">
            {notice}
          </p>
        )}
        {data.pendingPairings?.length ? <section
          className="vault-approvals border p-5 space-y-3"
          aria-label="Pending browser approvals"
        >
          <h2 className="flex items-center gap-2 font-medium">
            Pending browser approvals{' '}
            <Badge variant="secondary">{data.pendingPairings?.length || 0}</Badge>
          </h2>
          <p className="text-sm text-muted-foreground">
            Request pairing from the extension on your other computer using your Mail HQ email
            {data.pairingEmail && (
              <>
                {' '}
                <strong className="text-foreground">{data.pairingEmail}</strong>
              </>
            )}
            . Approve it here. You do not need to sign in to Mail HQ on that computer. This list
            refreshes every 15 seconds. Device names are unverified.
          </p>
          {data.pendingPairings?.map((request) => (
            <div
              key={request.id}
              className="flex flex-wrap justify-between gap-3 border-t pt-3"
            >
              <div>
                <h3 className="text-sm font-medium">{request.device_name}</h3>
                <p className="text-xs text-muted-foreground">
                  Requested {dateLabel(request.created_at)} · expires{' '}
                  {dateLabel(request.expires_at)}
                </p>
                <code className="text-xs break-all">{request.fingerprint}</code>
              </div>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setPairing(request);
                    setPairServices([]);
                    setPairAll(false);
                    setFingerprintChecked(false);
                  }}
                >
                  Review request
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await api(`/vault/pairings/${request.id}`, { method: 'DELETE' });
                      if (pairing?.id === request.id) setPairing(null);
                    }, 'Pairing request denied')
                  }
                >
                  Deny
                </Button>
              </div>
            </div>
          ))}
        </section> : (
          <details className="vault-browser-status">
            <summary className="vault-browser-status-summary cursor-pointer text-sm">
              <ShieldCheck size={16} />
              No browser requests waiting for approval.
            </summary>
            <div className="vault-extension-help mt-3 space-y-2 text-sm text-muted-foreground">
              <p>
                Install the Chrome extension, enter your vault origin and Mail HQ sign-in email,
                then choose Request pairing. Review its fingerprint here before approving.
              </p>
              <a href={extensionGuide} target="_blank" rel="noreferrer" className="underline underline-offset-4">
                Install and pair the Chrome extension
              </a>
            </div>
          </details>
        )}
        {pairing && (
          <section className="rounded-lg border p-5 space-y-3">
            <h2 className="font-medium">
              Pair Chrome extension · {pairing.device_name || 'Chrome extension'}
            </h2>
            <p className="text-sm text-muted-foreground">
              Confirm this fingerprint matches the extension you opened, then choose its
              websites.
            </p>
            <code className="block break-all text-sm">{pairing.fingerprint}</code>
            <p className="text-xs text-muted-foreground">Extension: {pairing.extension_id}</p>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={fingerprintChecked}
                onCheckedChange={(v) => setFingerprintChecked(v === true)}
              />
              I checked this fingerprint in the requesting extension
            </label>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={pairAll} onCheckedChange={(v) => setPairAll(v === true)} />
              All websites except blocked domains, including future websites
            </label>
            {!pairAll &&
              data.services
                .filter((s) => s.enabled && !isBlocked(s.origin))
                .map((s) => (
                  <label key={s.id} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={pairServices.includes(s.id)}
                      onCheckedChange={(v) =>
                        setPairServices((p) =>
                          v ? [...p, s.id] : p.filter((id) => id !== s.id),
                        )
                      }
                    />
                    {s.origin}
                  </label>
                ))}
            <Button
              disabled={
                busy ||
                !fingerprintChecked ||
                (!pairAll && !pairServices.length) ||
                pairing.expires_at <= new Date().toISOString()
              }
              onClick={() =>
                void run(async () => {
                  await mutate(`/pairings/${pairing.id}`, {
                    serviceIds: pairAll ? [] : pairServices,
                    allWebsites: pairAll,
                    fingerprint: pairing.fingerprint,
                  });
                  setPairing(null);
                  history.replaceState(null, '', '#vault');
                }, 'Extension paired')
              }
            >
              Approve pairing
            </Button>
            <Button variant="ghost" onClick={() => setPairing(null)}>
              Cancel
            </Button>
          </section>
        )}
        {data.requests.length > 0 && (
          <section className="rounded-lg border p-5 space-y-3">
            <h2 className="font-medium">Awaiting your approval</h2>
            {data.requests.map((r) => (
              <div className="flex flex-wrap justify-between gap-3 border-t pt-3" key={r.id}>
                <div>
                  <p className="text-sm font-medium">
                    {r.operation === 'rotate'
                      ? 'Generate replacement password'
                      : 'Delete credential'}{' '}
                    · {account(r.account_id)?.label || 'Credential'}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {actor(r.connection_id)} · {service(r.service_id)?.origin} · expires{' '}
                    {dateLabel(r.expires_at)}
                  </p>
                </div>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () => mutate(`/requests/${r.id}`, { approve: true }),
                        'Approved. The agent can retry its original request.',
                      )
                    }
                  >
                    Approve
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void run(() => mutate(`/requests/${r.id}`, { approve: false }), 'Denied')
                    }
                  >
                    Deny
                  </Button>
                </div>
              </div>
            ))}
          </section>
        )}
        <Tabs value={tab} onValueChange={setTab} className="vault-tabs">
          <TabsList className="max-w-full overflow-x-auto">
            <TabsTrigger value="accounts">Credentials</TabsTrigger>
            <TabsTrigger value="services">Websites</TabsTrigger>
            <TabsTrigger value="access">Access</TabsTrigger>
            <TabsTrigger value="activity">Activity</TabsTrigger>
          </TabsList>
          <TabsContent value="accounts" className="space-y-4 pt-4">
            <div className="vault-credentials-heading flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground">
                Passwords stay masked. Autofill through your paired extension.
              </p>
              {data.accounts.length > 0 && <Button
                size="sm"
                disabled={!hasEnabledWebsite}
                onClick={openCredential}
              >
                <Plus size={14} />
                New credential
              </Button>}
            </div>
            {!data.accounts.length ? (
              <section className="vault-onboarding py-8" aria-label="Get started with Agent Vault">
                <h2 className="text-xl font-medium">
                  {!hasWebsites
                    ? 'Add your first website'
                    : hasEnabledWebsite
                      ? 'Save your first credential'
                      : 'Enable a website to continue'}
                </h2>
                <p className="mt-2 text-sm text-muted-foreground">
                  {!hasWebsites
                    ? 'Choose the exact website where you will use a credential, such as https://example.com.'
                    : hasEnabledWebsite
                      ? 'Your website is ready. Generate a new password or import an existing credential.'
                      : 'Enable one of your saved websites before creating a credential.'}
                </p>
                <div className="vault-setup-actions mt-5 flex flex-wrap items-center gap-3">
                  <Button onClick={setupAction}>
                    <Plus size={15} />
                    {setupActionLabel}
                  </Button>
                  <a href={extensionGuide} target="_blank" rel="noreferrer" className="text-sm underline underline-offset-4">
                    Set up Chrome autofill
                  </a>
                </div>
              </section>
            ) : (
              data.accounts.map((a) => (
                <article className="rounded-lg border p-4" key={a.id}>
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div>
                      <h2 className="font-medium">
                        {a.label}{' '}
                        <Badge variant="secondary">
                          {a.state === 'rotation_pending' ? 'Replacement pending' : 'Stored'}
                        </Badge>
                      </h2>
                      <p className="mt-1 text-sm text-muted-foreground">
                        {service(a.service_id)?.origin}
                      </p>
                      <p className="mt-2 font-mono text-sm" aria-label="Password masked">
                        ••••••••••••••••
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Version {a.version} ·{' '}
                        {a.last_used_at
                          ? `Last delivered ${dateLabel(a.last_used_at)}`
                          : 'Not used yet'}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          setError('');
                          setNewPassword('');
                          setConfirmPassword('');
                          setSetPasswordFor(a);
                        }}
                      >
                        Set password
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy || a.state === 'rotation_pending'}
                        onClick={() => {
                          setError('');
                          setConfirm({ account: a, operation: 'rotate' });
                        }}
                      >
                        Replace password
                      </Button>
                      {data.revealEnabled && (
                        <Button variant="outline" size="sm" asChild>
                          <a
                            href={`/vault/reveal?account=${a.id}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Reveal / export
                          </a>
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          setError('');
                          setConfirm({ account: a, operation: 'delete' });
                        }}
                      >
                        Delete
                      </Button>
                    </div>
                  </div>
                  {a.state === 'rotation_pending' && (
                    <div className="mt-4 border-t pt-3">
                      <p className="text-sm">
                        Use “Fill replacement” in the extension on a password-change form. After
                        the website accepts the change, confirm below. Your old credential stays
                        active until then.
                      </p>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            void run(
                              () =>
                                mutate(`/accounts/${a.id}/rotation`, {
                                  decision: 'website_updated',
                                }),
                              'Replacement committed',
                            )
                          }
                        >
                          I updated the website — save replacement
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void run(
                              () =>
                                mutate(`/accounts/${a.id}/rotation`, { decision: 'discard' }),
                              'Replacement discarded',
                            )
                          }
                        >
                          Discard replacement
                        </Button>
                      </div>
                    </div>
                  )}
                </article>
              ))
            )}
          </TabsContent>
          <TabsContent value="services" className="space-y-4 pt-4">
            <section className="rounded-lg border p-5 space-y-3">
              <h2 className="font-medium">Blocked domains</h2>
              <p className="text-sm text-muted-foreground">
                To skip adding websites individually, choose “All websites except blocked
                domains” when connecting your agent and pairing your extension. The agent can
                then add websites as it creates credentials. Blocking a domain here also blocks
                every subdomain, for all your agents and extensions. Saved passwords stay tied
                to their exact website.
              </p>
              <form
                className="flex gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void run(async () => {
                    await mutate('/blocked-domains', { domain: blockDomain });
                    setBlockDomain('');
                  }, 'Domain and subdomains blocked');
                }}
              >
                <Input
                  aria-label="Domain to block"
                  placeholder="example.com"
                  value={blockDomain}
                  onChange={(e) => setBlockDomain(e.target.value)}
                  maxLength={253}
                  required
                />
                <Button type="submit" disabled={busy || !blockDomain.trim()}>
                  Block domain
                </Button>
              </form>
              {!data.blockedDomains?.length && (
                <p className="text-xs text-muted-foreground">No domains blocked.</p>
              )}
              <div className="flex flex-wrap gap-2">
                {data.blockedDomains?.map((domain) => (
                  <Button
                    key={domain}
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    aria-label={`Unblock ${domain}`}
                    onClick={() =>
                      void run(
                        () => mutate('/blocked-domains', { domain }, 'DELETE'),
                        'Domain unblocked',
                      )
                    }
                  >
                    {domain} ×
                  </Button>
                ))}
              </div>
            </section>
            <div className="flex items-center justify-between">
              <p className="text-sm text-muted-foreground">
                Saved websites use exact HTTPS origins. You can also add them manually.
              </p>
              <Button
                size="sm"
                onClick={openWebsite}
              >
                <Plus size={14} />
                Add website
              </Button>
            </div>
            {data.services.map((s) => (
              <div
                className="rounded-lg border p-4 flex flex-wrap items-center justify-between gap-3"
                key={s.id}
              >
                <div>
                  <h2 className="font-medium">
                    {s.service_key}{' '}
                    <Badge
                      variant={s.enabled && !isBlocked(s.origin) ? 'secondary' : 'outline'}
                    >
                      {isBlocked(s.origin) ? 'Blocked' : s.enabled ? 'Enabled' : 'Disabled'}
                    </Badge>
                  </h2>
                  <p className="text-sm text-muted-foreground">{s.origin}</p>
                </div>
                <div className="flex items-center gap-3">
                  <label className="text-xs">
                    Password length
                    <Input
                      aria-label={`Password length for ${s.service_key}`}
                      type="number"
                      min={20}
                      max={64}
                      defaultValue={s.password_length}
                      className="mt-1 w-24"
                      onBlur={(e) => {
                        const n = Number(e.target.value);
                        if (n !== s.password_length && n >= 20 && n <= 64)
                          void run(() =>
                            mutate(
                              `/services/${s.id}`,
                              { enabled: !!s.enabled, passwordLength: n },
                              'PATCH',
                            ),
                          );
                      }}
                    />
                  </label>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run(() =>
                        mutate(
                          `/services/${s.id}`,
                          { enabled: !s.enabled, passwordLength: s.password_length },
                          'PATCH',
                        ),
                      )
                    }
                  >
                    {s.enabled ? 'Disable' : 'Enable'}
                  </Button>
                </div>
              </div>
            ))}
          </TabsContent>
          <TabsContent value="access" className="space-y-5 pt-4">
            <section className="rounded-lg border p-5">
              <h2 className="font-medium">Connect Grok or another MCP client</h2>
              <p className="my-2 text-sm text-muted-foreground">
                Use OAuth. Choose all unblocked websites or individual websites, and the
                operations to grant. Existing Mail HQ email connections have no vault access.
              </p>
              <code className="block break-all rounded bg-muted p-3 text-xs">
                {data.mcpUrl || 'Set VAULT_MCP_HOST to enable MCP and extension pairing.'}
              </code>
            </section>
            <h2 className="flex items-center gap-2 font-medium">
              <ShieldCheck size={16} />
              Agent connections
            </h2>
            {!data.connections.length && (
              <p className="text-sm text-muted-foreground">No agents connected.</p>
            )}
            {data.connections.map((c) => (
              <section className="rounded-lg border p-4" key={c.id}>
                <div className="flex justify-between gap-3">
                  <div>
                    <h3 className="font-medium">{c.name}</h3>
                    <p className="text-xs text-muted-foreground">
                      {c.revoked_at ? 'Revoked' : `Expires ${dateLabel(c.expires_at)}`}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !!c.revoked_at}
                    onClick={() =>
                      void run(
                        () => api(`/vault/connections/${c.id}`, { method: 'DELETE' }),
                        'Connection revoked',
                      )
                    }
                  >
                    <Unplug size={14} />
                    Revoke
                  </Button>
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  {data.permissions
                    .filter((p) => p.connection_id === c.id)
                    .map((p) => (
                      <Button
                        key={p.service_id + p.operation}
                        size="sm"
                        variant="ghost"
                        disabled={busy || !!c.revoked_at}
                        onClick={() =>
                          void run(
                            () =>
                              mutate(
                                '/permissions',
                                {
                                  connectionId: c.id,
                                  serviceId: p.service_id,
                                  operation: p.operation,
                                },
                                'DELETE',
                              ),
                            'Permission revoked',
                          )
                        }
                      >
                        {p.service_id === '*'
                          ? 'All unblocked websites'
                          : service(p.service_id)?.service_key}
                        : {p.operation} ×
                      </Button>
                    ))}
                </div>
              </section>
            ))}
            <h2 className="font-medium">Chrome extensions</h2>
            <p className="vault-extension-help text-sm text-muted-foreground">
              Install the Chrome extension, enter your vault origin and Mail HQ sign-in email,
              then request pairing. Compare the fingerprint and approve the request here.{' '}
              <a href={extensionGuide} target="_blank" rel="noreferrer" className="underline underline-offset-4">
                Installation and pairing instructions
              </a>
            </p>
            {data.extensions.map((e) => (
              <div
                className="rounded-lg border p-4 flex flex-wrap justify-between gap-3"
                key={e.id}
              >
                <div>
                  <h3 className="text-sm font-medium">{e.device_name || 'Chrome extension'}</h3>
                  <code className="text-xs break-all">{e.fingerprint}</code>
                  <p className="text-xs text-muted-foreground">
                    {e.revoked_at ? 'Revoked' : `Expires ${dateLabel(e.expires_at)}`}
                  </p>
                  <label className="mt-2 flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={!!e.all_websites}
                      disabled={busy || !!e.revoked_at}
                      onCheckedChange={(v) =>
                        void run(() =>
                          mutate(`/extensions/${e.id}`, { allWebsites: v === true }, 'PATCH'),
                        )
                      }
                    />
                    All websites except blocked domains, including future websites
                  </label>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !!e.revoked_at}
                  onClick={() =>
                    void run(
                      () => api(`/vault/extensions/${e.id}`, { method: 'DELETE' }),
                      'Extension revoked',
                    )
                  }
                >
                  Revoke extension
                </Button>
              </div>
            ))}
          </TabsContent>
          <TabsContent value="activity" className="pt-4">
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-left text-sm">
                <thead className="bg-muted">
                  <tr>
                    {['When', 'Requester', 'Website / credential', 'Operation', 'Outcome'].map(
                      (h) => (
                        <th key={h} className="px-4 py-3 font-medium">
                          {h}
                        </th>
                      ),
                    )}
                  </tr>
                </thead>
                <tbody>
                  {data.events.map((e) => (
                    <tr key={e.id} className="border-t">
                      <td className="whitespace-nowrap px-4 py-3 text-xs">
                        {dateLabel(e.created_at)}
                      </td>
                      <td className="px-4 py-3">{actor(e.actor)}</td>
                      <td className="px-4 py-3">
                        {service(e.service_id)?.service_key || '—'}
                        <span className="block text-xs text-muted-foreground">
                          {account(e.account_id)?.label}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        {e.operation}
                        {!!e.approval_required && (
                          <span className="block text-xs text-muted-foreground">
                            Approval required
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">{e.outcome}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!data.events.length && (
                <p className="p-6 text-sm text-muted-foreground">
                  Activity appears after your first vault action.
                </p>
              )}
            </div>
          </TabsContent>
        </Tabs>
        {modal && (
          <Modal
            title={modal === 'service' ? 'Add website' : 'New credential'}
            subtitle={
              modal === 'service'
                ? 'Approve an exact website origin.'
                : 'Saving a credential does not register an external account.'
            }
            onClose={() => {
              if (!busy) {
                setModal(null);
                setError('');
                setPassword('');
                setApiCredential('');
              }
            }}
          >
            <form
              className="modal-body space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                void run(
                  async () => {
                    if (modal === 'service')
                      await mutate('/services', {
                        key: label,
                        origin: new URL(origin).origin,
                        passwordLength: length,
                      });
                    else if (importing)
                      await mutate('/accounts/import', {
                        serviceId,
                        label,
                        credentials: {
                          username,
                          password,
                          ...(email ? { email } : {}),
                          ...(apiCredential ? { apiCredential } : {}),
                        },
                      });
                    else
                      await mutate('/actions', {
                        serviceId,
                        label,
                        username,
                        ...(email ? { email } : {}),
                        operation: 'create',
                        idempotencyKey: crypto.randomUUID(),
                      });
                    setModal(null);
                    setPassword('');
                    setApiCredential('');
                  },
                  modal === 'service' ? 'Website added' : 'Credential stored',
                );
              }}
            >
              <div className="vault-operation-error"><ErrorNote message={error} /></div>
              <label className="block text-sm">
                Label
                <Input
                  required
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  pattern="[a-z][a-z0-9-]{1,47}"
                  placeholder={modal === 'service' ? 'example-com' : 'work-account'}
                />
              </label>
              {modal === 'service' ? (
                <>
                  <label className="block text-sm">
                    Website origin
                    <Input
                      required
                      type="url"
                      placeholder="https://example.com"
                      value={origin}
                      onChange={(e) => setOrigin(e.target.value)}
                    />
                  </label>
                  <label className="block text-sm">
                    Generated password length
                    <Input
                      required
                      type="number"
                      min={20}
                      max={64}
                      value={length}
                      onChange={(e) => setLength(Number(e.target.value))}
                    />
                  </label>
                </>
              ) : (
                <>
                  <label className="block text-sm">
                    Website
                    <select
                      className="mt-1 block w-full rounded-md border bg-background p-2"
                      value={serviceId}
                      onChange={(e) => setServiceId(e.target.value)}
                    >
                      {data.services
                        .filter((s) => s.enabled)
                        .map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.origin}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label className="block text-sm">
                    Username
                    <Input
                      required
                      maxLength={100}
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                  </label>
                  <label className="block text-sm">
                    Email (optional)
                    <Input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={importing}
                      onCheckedChange={(v) => setImporting(v === true)}
                    />
                    Import an existing password
                  </label>
                  {importing && (
                    <>
                      <label className="block text-sm">
                        Password
                        <Input
                          required
                          type="password"
                          autoComplete="new-password"
                          maxLength={128}
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                        />
                      </label>
                      <label className="block text-sm">
                        API credential (optional; not autofilled)
                        <Input
                          type="password"
                          autoComplete="off"
                          value={apiCredential}
                          onChange={(e) => setApiCredential(e.target.value)}
                        />
                      </label>
                    </>
                  )}
                </>
              )}
              <Button type="submit" disabled={busy}>
                {busy ? <Spinner /> : null}
                {modal === 'service'
                  ? 'Add website'
                  : importing
                    ? 'Encrypt and save'
                    : 'Generate and save'}
              </Button>
            </form>
          </Modal>
        )}
        {setPasswordFor && (
          <Modal
            title="Set password"
            subtitle={`${setPasswordFor.label} · ${service(setPasswordFor.service_id)?.origin}`}
            onClose={() => {
              if (!busy) {
                setSetPasswordFor(null);
                setNewPassword('');
                setConfirmPassword('');
                setError('');
              }
            }}
          >
            <form
              className="modal-body space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                const decision = passwordChangeBody(newPassword, confirmPassword);
                if (!decision.ok) {
                  setError(decision.error);
                  return;
                }
                const target = setPasswordFor;
                void run(async () => {
                  await mutate(`/accounts/${target.id}/password`, decision.body);
                  setNewPassword('');
                  setConfirmPassword('');
                  setSetPasswordFor(null);
                }, 'Password updated');
              }}
            >
              <div className="vault-operation-error"><ErrorNote message={error} /></div>
              <p className="text-sm text-muted-foreground">
                Replaces the saved password immediately and clears any pending rotation. This does
                not change the password on the website itself.
              </p>
              <label className="block text-sm">
                New password
                <Input
                  required
                  type="password"
                  name="password"
                  autoComplete="new-password"
                  spellCheck={false}
                  maxLength={64}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                />
              </label>
              <label className="block text-sm">
                Confirm password
                <Input
                  required
                  type="password"
                  name="confirm"
                  autoComplete="new-password"
                  spellCheck={false}
                  maxLength={64}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={busy}>
                  {busy ? <Spinner /> : null}
                  Save password
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setSetPasswordFor(null);
                    setNewPassword('');
                    setConfirmPassword('');
                    setError('');
                  }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          </Modal>
        )}
        {confirm && (
          <Modal
            title={
              confirm.operation === 'delete'
                ? 'Delete saved credential?'
                : 'Generate a replacement password?'
            }
            subtitle={`${confirm.account.label} · ${service(confirm.account.service_id)?.origin}`}
            onClose={() => {
              if (!busy) {
                setConfirm(null);
                setError('');
              }
            }}
          >
            <div className="modal-body space-y-4">
              <div className="vault-operation-error"><ErrorNote message={error} /></div>
              <p className="text-sm">
                {confirm.operation === 'delete'
                  ? 'This removes the saved credential and pending autofill requests. It does not delete the account on the website.'
                  : 'This generates a replacement. Update the website using the extension, then confirm the change here. Your current password stays active until you confirm.'}
              </p>
              <Button
                variant={confirm.operation === 'delete' ? 'destructive' : 'default'}
                disabled={busy}
                onClick={() =>
                  void run(
                    async () => {
                      const input = {
                        serviceId: confirm.account.service_id,
                        accountId: confirm.account.id,
                        operation: confirm.operation,
                        idempotencyKey: crypto.randomUUID(),
                      };
                      const first = await api<{ status: string; requestId: string }>(
                        '/vault/actions',
                        { method: 'POST', body: JSON.stringify(input) },
                      );
                      if (first.status === 'failed') throw new Error('Vault operation failed');
                      if (first.status === 'approval_required') {
                        await mutate(`/requests/${first.requestId}`, { approve: true });
                        const result = await api<{ status: string; code?: string }>(
                          '/vault/actions',
                          { method: 'POST', body: JSON.stringify(input) },
                        );
                        if (result.status === 'failed') throw new Error(result.code);
                      }
                      setConfirm(null);
                    },
                    confirm.operation === 'delete'
                      ? 'Credential deleted'
                      : 'Replacement generated',
                  )
                }
              >
                {confirm.operation === 'delete' ? 'Delete credential' : 'Generate replacement'}
              </Button>
            </div>
          </Modal>
        )}
      </div>
    </div>
  );
}
