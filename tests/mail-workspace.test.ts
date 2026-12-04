// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Dashboard from '../components/dashboard';
import type { Bootstrap, Mail } from '../components/shared';

let root: Root;
let host: HTMLDivElement;
let width = 1440;
const messages: Mail[] = ['First email', 'Second email'].map((subject, i) => ({
  id: `message-${i}`, mailbox_id: 'box', mailbox_address: 'me@example.com',
  sender: 'sender@example.com', sender_name: 'Sender', recipients: ['me@example.com'], cc: [], bcc: [],
  subject, snippet: `Preview ${i}`, text: `Email body ${i}`, created_at: '2026-10-08T12:00:00Z',
  is_read: 1, starred: 0, folder: 'inbox', direction: 'inbound', status: 'received',
}));
const bootstrap: Bootstrap = {
  mailboxes: [{ id: 'box', address: 'me@example.com', name: 'Personal', color: '#007aff', status: 'active', unread: 0 }],
  domains: [], drafts: [], counts: [{ mailbox_id: 'box', folder: 'inbox', count: 2, unread: 0 }],
  identity: 'me@example.com', provisioningConfigured: true, mcpUrl: 'https://mcp.example.com/mcp',
};
beforeEach(() => {
  window.history.replaceState(null, '', '/');
  width = 1440;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: query.includes('max-width') ? width <= Number(query.match(/\d+/)?.[0]) : width >= Number(query.match(/\d+/)?.[0]),
    media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return true; },
  })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (path: string | URL | Request) => {
    const url = new URL(String(path), 'http://localhost');
    if (url.pathname === '/api/bootstrap') return Response.json(bootstrap);
    if (url.pathname === '/api/messages') {
      const q = url.searchParams.get('q')?.toLowerCase() || '';
      const result = messages.filter((m) => m.subject.toLowerCase().includes(q));
      return Response.json({ messages: result, total: result.length, nextCursor: null });
    }
    if (url.pathname.endsWith('/thread')) return Response.json({ messages: [] });
    const message = messages.find((m) => url.pathname === `/api/messages/${m.id}`);
    if (message) return Response.json(message);
    throw new Error(`Unexpected test request: ${url.pathname}`);
  }));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});
async function render(viewport = 1440) {
  width = viewport;
  vi.stubGlobal('innerWidth', viewport);
  await act(async () => { root.render(createElement(Dashboard)); });
  expect(host.querySelectorAll('.inbox-row')).toHaveLength(2);
}
async function open(id: string) {
  await act(async () => { host.querySelector<HTMLButtonElement>(`[data-message-id="${id}"]`)!.click(); });
}

describe('mail workspace task controls', () => {
  it('focuses mail search with slash and keeps commands on Ctrl+K', async () => {
    await render();
    await act(async () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true })));
    await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Search mail');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Mail commands');
  });

  it('lets touch selection replace opening a message until Done', async () => {
    await render(390);
    const select = host.querySelector<HTMLButtonElement>('.mail-select-toggle')!;
    await act(async () => select.click());
    await open('message-0');
    expect(host.querySelector('.mail-content')?.getAttribute('data-selecting')).toBe('true');
    expect(host.querySelector('[data-message-id="message-0"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('.mail-plain-body')).toBeNull();
    await act(async () => select.click());
    expect(host.querySelector('.inbox-row.is-checked')).toBeNull();
    await open('message-0');
    expect(host.querySelector('.mail-plain-body')?.textContent).toBe('Email body 0');
  });

  it('keeps compact navigation names and read state available to assistive technology', async () => {
    await render(768);
    expect(host.querySelector('.sidebar-compose')?.getAttribute('aria-label')).toBe('Compose');
    expect(host.querySelector('.mail-brand')?.getAttribute('aria-label')).toBe('Mail HQ inbox');
    expect(host.querySelector('.command-launcher')?.getAttribute('aria-label')).toBe('Open commands');
    expect(host.querySelector('[data-message-id="message-0"] .sr-only')?.textContent).toBe('Read. ');
    expect(host.querySelector('.mail-result-count')?.getAttribute('aria-live')).toBe('polite');
  });

  it('announces a failed mail action as an error instead of success', async () => {
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (...args) => args[1]?.method === 'PATCH'
      ? Response.json({ error: 'Could not archive. Please retry.' }, { status: 503 })
      : originalFetch(...args));
    await render();
    await open('message-0');
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Archive · E"]')!.click());
    expect(host.querySelector('.mail-toast')?.getAttribute('role')).toBe('alert');
    expect(host.querySelector('.mail-toast')?.getAttribute('data-kind')).toBe('error');
    expect(host.querySelector('.mail-toast')?.textContent).toContain('Please retry');
  });
});

describe('mail split workspace', () => {
  it('restores a mailbox from a direct link', async () => {
    window.history.replaceState(null, '', '/#inbox?mailbox=box');
    await render();
    expect(host.querySelector('[aria-label="Switch mailbox"]')?.textContent).toContain('me@example.com');
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('mailboxId=box'))).toBe(true);
  });

  it('keeps sections in the URL and restores navigation from browser history', async () => {
    await render();
    await act(async () => Array.from(host.querySelectorAll<HTMLButtonElement>('[data-sidebar="menu-button"]'))
      .find(button => button.textContent === 'Mailboxes')!.click());
    expect(window.location.hash).toBe('#mailboxes');
    expect(host.querySelector('h1')?.textContent).toBe('Mailboxes');
    await act(async () => {
      window.history.replaceState(null, '', '/#inbox');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(host.querySelectorAll('.inbox-row')).toHaveLength(2);
  });

  it('shows unread folder totals for all mailboxes and the selected mailbox', async () => {
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (...args) => String(args[0]) === '/api/bootstrap' ? Response.json({ ...bootstrap,
      mailboxes: [...bootstrap.mailboxes, { ...bootstrap.mailboxes[0], id: 'work', address: 'work@example.com' }],
      counts: [{ mailbox_id: 'box', folder: 'inbox', count: 90, unread: 3 }, { mailbox_id: 'work', folder: 'inbox', count: 50, unread: 7 },
        { mailbox_id: 'work', folder: 'archive', count: 100, unread: 2 }],
    }) : originalFetch(...args));
    await render();
    const inboxBadge = () => Array.from(host.querySelectorAll('[data-sidebar="menu-item"]')).find(item => item.querySelector('button')?.textContent === 'Inbox')?.querySelector('[data-sidebar="menu-badge"]');
    expect(inboxBadge()?.textContent).toBe('10');
    expect(inboxBadge()?.getAttribute('aria-label')).toBe('10 unread messages');
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Switch mailbox"]')!.click());
    await act(async () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(option => option.textContent?.includes('work@example.com'))!.click());
    expect(inboxBadge()?.textContent).toBe('7');
    expect(host.querySelector('a[href="/ai"]')?.textContent).toBe('AI filters');
  });
  it('keeps the list and its scroll position while switching the reading pane', async () => {
    await render();
    const list = host.querySelector<HTMLElement>('.inbox-list')!;
    const surface = host.querySelector<HTMLElement>('.inbox-surface')!;
    list.scrollTop = 120;
    expect(host.querySelector('.mail-reader-empty')?.textContent).toContain('No message selected');
    await open('message-0');
    expect(surface.hidden).toBe(false);
    expect(host.querySelector('.inbox-list')).toBe(list);
    expect(list.scrollTop).toBe(120);
    expect(host.querySelectorAll('.mail-row-open')).toHaveLength(2);
    expect(host.querySelector('.mail-plain-body')?.textContent).toBe('Email body 0');
    expect(host.querySelector('[data-message-id="message-0"]')?.getAttribute('aria-current')).toBe('true');
    await open('message-1');
    expect(surface.hidden).toBe(false);
    expect(host.querySelector('.mail-plain-body')?.textContent).toBe('Email body 1');
    expect(host.querySelectorAll('.inbox-row.is-selected')).toHaveLength(1);
    expect(host.querySelector('[data-message-id="message-0"]')?.hasAttribute('aria-current')).toBe(false);
    expect(list.scrollTop).toBe(120);
  });
  it('updates the selected list row when navigating from the reader toolbar', async () => {
    await render();
    await open('message-0');
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Next message · J"]')!.click(); });
    expect(host.querySelector('.inbox-row.is-selected [data-message-id]')?.getAttribute('data-message-id')).toBe('message-1');
    expect(host.querySelector('.mail-plain-body')?.textContent).toBe('Email body 1');
    expect(host.querySelector<HTMLElement>('.inbox-surface')?.hidden).toBe(false);
  });
  it('shows one pane on phones and returns to the same list with Back', async () => {
    await render(390);
    const list = host.querySelector<HTMLElement>('.inbox-list')!;
    list.scrollTop = 90;
    expect(host.querySelector<HTMLElement>('.mail-reader-surface')?.hidden).toBe(true);
    await open('message-0');
    expect(host.querySelector<HTMLElement>('.inbox-surface')?.hidden).toBe(true);
    expect(host.querySelector<HTMLElement>('.mail-reader-surface')?.hidden).toBe(false);
    await act(async () => { host.querySelector<HTMLButtonElement>('.reader-back')!.click(); });
    expect(host.querySelector<HTMLElement>('.inbox-surface')?.hidden).toBe(false);
    expect(host.querySelector<HTMLElement>('.mail-reader-surface')?.hidden).toBe(true);
    expect(host.querySelector('.inbox-list')).toBe(list);
    expect(list.scrollTop).toBe(90);
  });
  it('keeps search available beside an open message and opens highlighted results', async () => {
    await render();
    await open('message-0');
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search mail"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Second');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(host.querySelectorAll('.inbox-row')).toHaveLength(1);
    expect(host.querySelector('.mail-reader-empty')).not.toBeNull();
    await open('message-1');
    expect(host.querySelector('.reader-subject mark')?.textContent).toBe('Second');
    expect(host.querySelector<HTMLElement>('.inbox-surface')?.hidden).toBe(false);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('folder=all&q=Second'))).toBe(true);
  });
});
