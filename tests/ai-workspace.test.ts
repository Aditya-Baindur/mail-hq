// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AiWorkspace from '../components/ai-workspace';

let root: Root, host: HTMLDivElement;
type SavedFilter = { id: string; name: string; instructions: string; mailbox_id: string; folder: string; threshold: number; version: number };
let saved: SavedFilter[];
let calls: { url: string; method: string; body: Record<string, unknown> }[];
let checked: number;
let runError: boolean;
let holdRun: (() => void) | undefined;
let pause: boolean;
let saveError: string;
const filter = (id = 'filter', name = 'Interview requests'): SavedFilter => ({ id, name, instructions: `Find ${name.toLowerCase()}.`, mailbox_id: 'box', folder: 'inbox', threshold: 0.8, version: 1 });
const result = (id = 'filter') => ({ filter: { id, name: saved.find(filter => filter.id === id)?.name || 'Interview requests', version: saved.find(filter => filter.id === id)?.version || 1 },
  stats: { total: 6, checked, matched: checked ? 1 : 0, pending: 6 - checked, truncated: 0 }, nextOffset: null,
  messages: checked ? [{ id: 'message', subject: 'Meet our hiring manager', sender: 'recruiter@example.com', snippet: 'Are you available Thursday?', probability: 0.99, is_read: 0, created_at: '2026-10-12' }] : [] });
beforeEach(() => {
  saved = []; calls = []; checked = 0; runError = false; pause = false; holdRun = undefined; saveError = '';
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost'), method = init?.method || 'GET', body = JSON.parse(String(init?.body || '{}'));
    calls.push({ url: url.pathname, method, body });
    if (url.pathname === '/api/bootstrap') return Response.json({ mailboxes: [{ id: 'box', address: 'work@example.com', name: 'Work', status: 'active' }] });
    if (url.pathname === '/api/ai/filters' && method === 'GET') return Response.json({ filters: saved });
    if (url.pathname === '/api/ai/filters' && method === 'POST') {
      if (saveError) return Response.json({ error: saveError }, { status: 503 });
      const created = { ...filter(), name: String(body.name).trim(), instructions: String(body.instructions).trim(), folder: String(body.folder), threshold: Number(body.threshold), mailbox_id: String(body.mailboxId) };
      saved = [...saved, created]; return Response.json({ filter: created });
    }
    if (method === 'PATCH' && url.pathname.startsWith('/api/ai/filters/')) {
      if (saveError) return Response.json({ error: saveError }, { status: 503 });
      const current = saved.find(filter => url.pathname.endsWith(`/${filter.id}`))!;
      if (body.version !== current.version) return Response.json({ error: 'This filter changed. Reload it before saving.' }, { status: 409 });
      const updated = { ...current, name: String(body.name).trim(), instructions: String(body.instructions).trim(), folder: String(body.folder), threshold: Number(body.threshold), version: current.version + 1 };
      saved = saved.map(filter => filter.id === updated.id ? updated : filter);
      return Response.json({ filter: updated });
    }
    if (url.pathname.endsWith('/run')) {
      if (pause) await new Promise<void>(resolve => { holdRun = resolve; });
      if (runError) return Response.json({ error: 'Cloudflare Clef could not evaluate this batch. Retry to resume.' }, { status: 502 });
      checked = Math.min(6, checked + 4); return Response.json({ stats: result().stats });
    }
    if (url.pathname.endsWith('/results')) return Response.json(result(url.pathname.split('/')[4]));
    if (url.pathname === '/api/ai/filters/filter' && method === 'DELETE') { saved = []; return Response.json({ ok: true }); }
    throw new Error(`Unexpected request ${method} ${url.pathname}`);
  }));
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
async function render() { await act(async () => root.render(createElement(AiWorkspace))); }
const button = (text: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === text)!;
async function click(text: string) { await act(async () => button(text).click()); }
async function example() { await render(); await click('Interview requests'); }
async function changeInstructions(value: string) {
  await act(async () => {
    const textarea = host.querySelector('textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function chooseFilter(name: string) {
  await act(async () => Array.from(host.querySelectorAll<HTMLButtonElement>('.ai-filter-list button')).find(button => button.querySelector('strong')?.textContent === name)!.click());
}
async function refresh() {
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Refresh saved filters"]')!.click());
}

describe('AI workspace', () => {
  it('saves a natural-language example and scans all batches without changing the normal mailbox', async () => {
    await example();
    expect(host.querySelector<HTMLAnchorElement>('a.ai-back')?.getAttribute('href')).toBe('/#inbox');
    expect(host.querySelector<HTMLAnchorElement>('.ai-agent-note a')?.getAttribute('href')).toBe('/#agents');
    await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(calls.find(c => c.method === 'POST' && c.url === '/api/ai/filters')?.body.instructions).toContain('Exclude job listings');
    expect(calls.filter(c => c.url.endsWith('/run'))).toHaveLength(2);
    expect(host.textContent).toContain('6 of 6 emails checked');
    expect(host.textContent).toContain('Scan complete');
    expect(host.querySelector('.ai-message')?.textContent).toContain('Meet our hiring manager');
    expect(calls.some(c => c.url.startsWith('/api/messages') && c.method !== 'GET')).toBe(false);
  });
  it('saves without running AI, then lets users delete a filter while keeping emails', async () => {
    await example(); await click('Save');
    expect(calls.some(c => c.url.endsWith('/run'))).toBe(false);
    await click('Delete');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('All emails stay');
    await click('Delete filter');
    expect(saved).toEqual([]);
    expect(calls.some(c => c.method === 'DELETE' && c.url === '/api/ai/filters/filter')).toBe(true);
  });
  it('shows provider errors without claiming the scan completed', async () => {
    await example(); runError = true;
    await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Retry to resume');
    expect(host.textContent).not.toContain('Scan complete');
    expect(button('Save & run').disabled).toBe(false);
  });
  it('stops after the in-flight batch and resumes unchecked mail on the next run', async () => {
    await example(); pause = true;
    await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(holdRun).toBeDefined();
    await click('Stop scan');
    await act(async () => { pause = false; holdRun!(); });
    expect(calls.filter(c => c.url.endsWith('/run'))).toHaveLength(1);
    expect(host.textContent).toContain('4 of 6 emails checked · 2 remaining');
    expect(host.textContent).toContain('Scan stopped');
    await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(calls.filter(c => c.url.endsWith('/run'))).toHaveLength(2);
    expect(host.textContent).toContain('Scan complete');
  });

  it('starts clean after assigning a default mailbox and protects browser departure only after editing', async () => {
    await render();
    expect(host.querySelector('.ai-save-status')?.textContent).not.toContain('Unsaved');
    const cleanLeave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(cleanLeave);
    expect(cleanLeave.defaultPrevented).toBe(false);
    await changeInstructions('Find real interview invitations.');
    expect(host.querySelector('.ai-save-status')?.textContent).toBe('Unsaved changes');
    const dirtyLeave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirtyLeave);
    expect(dirtyLeave.defaultPrevented).toBe(true);
  });

  it('refreshes matches without replacing edited instructions or silently adopting a newer save version', async () => {
    saved = [filter()];
    await render(); await chooseFilter('Interview requests');
    await changeInstructions('Only invitations from a person, excluding newsletters.');
    saved = [{ ...saved[0], instructions: 'Changed by an agent.', version: 2 }];
    const resultLoads = calls.filter(call => call.url.endsWith('/results')).length;
    await refresh();
    expect(host.querySelector('textarea')?.value).toBe('Only invitations from a person, excluding newsletters.');
    expect(calls.filter(call => call.url.endsWith('/results'))).toHaveLength(resultLoads + 1);
    expect(host.textContent).toContain('This filter changed elsewhere');
    await click('Save');
    expect(calls.find(call => call.method === 'PATCH')?.body.version).toBe(1);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Reload it before saving');
    expect(host.querySelector('textarea')?.value).toBe('Only invitations from a person, excluding newsletters.');
    expect(saved[0].instructions).toBe('Changed by an agent.');
    await click('Reload saved filter');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    await click('Discard changes');
    expect(host.querySelector('textarea')?.value).toBe('Changed by an agent.');
    expect(host.querySelector('.ai-save-status')?.textContent).toBe('All changes saved');
  });

  it('saves edited instructions before switching filters and lets users keep editing instead', async () => {
    saved = [filter(), filter('other', 'Invoices')];
    await render(); await chooseFilter('Interview requests');
    await changeInstructions('Find personal interview invitations only.');
    await chooseFilter('Invoices');
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Save your filter changes?');
    await click('Keep editing');
    expect(host.querySelector('textarea')?.value).toBe('Find personal interview invitations only.');
    expect(host.querySelector('.ai-intro h1')?.textContent).toBe('Interview requests');
    await chooseFilter('Invoices'); await click('Save and continue');
    expect(saved[0].instructions).toBe('Find personal interview invitations only.');
    expect(host.querySelector('.ai-intro h1')?.textContent).toBe('Invoices');
    expect(host.querySelector('textarea')?.value).toBe('Find invoices.');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('keeps the active editor and shows save failures inside the navigation dialog', async () => {
    saved = [filter(), filter('other', 'Invoices')];
    await render(); await chooseFilter('Interview requests');
    await changeInstructions('Preserve this carefully written filter.');
    await chooseFilter('Invoices'); saveError = 'Could not save this filter. Please try again.';
    await click('Save and continue');
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog?.querySelector('[role="alert"]')?.textContent).toBe(saveError);
    expect(host.querySelector('textarea')?.value).toBe('Preserve this carefully written filter.');
    expect(host.querySelector('.ai-intro h1')?.textContent).toBe('Interview requests');
    expect(saved[0].instructions).toBe('Find interview requests.');
    saveError = ''; await click('Save and continue');
    expect(saved[0].instructions).toBe('Preserve this carefully written filter.');
    expect(host.querySelector('.ai-intro h1')?.textContent).toBe('Invoices');
  });

  it('requires a choice before New filter clears a draft, and allows discarding incomplete changes', async () => {
    await render(); await changeInstructions('Incomplete filter instructions.');
    await refresh();
    expect(host.querySelector('textarea')?.value).toBe('Incomplete filter instructions.');
    await click('New filter');
    expect(button('Save and continue').disabled).toBe(true);
    await click('Keep editing');
    expect(host.querySelector('textarea')?.value).toBe('Incomplete filter instructions.');
    await click('New filter'); await click('Discard changes');
    expect(host.querySelector('textarea')?.value).toBe('');
    expect(host.querySelector('.ai-save-status')?.textContent).not.toContain('Unsaved');
    expect(calls.some(call => call.method === 'POST')).toBe(false);
  });

  it('guards Mailbox and agent navigation while preserving native opening in a new tab', async () => {
    await example();
    for (const selector of ['.ai-back', '.ai-agent-note a']) {
      const link = host.querySelector<HTMLAnchorElement>(selector)!;
      const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      await act(async () => link.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
      expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
      await click('Keep editing');
      expect(host.querySelector('textarea')?.value).toContain('Actual invitations');
    }
    const newTab = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true });
    // Suppress jsdom's unimplemented navigation after checking the application handler.
    const link = host.querySelector<HTMLAnchorElement>('.ai-back')!;
    const preventNavigation = (event: Event) => { expect(event.defaultPrevented).toBe(false); event.preventDefault(); };
    document.addEventListener('click', preventNavigation, { once: true });
    await act(async () => link.dispatchEvent(newTab));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });
});
