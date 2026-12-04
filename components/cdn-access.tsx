'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Activity, Bot, Check, Copy, KeyRound, Plus, RefreshCw, Unplug } from 'lucide-react';
import { api, Empty, ErrorNote, IconButton, Modal, Spinner } from './shared';
import { Button } from './ui/button';
import { Input } from './ui/input';
import type { CdnSetup } from './cdn-workspace';

type Connection = { id: string; name: string; prefix: string; scopes: string[]; created_at: number; expires_at: number; revoked_at: number | null; last_used_at: number | null; kind: 'oauth' | 'key' };
type CreatedKey = { token: string; name: string; prefix: string; scopes: string[] };
const date = (n: number) => new Date(n).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
export function CdnAccess({ setup }: { setup: CdnSetup }) {
  const [connections, setConnections] = useState<Connection[]>([]), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const [showInactive, setShowInactive] = useState(false), [connecting, setConnecting] = useState(false), [manual, setManual] = useState(false);
  const [revoking, setRevoking] = useState<Connection | null>(null), [busy, setBusy] = useState(false), [formError, setFormError] = useState('');
  const [created, setCreated] = useState<CreatedKey | null>(null), [notice, setNotice] = useState('');
  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true); setError('');
    try {
      const [oauth, keys] = await Promise.all([api<{ connections: Connection[] }>('/cdn/connections', { signal }), api<{ tokens: Connection[] }>('/cdn/tokens', { signal })]);
      if (!signal?.aborted) setConnections([...oauth.connections.map(c => ({ ...c, kind: 'oauth' as const })), ...keys.tokens.map(c => ({ ...c, kind: 'key' as const }))].sort((a, b) => b.created_at - a.created_at));
    } catch (e) { if (!signal?.aborted) setError((e as Error).message); }
    finally { if (!signal?.aborted) setLoading(false); }
  }, []);
  useEffect(() => { const controller = new AbortController(); void load(controller.signal); return () => controller.abort(); }, [load]);
  async function copy(value: string, label: string) {
    try { await navigator.clipboard.writeText(value); setNotice(label + ' copied.'); }
    catch { setFormError('Clipboard unavailable. Select the text and copy it manually.'); }
  }
  async function createKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const data = new FormData(event.currentTarget); setBusy(true); setFormError('');
    try {
      const scopes = data.getAll('scope'); if (!scopes.length) throw new Error('Choose at least one permission.');
      const result = await api<CreatedKey>('/cdn/tokens', { method: 'POST', body: JSON.stringify({ name: data.get('name'), prefix: String(data.get('prefix') || '').trim(), scopes, expiresInDays: Number(data.get('days')) }) });
      setCreated(result); setConnecting(false); await load();
    } catch (e) { setFormError((e as Error).message); } finally { setBusy(false); }
  }
  async function revoke() {
    if (!revoking) return; setBusy(true); setFormError('');
    try {
      await api(`/cdn/${revoking.kind === 'oauth' ? 'connections' : 'tokens'}/${revoking.id}`, { method: 'DELETE' });
      setNotice(`${revoking.name} access revoked.`); setRevoking(null); await load();
    } catch (e) { setFormError((e as Error).message); } finally { setBusy(false); }
  }
  const active = (c: Connection) => !c.revoked_at && c.expires_at > Date.now();
  const visible = connections.filter(c => showInactive || active(c));
  return <div className="cdn-access">
    <div className="cdn-endpoint"><Bot size={20} /><div><span>MCP server</span><code>{setup.mcpUrl}</code></div><Button variant="outline" size="sm" onClick={() => void copy(setup.mcpUrl, 'Server URL')}><Copy size={14} />Copy URL</Button></div>
    <div className="cdn-access-toolbar"><div><h2>Connections</h2><p>Choose which agents can read, upload, or delete your files.</p></div><Button onClick={() => { setConnecting(true); setManual(false); setFormError(''); }}><Plus size={15} />Connect agent</Button></div>
    <div className="cdn-access-filter"><label><input type="checkbox" checked={showInactive} onChange={e => setShowInactive(e.target.checked)} />Show expired and revoked</label><IconButton label="Refresh CDN connections" disabled={loading} onClick={() => void load()}><RefreshCw size={16} /></IconButton></div>
    {notice && <p className="cdn-status" role="status"><Check size={14} />{notice}</p>}
    {error && <div className="cdn-error"><ErrorNote message={error} /><Button variant="outline" onClick={() => void load()}>Try again</Button></div>}
    {!connecting && !revoking && !created && formError && <ErrorNote message={formError} />}
    {loading ? <div className="cdn-loading" role="status"><Spinner />Loading connections…</div> : visible.length ? <div className="cdn-connections">{visible.map(c => <article className="cdn-connection" key={c.kind + c.id}>
      <span className="cdn-connection-icon">{c.kind === 'oauth' ? <Bot size={18} /> : <KeyRound size={17} />}</span>
      <div className="cdn-connection-info"><h3>{c.name}<span className="cdn-connection-state">{c.revoked_at ? 'Revoked' : active(c) ? c.kind === 'oauth' ? 'OAuth' : 'API key' : 'Expired'}</span></h3><p>{c.prefix || 'All CDN files'}</p><small>{c.last_used_at ? `Last used ${date(c.last_used_at)}` : 'Not used yet'} · {c.revoked_at ? `Revoked ${date(c.revoked_at)}` : `Expires ${date(c.expires_at)}`}</small></div>
      <div className="cdn-permissions" aria-label="Permissions">{c.scopes.map(scope => <span key={scope}>{scope}</span>)}</div>
      {active(c) && <Button variant="ghost" size="sm" className="cdn-revoke" aria-label={`Revoke ${c.name}`} onClick={() => { setRevoking(c); setFormError(''); }}><Unplug size={14} />Revoke</Button>}
    </article>)}</div> : !error && <div className="cdn-empty"><Empty icon={<Bot size={26} />} title="No active connections" description="Connect Grok or another MCP client, then choose the folder and permissions it can use." action={<Button variant="outline" onClick={() => { setConnecting(true); setManual(false); setFormError(''); }}><Plus size={15} />Connect agent</Button>} /></div>}
    <p className="cdn-footnote">OAuth connections last up to 30 days. Revoking access blocks new requests immediately; a request already running may finish.</p>
    {connecting && <Modal title="Connect an agent" subtitle="Give an app access to your CDN through OAuth." onClose={() => { if (!busy) setConnecting(false); }}>
      <div className="modal-body cdn-connect-form"><ol><li>Add a custom MCP connector in your agent. In Grok, open <a href="https://grok.com/connectors" target="_blank" rel="noreferrer">Connectors</a> and choose <strong>New Connector → Custom</strong>.</li><li>Paste the server URL below, then connect.</li><li>Sign in and choose the folder and permissions. Enable <strong>Move and delete</strong> for all file tools.</li></ol>
        <div className="cdn-copy-field"><code>{setup.mcpUrl}</code><IconButton label="Copy CDN server URL" onClick={() => void copy(setup.mcpUrl, 'Server URL')}><Copy size={15} /></IconButton></div>
        <p className="muted">No API key is needed for OAuth.</p>
        <div className="cdn-manual"><button type="button" aria-expanded={manual} onClick={() => setManual(!manual)}>Use an API key for a script{manual ? ' −' : ' +'}</button>
          {manual && <form onSubmit={createKey} className="cdn-key-form"><label>Agent name<Input name="name" required maxLength={80} placeholder="My upload script" /></label><label>Allowed folder<Input name="prefix" maxLength={1000} placeholder="All CDN files" /><small>Optional. For example, projects/site/.</small></label><fieldset><legend>Permissions</legend><div className="cdn-checks"><label><input name="scope" type="checkbox" value="read" defaultChecked />Read & list</label><label><input name="scope" type="checkbox" value="write" defaultChecked />Upload & copy</label><label><input name="scope" type="checkbox" value="delete" />Move & delete</label></div></fieldset><label>Expires in<select name="days" defaultValue="90"><option value="7">7 days</option><option value="30">30 days</option><option value="90">90 days</option><option value="365">1 year</option></select></label><Button disabled={busy}>{busy && <Spinner />}Create API key</Button></form>}
        </div>{formError && <ErrorNote message={formError} />}{notice && <p className="cdn-status" role="status">{notice}</p>}
      </div>
    </Modal>}
    {created && <Modal title="Your API key is ready" subtitle="Copy it now. This is the only time it will be shown." onClose={() => setCreated(null)}><div className="modal-body cdn-connect-form"><label>API key<Input readOnly className="cdn-secret" value={created.token} onFocus={e => e.target.select()} autoComplete="off" spellCheck={false} /></label><p className="muted">{created.prefix || 'All CDN files'} · {created.scopes.join(', ')}</p><Button variant="outline" onClick={() => void copy(created.token, 'API key')}><Copy size={14} />Copy key</Button>{formError && <ErrorNote message={formError} />}{notice && <p className="cdn-status" role="status">{notice}</p>}</div><div className="modal-footer"><Button onClick={() => setCreated(null)}>Done</Button></div></Modal>}
    {revoking && <Modal title={`Revoke ${revoking.name}?`} subtitle="The agent will lose access to your CDN files." onClose={() => { if (!busy) setRevoking(null); }}><div className="modal-body cdn-connect-form"><p>{revoking.kind === 'oauth' ? 'It will need to connect and request your approval again.' : 'This API key will stop working. You can create a new key later.'}</p>{formError && <ErrorNote message={formError} />}</div><div className="modal-footer"><Button variant="outline" disabled={busy} onClick={() => setRevoking(null)}>Cancel</Button><Button variant="destructive" disabled={busy} onClick={() => void revoke()}>{busy && <Spinner />}Revoke access</Button></div></Modal>}
  </div>;
}

export function CdnActivity() {
  const [events, setEvents] = useState<{ action: string; object_key: string; created_at: number; name: string | null }[]>([]), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError('');
    api<{ events: typeof events }>('/cdn/activity', { signal: controller.signal }).then(r => setEvents(r.events)).catch(e => { if (!controller.signal.aborted) setError(e.message); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [revision]);
  return <><div className="cdn-access-toolbar"><div><h2>Recent file changes</h2><p>The latest 50 changes from Mail HQ and your agents.</p></div><IconButton label="Refresh CDN activity" disabled={loading} onClick={() => setRevision(v => v + 1)}><RefreshCw size={16} /></IconButton></div>
    {error && <div className="cdn-error"><ErrorNote message={error} /><Button variant="outline" onClick={() => setRevision(v => v + 1)}>Try again</Button></div>}
    {loading ? <div className="cdn-loading" role="status"><Spinner />Loading activity…</div> : events.length ? <ol className="cdn-activity">{events.map((event, i) => <li key={i}><Activity size={16} /><div><p><strong>{event.name || 'Agent'}</strong><span>{event.action.replaceAll('_', ' ')}</span></p><code>{event.object_key}</code></div><time dateTime={new Date(event.created_at).toISOString()}>{new Date(event.created_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</time></li>)}</ol> : !error && <div className="cdn-empty"><Empty icon={<Activity size={24} />} title="No file changes yet" description="Uploads, copies, moves, and deletions made here or by an agent will appear here." /></div>}
  </>;
}
