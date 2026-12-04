'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { KeyRound } from 'lucide-react';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { api, Empty, ErrorNote, Spinner } from './shared';

type Account = {
  accountId: string;
  serviceId: string;
  origin: string;
  serviceLabel: string;
  label: string;
  username: string;
  email: string | null;
  hasPassword: boolean;
  hasPending: boolean;
  blocked: boolean;
  policy: { length: number; minLength: number; maxLength: number } | null;
};
type Pairing = {
  id: string;
  deviceName: string;
  fingerprint: string;
  status: string;
  allWebsites: boolean;
  expiresAt: string | null;
};
type Approval = {
  id: string;
  kind: string;
  accountId: string;
  username: string;
  label: string;
  origin: string;
};
type Connection = {
  id: string;
  name: string;
  scopes: string[];
  allWebsites: boolean;
  expiresAt: string;
  revokedAt: string | null;
};
type VaultState = {
  accounts: Account[];
  pairings: Pairing[];
  approvals: Approval[];
  connections: Connection[];
  vaultMcpUrl: string;
};

export function passwordChangeBody(password: string, confirm: string) {
  if (!password || !confirm)
    return { ok: false as const, error: 'Enter the password in both fields.' };
  if (password !== confirm) return { ok: false as const, error: 'Those passwords do not match.' };
  return { ok: true as const, body: { password, confirm } };
}

export function VaultPanel({ notify }: { notify: (message: string) => void }) {
  const [data, setData] = useState<VaultState | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);

  async function refresh() {
    try {
      setData(await api<VaultState>('/vault'));
      setError('');
    } catch (reason) {
      setError((reason as Error).message);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);

  function clearSecrets() {
    setPassword('');
    setConfirm('');
  }

  async function savePassword(event: FormEvent) {
    event.preventDefault();
    if (!editing || busy) return;
    const decision = passwordChangeBody(password, confirm);
    if (!decision.ok) {
      setError(decision.error);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await api(`/vault/accounts/${editing}/password`, {
        method: 'POST',
        body: JSON.stringify(decision.body),
      });
      clearSecrets();
      setEditing(null);
      notify('Password updated.');
      await refresh();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      clearSecrets();
      setBusy(false);
    }
  }

  async function commit(accountId: string) {
    setError('');
    try {
      await api(`/vault/accounts/${accountId}/commit`, { method: 'POST', body: '{}' });
      notify('Replacement password is now the saved password.');
      await refresh();
    } catch (reason) {
      setError((reason as Error).message);
    }
  }

  async function updatePairing(
    id: string,
    decision: 'approve' | 'deny' | 'revoke',
    allWebsites = false,
  ) {
    setError('');
    try {
      await api(`/vault/pairings/${id}`, {
        method: 'POST',
        body: JSON.stringify({ decision, allWebsites }),
      });
      notify(decision === 'approve' ? 'Browser approved.' : 'Browser pairing updated.');
      await refresh();
    } catch (reason) {
      setError((reason as Error).message);
    }
  }

  async function approval(id: string, decision: 'approve' | 'deny') {
    setError('');
    try {
      await api(`/vault/approvals/${id}`, { method: 'POST', body: JSON.stringify({ decision }) });
      notify(
        decision === 'approve' ? 'Approved. The agent can retry that action.' : 'Request denied.',
      );
      await refresh();
    } catch (reason) {
      setError((reason as Error).message);
    }
  }

  async function revoke(id: string) {
    setError('');
    try {
      await api(`/vault/connections/${id}`, { method: 'DELETE' });
      notify('Vault connection revoked.');
      await refresh();
    } catch (reason) {
      setError((reason as Error).message);
    }
  }

  if (!data && !error)
    return (
      <div className="section-page">
        <div className="loading-area">
          <Spinner />
        </div>
      </div>
    );

  return (
    <div className="section-page">
      <div className="section-heading">
        <div>
          <h1>Agent Vault</h1>
          <p>
            Saved website logins. Passwords stay encrypted and are not shown again after you save
            one.
          </p>
        </div>
      </div>
      {data?.vaultMcpUrl ? (
        <div className="connection-banner">
          <span className="connection-symbol">
            <KeyRound size={25} />
          </span>
          <div>
            <strong>Vault MCP</strong>
            <p>
              Connect an agent here and approve the reset permission separately from create and
              fill.
            </p>
            <code>{data.vaultMcpUrl}</code>
          </div>
        </div>
      ) : null}
      <ErrorNote message={error} />
      <div className="subsection-heading">
        <h2>Logins</h2>
        <span>{data?.accounts.length ?? 0}</span>
      </div>
      {data && !data.accounts.length ? (
        <Empty
          title="No saved logins"
          description="Credentials created by an approved agent appear here."
        />
      ) : (
        <div className="token-list">
          {data?.accounts.map((account) => (
            <div className="token-row" key={account.accountId}>
              <div className="token-info">
                <strong>{account.origin}</strong>
                <p>
                  {account.username}
                  {account.email ? ` · ${account.email}` : ''} · {account.label}
                </p>
                <small>
                  {account.hasPending ? 'Replacement waiting to commit' : 'Password saved'}
                  {account.policy
                    ? ` · generator ${account.policy.minLength}–${account.policy.maxLength}`
                    : ''}
                  {account.blocked ? ' · blocked' : ''}
                </small>
                {editing === account.accountId ? (
                  <form onSubmit={savePassword}>
                    <label className="field-label" htmlFor={`vault-password-${account.accountId}`}>
                      New password
                    </label>
                    <Input
                      id={`vault-password-${account.accountId}`}
                      type="password"
                      name="password"
                      autoComplete="new-password"
                      spellCheck={false}
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                    />
                    <label className="field-label" htmlFor={`vault-confirm-${account.accountId}`}>
                      Confirm password
                    </label>
                    <Input
                      id={`vault-confirm-${account.accountId}`}
                      type="password"
                      name="confirm"
                      autoComplete="new-password"
                      spellCheck={false}
                      value={confirm}
                      onChange={(event) => setConfirm(event.target.value)}
                    />
                    <div className="modal-actions">
                      <Button type="submit" disabled={busy}>
                        Save password
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => {
                          clearSecrets();
                          setEditing(null);
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  </form>
                ) : null}
              </div>
              <div className="scope-tags">
                {editing === account.accountId ? null : (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setEditing(account.accountId)}
                  >
                    Set password
                  </Button>
                )}
                {account.hasPending ? (
                  <Button type="button" onClick={() => void commit(account.accountId)}>
                    Commit replacement
                  </Button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="subsection-heading">
        <h2>Pending browser approvals</h2>
      </div>
      {data?.pairings.filter((pairing) => pairing.status === 'pending').length ? (
        <div className="token-list">
          {data.pairings
            .filter((pairing) => pairing.status === 'pending')
            .map((pairing) => (
              <div className="token-row" key={pairing.id}>
                <div className="token-info">
                  <strong>{pairing.deviceName}</strong>
                  <p>Compare this fingerprint with the browser extension before approving.</p>
                  <small>{pairing.fingerprint}</small>
                </div>
                <div className="scope-tags">
                  <Button
                    type="button"
                    onClick={() => void updatePairing(pairing.id, 'approve', true)}
                  >
                    Approve all websites
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void updatePairing(pairing.id, 'approve', false)}
                  >
                    Approve current websites
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void updatePairing(pairing.id, 'deny')}
                  >
                    Deny
                  </Button>
                </div>
              </div>
            ))}
        </div>
      ) : (
        <p>No browsers are waiting for approval.</p>
      )}
      <div className="subsection-heading">
        <h2>Password and deletion requests</h2>
      </div>
      {data?.approvals.length ? (
        <div className="token-list">
          {data.approvals.map((item) => (
            <div className="token-row" key={item.id}>
              <div className="token-info">
                <strong>
                  {item.kind === 'rotate' ? 'Rotate password' : 'Delete credential'} · {item.origin}
                </strong>
                <p>
                  {item.username} · {item.label}
                </p>
              </div>
              <div className="scope-tags">
                <Button type="button" onClick={() => void approval(item.id, 'approve')}>
                  Approve
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void approval(item.id, 'deny')}
                >
                  Deny
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <p>No agent requests are waiting.</p>
      )}
      <div className="subsection-heading">
        <h2>Agent connections</h2>
      </div>
      <div className="token-list">
        {data?.connections.map((connection) => (
          <div className={`token-row ${connection.revokedAt ? 'revoked' : ''}`} key={connection.id}>
            <div className="token-info">
              <strong>{connection.name}</strong>
              <p>{connection.scopes.join(', ') || 'No permissions'}</p>
              <small>{connection.allWebsites ? 'All websites' : 'Selected websites'}</small>
            </div>
            {connection.revokedAt ? null : (
              <Button type="button" variant="outline" onClick={() => void revoke(connection.id)}>
                Revoke
              </Button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
