// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CdnWorkspace } from '../components/cdn-workspace';
import { TooltipProvider } from '../components/ui/tooltip';
let root: Root, host: HTMLDivElement, requests: { path: string; options?: RequestInit }[], failFolder: boolean, failRevoke: boolean;
const connection = { id: '10000000-0000-4000-8000-000000000001', name: 'Grok', prefix: 'projects/', scopes: ['read', 'write'], created_at: 1, expires_at: 9999999999999, revoked_at: null, last_used_at: null };
const file = (key: string) => ({ key, size: 1234, contentType: 'text/plain', etag: 'v1', uploaded: '2026-10-25T12:00:00Z', url: 'https://cdn.example.test/' + encodeURIComponent(key) });
beforeEach(() => {
  requests = []; failFolder = false; failRevoke = true;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (input: string, options?: RequestInit) => {
    requests.push({ path: input, options }); const u = new URL(input, 'http://localhost');
    if (u.pathname === '/api/cdn/setup') return Response.json({ mcpUrl: 'https://cdn.example.test/mcp', publicOrigin: 'https://cdn.example.test', adminOrigin: 'https://agents.example.test', uploadLimitBytes: 100000000 });
    if (u.pathname === '/api/cdn/files') return Response.json(u.searchParams.get('prefix') ? { files: [], folders: [], nextCursor: null } : u.searchParams.get('cursor') ? { files: [file('second.txt')], folders: [], nextCursor: null } : { files: [file('<img onerror=evil>.txt')], folders: ['images/'], nextCursor: 'next-page' });
    if (u.pathname === '/api/cdn/folders') return failFolder ? Response.json({ error: 'That folder already exists.' }, { status: 409 }) : Response.json({ created: true });
    if (u.pathname === '/api/cdn/object') return Response.json({ error: 'The destination exists. Choose another name.' }, { status: 409 });
    if (u.pathname === '/api/cdn/connections') return Response.json({ connections: [connection] });
    if (u.pathname.startsWith('/api/cdn/connections/')) return failRevoke ? Response.json({ error: 'Could not revoke access. Try again.' }, { status: 503 }) : Response.json({ revoked: true });
    if (u.pathname === '/api/cdn/tokens') return Response.json({ tokens: [] });
    throw new Error('Unexpected test request: ' + input);
  }));
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
async function render(available = true) { await act(async () => { root.render(createElement(TooltipProvider, null, createElement(CdnWorkspace, { available }))); }); }
async function click(text: string) {
  const button = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === text); expect(button, text).toBeTruthy();
  await act(async () => { if (button!.getAttribute('role') === 'tab') button!.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true })); else button!.click(); });
}
async function input(element: HTMLInputElement, value: string) {
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value); element.dispatchEvent(new Event('input', { bubbles: true })); });
}
it('does not fetch CDN data for an unavailable or non-owner workspace', async () => {
  await render(false); expect(host.textContent).toContain('CDN management is unavailable'); expect(requests).toHaveLength(0);
});
it('navigates folder boundaries, loads another page, and treats file names as text', async () => {
  await render(); expect(host.textContent).toContain('<img onerror=evil>.txt'); expect(host.querySelector('img')).toBeNull();
  await click('Load more'); expect(host.textContent).toContain('second.txt');
  await click('images'); expect(host.textContent).toContain('This folder is empty');
  expect(requests.some(r => r.path.includes('prefix=images%2F'))).toBe(true);
  await click('Parent folder'); expect(host.textContent).toContain('<img onerror=evil>.txt');
});
it('retains the folder name and puts failures in the open creation dialog', async () => {
  failFolder = true; await render(); await click('New folder');
  const name = document.querySelector<HTMLInputElement>('#cdn-destination')!; await input(name, 'existing');
  await act(async () => document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  const dialog = document.querySelector('[role="dialog"]')!; expect(dialog.textContent).toContain('That folder already exists.'); expect(name.value).toBe('existing');
  failFolder = false; await act(async () => document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(host.textContent).toContain('Folder created.');
});
it('reports upload collisions without requesting an overwrite or losing the file listing', async () => {
  await render(); const picker = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(picker, 'files', { configurable: true, value: [new File(['hello'], 'existing.txt', { type: 'text/plain' })] });
  await act(async () => picker.dispatchEvent(new Event('change', { bubbles: true })));
  expect(host.textContent).toContain('The destination exists. Choose another name.'); expect(host.textContent).toContain('<img onerror=evil>.txt');
  const upload = requests.find(r => r.options?.method === 'PUT')!; expect(upload.path).toBe('/api/cdn/object?key=existing.txt'); expect(upload.path).not.toContain('overwrite');
});
it('requires explicit confirmation to revoke and preserves retry on failure', async () => {
  await render(); await click('Agent access'); await click('Revoke');
  expect(requests.filter(r => r.options?.method === 'DELETE')).toHaveLength(0);
  await click('Revoke access'); expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Could not revoke access. Try again.');
  failRevoke = false; await click('Revoke access'); expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(host.textContent).toContain('Grok access revoked.');
});
