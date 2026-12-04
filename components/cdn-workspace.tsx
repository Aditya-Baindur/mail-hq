'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowUp, Bot, Check, ChevronRight, Copy, Download, ExternalLink, File, Folder, FolderPlus, Globe, MoreHorizontal, Pencil, RefreshCw, Search, Trash2, Upload, X } from 'lucide-react';
import { api, bytes, Empty, ErrorNote, IconButton, Modal, Spinner } from './shared';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu';
import { CdnAccess, CdnActivity } from './cdn-access';

export type CdnSetup = { mcpUrl: string; publicOrigin: string; adminOrigin: string; uploadLimitBytes: number };
type CdnFile = { key: string; size: number; etag: string; uploaded: string; contentType: string; url: string };
type Listing = { files: CdnFile[]; folders: string[]; nextCursor: string | null };
type Action = { kind: 'folder' } | { kind: 'copy' | 'move' | 'delete'; file: CdnFile };
const filename = (key: string) => key.replace(/\/$/, '').split('/').pop() || key;

export function CdnWorkspace({ available }: { available: boolean }) {
  const [setup, setSetup] = useState<CdnSetup>();
  const [error, setError] = useState('');
  const [tab, setTab] = useState('files');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    setError('');
    api<CdnSetup>('/cdn/setup', { signal: controller.signal }).then(setSetup).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [available, retry]);
  return <div className="cdn-page">
    <div className="cdn-page-inner">
      <header className="cdn-heading"><div><h1>CDN</h1><p>Your public files and the agents that can manage them.</p></div>
        {setup && <a className="cdn-external" href={setup.publicOrigin} target="_blank" rel="noreferrer">Open CDN <ExternalLink size={14} /></a>}
      </header>
      {!available ? <Empty icon={<Globe size={24} />} title="CDN management is unavailable" description="This workspace is available to the owner of a connected CDN." />
        : error ? <div className="cdn-error"><ErrorNote message={error} /><Button variant="outline" onClick={() => setRetry(v => v + 1)}>Try again</Button></div>
        : !setup ? <div className="cdn-loading" role="status"><Spinner />Connecting to your CDN…</div>
        : <Tabs value={tab} onValueChange={setTab} className="cdn-tabs">
          <TabsList variant="line" aria-label="CDN workspace"><TabsTrigger value="files">Files</TabsTrigger><TabsTrigger value="access">Agent access</TabsTrigger><TabsTrigger value="activity">Activity</TabsTrigger></TabsList>
          <TabsContent value="files"><CdnFiles setup={setup} /></TabsContent>
          <TabsContent value="access"><CdnAccess setup={setup} /></TabsContent>
          <TabsContent value="activity"><CdnActivity /></TabsContent>
        </Tabs>}
    </div>
  </div>;
}

function CdnFiles({ setup }: { setup: CdnSetup }) {
  const [prefix, setPrefix] = useState('');
  const [listing, setListing] = useState<Listing>({ files: [], folders: [], nextCursor: null });
  const [loading, setLoading] = useState(true), [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [action, setAction] = useState<Action | null>(null), [destination, setDestination] = useState('');
  const [actionError, setActionError] = useState(''), [busy, setBusy] = useState(false), [uploading, setUploading] = useState('');
  const [copied, setCopied] = useState('');
  const uploadInput = useRef<HTMLInputElement>(null), revision = useRef(0), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; revision.current++; }; }, []);
  const load = useCallback(async (cursor?: string) => {
    const version = ++revision.current;
    cursor ? setLoadingMore(true) : setLoading(true); setError('');
    try {
      const params = new URLSearchParams({ prefix, limit: '100' }); if (cursor) params.set('cursor', cursor);
      const result = await api<Listing>('/cdn/files?' + params);
      if (version !== revision.current || !mounted.current) return;
      setListing(previous => cursor ? { files: [...previous.files, ...result.files], folders: [...new Set([...previous.folders, ...result.folders])], nextCursor: result.nextCursor } : result);
    } catch (e) { if (version === revision.current && mounted.current) setError((e as Error).message); }
    finally { if (version === revision.current && mounted.current) { setLoading(false); setLoadingMore(false); } }
  }, [prefix]);
  useEffect(() => { setListing({ files: [], folders: [], nextCursor: null }); void load(); }, [load]);
  const navigate = (folder: string) => { if (uploading) return; setPrefix(folder); setQuery(''); setNotice(''); };
  const open = (next: Action) => { setAction(next); setDestination(next.kind === 'folder' ? '' : next.file.key); setActionError(''); };
  async function copyUrl(file: CdnFile) {
    try { await navigator.clipboard.writeText(file.url); setCopied(file.key); setNotice('Public URL copied.'); }
    catch { setError('Could not copy the URL. Open the file’s menu and use Open public file.'); }
  }
  async function uploadFiles(files: FileList | null) {
    if (!files?.length) return;
    const batch = Array.from(files); setError(''); setNotice('');
    const failed: string[] = []; let completed = 0;
    for (const file of batch) {
      if (!mounted.current) break;
      if (file.size > setup.uploadLimitBytes) { failed.push(`${file.name}: exceeds the 100 MB limit`); continue; }
      setUploading(file.name);
      try {
        await api('/cdn/object?' + new URLSearchParams({ key: prefix + file.name }), { method: 'PUT', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
        completed++;
      } catch (e) { failed.push(`${file.name}: ${(e as Error).message}`); }
    }
    if (!mounted.current) return;
    setUploading(''); if (uploadInput.current) uploadInput.current.value = '';
    await load(); setNotice(completed ? `${completed} ${completed === 1 ? 'file uploaded' : 'files uploaded'}.` : '');
    if (failed.length) setError(failed.join('\n'));
  }
  async function perform(event: FormEvent) {
    event.preventDefault(); if (!action) return;
    setBusy(true); setActionError('');
    try {
      if (action.kind === 'folder') await api('/cdn/folders', { method: 'POST', body: JSON.stringify({ directory: prefix + destination.trim() }) });
      else if (action.kind === 'delete') await api('/cdn/delete', { method: 'POST', body: JSON.stringify({ keys: [action.file.key], confirm: true }) });
      else {
        const result = await api<{ sourceDeleted?: boolean; warning?: string }>('/cdn/' + action.kind, { method: 'POST', body: JSON.stringify({ from: action.file.key, to: destination.trim(), sourceEtag: action.file.etag }) });
        if (action.kind === 'move' && result.sourceDeleted === false) {
          setActionError(result.warning || 'The file was copied, but its source changed and was kept. Refresh before trying again.'); await load(); return;
        }
      }
      setAction(null); await load(); setNotice(action.kind === 'folder' ? 'Folder created.' : action.kind === 'delete' ? 'File deleted.' : action.kind === 'move' ? 'File moved.' : 'File copied.');
    } catch (e) { setActionError((e as Error).message); }
    finally { setBusy(false); }
  }
  const search = query.trim().toLowerCase();
  const folders = listing.folders.filter(key => key.toLowerCase().includes(search));
  const files = listing.files.filter(file => !file.key.endsWith('/') && file.key.toLowerCase().includes(search));
  const crumbs = prefix.split('/').filter(Boolean);
  const controlsDisabled = !!uploading;
  return <>
    <div className="cdn-file-toolbar">
      <div className="workspace-search"><Search size={15} /><Input aria-label="Filter loaded files" placeholder="Filter loaded files…" value={query} onChange={e => setQuery(e.target.value)} />{query && <IconButton label="Clear file filter" onClick={() => setQuery('')}><X size={14} /></IconButton>}</div>
      <div className="cdn-file-actions"><IconButton label="Refresh files" disabled={loading || controlsDisabled} onClick={() => void load()}><RefreshCw size={16} /></IconButton>
        <Button variant="outline" disabled={controlsDisabled} onClick={() => open({ kind: 'folder' })}><FolderPlus size={15} />New folder</Button>
        <Button disabled={controlsDisabled} onClick={() => uploadInput.current?.click()}>{uploading ? <Spinner /> : <Upload size={15} />}Upload files</Button>
        <input ref={uploadInput} type="file" multiple className="sr-only" tabIndex={-1} aria-label="Choose files to upload" onChange={e => void uploadFiles(e.target.files)} />
      </div>
    </div>
    <div className="cdn-location"><nav aria-label="CDN folders"><button disabled={controlsDisabled} onClick={() => navigate('')}>All files</button>{crumbs.map((part, index) => <span key={index}><ChevronRight size={13} /><button disabled={controlsDisabled} aria-current={index === crumbs.length - 1 ? 'location' : undefined} onClick={() => navigate(crumbs.slice(0, index + 1).join('/') + '/')}>{part}</button></span>)}</nav><span className="cdn-public-note"><Globe size={13} />Public files</span></div>
    {uploading && <p className="cdn-status" role="status"><Spinner />Uploading {uploading}…</p>}
    {notice && <p className="cdn-status" role="status"><Check size={14} />{notice}</p>}
    {error && <div className="cdn-error"><ErrorNote message={error} /><Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>Refresh files</Button></div>}
    {loading ? <div className="cdn-loading" role="status"><Spinner />Loading files…</div> : error && !listing.files.length && !listing.folders.length ? null : <>
      {prefix && <button className="cdn-parent" disabled={controlsDisabled} onClick={() => navigate(crumbs.slice(0, -1).join('/') + (crumbs.length > 1 ? '/' : ''))}><ArrowUp size={14} />Parent folder</button>}
      {!folders.length && !files.length ? <div className="cdn-empty"><Empty icon={search ? <Search size={24} /> : <Folder size={26} />} title={search ? 'No matching files' : 'This folder is empty'} description={search ? 'Try another name, or load more files below.' : 'Upload files to make them available on your public CDN.'} action={search ? <Button variant="outline" onClick={() => setQuery('')}>Clear filter</Button> : <Button disabled={controlsDisabled} onClick={() => uploadInput.current?.click()}><Upload size={15} />Upload files</Button>} /></div>
        : <div className="cdn-file-table"><div className="cdn-file-columns" aria-hidden="true"><span>Name</span><span>Size</span><span>Updated</span><span /></div>
          {folders.map(folder => <div className="cdn-file-row" key={folder}><button className="cdn-file-name" disabled={controlsDisabled} onClick={() => navigate(folder)}><Folder size={18} /><span>{filename(folder)}</span></button><span className="cdn-file-size">Folder</span><span className="cdn-file-date">—</span><ChevronRight size={15} className="cdn-folder-arrow" /></div>)}
          {files.map(file => <div className="cdn-file-row" key={file.key}>
            <a className="cdn-file-name" href={'/api/cdn/object?' + new URLSearchParams({ key: file.key })} title={`Download ${filename(file.key)}`}><File size={18} /><span>{filename(file.key)}<small>{file.contentType}</small></span></a>
            <span className="cdn-file-size">{bytes(file.size)}</span><time className="cdn-file-date" dateTime={file.uploaded} title={new Date(file.uploaded).toLocaleString()}>{new Date(file.uploaded).toLocaleDateString([], { month: 'short', day: 'numeric' })}</time>
            <div className="cdn-row-actions"><IconButton label={`Copy URL for ${filename(file.key)}`} onClick={() => void copyUrl(file)}>{copied === file.key ? <Check size={15} /> : <Copy size={15} />}</IconButton><DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={`Actions for ${filename(file.key)}`}><MoreHorizontal size={17} /></Button></DropdownMenuTrigger><DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => void copyUrl(file)}><Copy />Copy public URL</DropdownMenuItem>
              <DropdownMenuItem asChild><a href={'/api/cdn/object?' + new URLSearchParams({ key: file.key })}><Download />Download</a></DropdownMenuItem>
              <DropdownMenuItem asChild><a href={file.url} target="_blank" rel="noreferrer"><ExternalLink />Open public file</a></DropdownMenuItem>
              <DropdownMenuItem onClick={() => open({ kind: 'move', file })}><Pencil />Move or rename</DropdownMenuItem>
              <DropdownMenuItem onClick={() => open({ kind: 'copy', file })}><Copy />Copy file</DropdownMenuItem>
              <DropdownMenuItem onClick={() => open({ kind: 'delete', file })}><Trash2 />Delete file</DropdownMenuItem>
            </DropdownMenuContent></DropdownMenu></div>
          </div>)}
        </div>}
      <div className="cdn-list-footer"><span>{files.length} {files.length === 1 ? 'file' : 'files'} · {folders.length} {folders.length === 1 ? 'folder' : 'folders'}{listing.nextCursor ? ' shown' : ''}</span>{listing.nextCursor && <Button variant="outline" disabled={loadingMore || controlsDisabled} onClick={() => void load(listing.nextCursor!)}>{loadingMore && <Spinner />}Load more</Button>}</div>
      <p className="cdn-footnote">Uploads are public. Up to 100 MB per file. Existing files are kept when names collide.</p>
    </>}
    {action && <Modal title={action.kind === 'folder' ? 'New folder' : action.kind === 'delete' ? 'Delete file?' : action.kind === 'copy' ? 'Copy file' : 'Move or rename file'} onClose={() => { if (!busy) setAction(null); }}>
      <form onSubmit={perform}><div className="modal-body cdn-action-form">
        {action.kind === 'delete' ? <><p>Delete <strong>{action.file.key}</strong> from your CDN? This cannot be undone.</p><p className="muted">Previously cached downloads may remain available.</p></> : <><label htmlFor="cdn-destination">{action.kind === 'folder' ? 'Folder name' : 'Destination path'}</label><Input id="cdn-destination" value={destination} onChange={e => setDestination(e.target.value)} required maxLength={1000} autoFocus placeholder={action.kind === 'folder' ? 'images' : 'images/photo.png'} /><p className="muted">{action.kind === 'folder' ? `Created inside ${prefix || 'All files'}.` : 'Use the full path, including its folder. Existing destinations are kept.'}</p></>}
        {actionError && <ErrorNote message={actionError} />}</div><div className="modal-footer"><Button variant="outline" type="button" disabled={busy} onClick={() => setAction(null)}>Cancel</Button><Button variant={action.kind === 'delete' ? 'destructive' : 'default'} disabled={busy || (action.kind !== 'delete' && !destination.trim())}>{busy && <Spinner />}{action.kind === 'folder' ? 'Create folder' : action.kind === 'delete' ? 'Delete file' : action.kind === 'copy' ? 'Copy file' : 'Move file'}</Button></div></form>
    </Modal>}
  </>;
}
