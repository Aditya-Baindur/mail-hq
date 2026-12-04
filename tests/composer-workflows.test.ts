// @vitest-environment jsdom
import { act, createElement, StrictMode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Composer } from '../components/composer';
import { TooltipProvider } from '../components/ui/tooltip';
import type { Attachment, Draft, Mail } from '../components/shared';

const mailbox = { id: 'box', address: 'me@example.com', name: 'Me', color: '#666', status: 'active', unread: 0 };
const original = (id: string, size = 4): Attachment => ({ id, filename: `${id}.pdf`, size, content_type: 'application/pdf' });
const message: Mail = {
  id: 'message', mailbox_id: 'box', sender: 'sender@example.com', sender_name: 'Sender', recipients: ['me@example.com'],
  cc: [], bcc: [], subject: 'Files to review', snippet: 'Please review these files.', text: 'Please review these files.',
  created_at: '2026-10-19T12:00:00Z', is_read: 1, starred: 0, folder: 'inbox', direction: 'inbound', status: 'received',
  attachments: [original('first'), original('second')],
};
const savedDraft: Draft = {
  id: 'draft', mailbox_id: 'box', updated_at: '2026-10-19T12:00:00Z',
  data: { mailboxId: 'box', to: 'recipient@example.com', cc: '', bcc: '', subject: 'Do not lose this', text: 'My work', html: '<p>My work</p>', attachments: [], idempotencyKey: 'send-once' },
};
let root: Root;
let host: HTMLDivElement;
const onClose = vi.fn();
const onSent = vi.fn();
const fetchMock = vi.fn<typeof fetch>();
function Harness({ forward, draft }: { forward?: Mail; draft?: Draft }) {
  const [open, setOpen] = useState(true);
  return createElement(TooltipProvider, null, open ? createElement(Composer, {
    mailboxes: [mailbox], forward, draft,
    onClose() { onClose(); setOpen(false); },
    onSent() { onSent(); setOpen(false); },
  }) : null);
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('fetch', fetchMock);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  host.remove();
  fetchMock.mockReset();
  onClose.mockReset();
  onSent.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function render(props: { forward?: Mail; draft?: Draft }, key = 'composer') {
  await act(async () => root.render(createElement(StrictMode, null, createElement(Harness, { ...props, key }))));
}
function button(label: string) {
  const result = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(element => element.getAttribute('aria-label') === label || element.textContent?.trim() === label);
  expect(result, `button ${label}`).toBeDefined();
  return result!;
}
async function click(label: string) { await act(async () => button(label).click()); }
async function type(label: string, value: string) {
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function keyboardSend() {
  await act(async () => document.querySelector('form')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })));
}
function requests(path: string, method?: string) {
  return fetchMock.mock.calls.filter(([url, options]) => String(url) === path && (!method || options?.method === method));
}
function binary(size = 4) { return new Response(new Uint8Array(size), { headers: { 'Content-Type': 'application/octet-stream' } }); }
function uploaded(id: string, size = 4) { return Response.json({ ...original(id, size), id: `copy-${id}` }); }

describe('forward attachment preparation', () => {
  it('blocks button and keyboard sending until independent copies are ready, including under StrictMode', async () => {
    let finish!: (response: Response) => void;
    fetchMock.mockImplementation(async (url, options) => {
      if (url === '/api/attachments/first') return new Promise(resolve => { finish = resolve; });
      if (url === '/api/attachments/second') return binary();
      if (url === '/api/attachments?mailboxId=box') return uploaded((options?.headers as Record<string, string>)['X-Filename'].replace('.pdf', ''));
      if (url === '/api/send') return Response.json({ status: 'accepted' });
      return Response.json({ ok: true });
    });
    await render({ forward: message });
    await type('Recipients', 'recipient@example.com');
    expect(document.body.textContent).toContain('Adding original attachments');
    expect(button('Send').disabled).toBe(true);
    await keyboardSend();
    expect(requests('/api/send')).toHaveLength(0);
    await act(async () => finish(binary()));
    expect(requests('/api/attachments/first')).toHaveLength(1);
    const copies = requests('/api/attachments?mailboxId=box', 'POST');
    expect(copies).toHaveLength(2);
    expect(copies[0][1]?.headers).toMatchObject({ 'Content-Type': 'application/pdf', 'X-Filename': 'first.pdf' });
    expect((copies[0][1]?.body as ArrayBuffer).byteLength).toBe(4);
    expect(button('Send').disabled).toBe(false);
    await click('Send');
    const sent = JSON.parse(String(requests('/api/send')[0][1]?.body));
    expect(sent.attachmentIds).toEqual(['copy-first', 'copy-second']);
    expect(onSent).toHaveBeenCalledOnce();
  });

  it('retries only failed originals, preserves successful copies, and never sends while a failure is unresolved', async () => {
    let attempts = 0;
    fetchMock.mockImplementation(async (url, options) => {
      if (String(url).startsWith('/api/attachments/')) return binary();
      if (url === '/api/attachments?mailboxId=box') {
        const name = (options?.headers as Record<string, string>)['X-Filename'];
        if (name === 'second.pdf' && ++attempts === 1) return Response.json({ error: 'Upload interrupted. Retry this file.' }, { status: 503 });
        return uploaded(name.replace('.pdf', ''));
      }
      return Response.json({ status: 'accepted' });
    });
    await render({ forward: message });
    await type('Recipients', 'recipient@example.com');
    expect(document.body.textContent).toContain('Upload interrupted');
    expect(button('Send').disabled).toBe(true);
    await keyboardSend();
    expect(requests('/api/send')).toHaveLength(0);
    await click('Retry second.pdf');
    expect(requests('/api/attachments/first')).toHaveLength(1);
    expect(requests('/api/attachments/second')).toHaveLength(2);
    expect(requests('/api/attachments?mailboxId=box', 'POST')).toHaveLength(3);
    await click('Send');
    expect(JSON.parse(String(requests('/api/send')[0][1]?.body)).attachmentIds).toEqual(['copy-first', 'copy-second']);
  });

  it('requires an explicit exclusion for files beyond the attachment or encoded message limit', async () => {
    fetchMock.mockImplementation(async (url, options) => {
      if (String(url).startsWith('/api/attachments/')) return binary(2 * 1024 * 1024);
      if (url === '/api/attachments?mailboxId=box') return uploaded((options?.headers as Record<string, string>)['X-Filename'].replace('.pdf', ''), 2 * 1024 * 1024);
      return Response.json({ status: 'accepted' });
    });
    await render({ forward: { ...message, attachments: [original('first', 2 * 1024 * 1024), original('second', 2 * 1024 * 1024), original('oversized', 4 * 1024 * 1024)] } });
    await type('Recipients', 'recipient@example.com');
    expect(document.body.textContent).toContain('5 MB email limit');
    expect(document.body.textContent).toContain('3 MB attachment limit');
    expect(requests('/api/attachments/oversized')).toHaveLength(0);
    expect(requests('/api/attachments?mailboxId=box', 'POST')).toHaveLength(1);
    await click('Exclude second.pdf from forward');
    expect(button('Send').disabled).toBe(true);
    await click('Exclude oversized.pdf from forward');
    expect(document.body.textContent).toContain('Excluded from this forward: second.pdf, oversized.pdf');
    await click('Send');
    expect(JSON.parse(String(requests('/api/send')[0][1]?.body)).attachmentIds).toEqual(['copy-first']);
  });

  it('saves unresolved originals on close and resumes them on reopen without recopying a completed file', async () => {
    let interrupted = false;
    fetchMock.mockImplementation(async (url, options) => {
      if (url === '/api/attachments/first') return binary();
      if (url === '/api/attachments/second' && !interrupted) return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => { interrupted = true; reject(new DOMException('Aborted', 'AbortError')); });
      });
      if (url === '/api/attachments/second') return binary();
      if (url === '/api/attachments?mailboxId=box') return uploaded((options?.headers as Record<string, string>)['X-Filename'].replace('.pdf', ''));
      return Response.json({ ok: true });
    });
    await render({ forward: message });
    await click('Close');
    expect(onClose).toHaveBeenCalledOnce();
    const save = fetchMock.mock.calls.find(([url, options]) => String(url).startsWith('/api/drafts/') && options?.method === 'PUT')!;
    const saved = JSON.parse(String(save[1]?.body));
    expect(saved.data.attachments.map((file: Attachment) => file.id)).toEqual(['copy-first']);
    expect(saved.data.forwardAttachments.map((file: { status: string }) => file.status)).toEqual(['ready', 'pending']);
    await render({ draft: { ...savedDraft, data: saved.data } }, 'reopened');
    expect(requests('/api/attachments/first')).toHaveLength(1);
    expect(requests('/api/attachments?mailboxId=box', 'POST')).toHaveLength(2);
    expect(document.body.textContent).toContain('2 original attachments included');
  });

  it('queues the final attachment snapshot after an in-flight autosave before closing', async () => {
    let finishDownload!: (response: Response) => void;
    let finishSave!: (response: Response) => void;
    const saves: Array<{ data: { attachments: Attachment[] } }> = [];
    fetchMock.mockImplementation(async (url, options) => {
      if (url === '/api/attachments/first') return new Promise(resolve => { finishDownload = resolve; });
      if (url === '/api/attachments?mailboxId=box') return uploaded('first');
      if (String(url).startsWith('/api/drafts/') && options?.method === 'PUT') {
        saves.push(JSON.parse(String(options.body)));
        if (saves.length === 1) return new Promise(resolve => { finishSave = resolve; });
      }
      return Response.json({ ok: true });
    });
    await render({ forward: { ...message, attachments: [original('first')] } });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 950)); });
    expect(saves).toHaveLength(1);
    expect(saves[0].data.attachments).toHaveLength(0);
    await act(async () => finishDownload(binary()));
    await click('Close');
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finishSave(Response.json({ ok: true })));
    expect(saves).toHaveLength(2);
    expect(saves[1].data.attachments.map(file => file.id)).toEqual(['copy-first']);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('draft discard safeguards', () => {
  it('focuses Keep writing, cancels without losing work, and deletes only after confirmation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Each request owns a response body, including an autosave before deletion.
    fetchMock.mockImplementation(async () => Response.json({ ok: true }));
    await render({ draft: savedDraft });
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(requests('/api/drafts/draft', 'PUT')).toHaveLength(1);
    await click('Discard draft');
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('cannot be undone');
    expect(document.activeElement).toBe(button('Keep writing'));
    expect(requests('/api/drafts/draft', 'DELETE')).toHaveLength(0);
    await click('Keep writing');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.querySelector<HTMLInputElement>('[aria-label="Subject"]')?.value).toBe('Do not lose this');
    expect(document.querySelector('[aria-label="Message body"]')?.textContent).toBe('My work');
    expect(onClose).not.toHaveBeenCalled();
    await click('Discard draft');
    const confirm = document.querySelector<HTMLButtonElement>('[role="alertdialog"] button[data-variant="destructive"]')!;
    await act(async () => confirm.click());
    expect(requests('/api/drafts/draft', 'DELETE')).toHaveLength(1);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closes a blank composer without a destructive request or unnecessary confirmation', async () => {
    fetchMock.mockImplementation(async () => Response.json({ ok: true }));
    await render({});
    await click('Discard draft');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
