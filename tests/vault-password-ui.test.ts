// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultPanel, passwordChangeBody } from '../components/vault-panel';
import { TooltipProvider } from '../components/ui/tooltip';

const accountId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const password = 'Correct-Horse-9';
let root: Root;
let host: HTMLDivElement;
const notify = vi.fn();

const payload = {
  accounts: [
    {
      accountId,
      serviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      origin: 'https://career17.sapsf.com',
      serviceLabel: 'career17-sapsf-com',
      label: 'scotia',
      username: 'ada@example.net',
      email: null,
      hasPassword: true,
      hasPending: true,
      blocked: false,
      policy: { length: 25, minLength: 8, maxLength: 25 },
    },
  ],
  pairings: [],
  approvals: [],
  connections: [],
  vaultMcpUrl: 'https://vault.example.com/vault/mcp',
};

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') return Response.json(payload);
      return Response.json({ ok: true, accountId });
    }),
  );
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(TooltipProvider, null, createElement(VaultPanel, { notify })));
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  notify.mockClear();
});

const button = (text: string) =>
  Array.from(document.querySelectorAll('button')).find((item) => item.textContent?.trim() === text);

async function type(id: string, value: string) {
  await act(async () => {
    const input = document.getElementById(id) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('owner password form', () => {
  it('rejects a mismatch locally and does not send the password', async () => {
    expect(passwordChangeBody(password, 'other').error).toBe('Those passwords do not match.');
    expect(passwordChangeBody(password, 'other').error).not.toContain(password);
    await act(async () => button('Set password')!.click());
    const fields = [...document.querySelectorAll('input')].map((input) => input.type);
    expect(fields).toEqual(['password', 'password']);
    await type(`vault-password-${accountId}`, password);
    await type(`vault-confirm-${accountId}`, 'Correct-Horse-8');
    await act(async () => button('Save password')!.click());
    const posts = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call) => (call[1] as RequestInit | undefined)?.method === 'POST',
    );
    expect(posts).toHaveLength(0);
    expect(document.body.textContent).toContain('Those passwords do not match.');
    expect(document.body.textContent).not.toContain(password);
  });

  it('saves a confirmed password and clears the fields', async () => {
    await act(async () => button('Set password')!.click());
    await type(`vault-password-${accountId}`, password);
    await type(`vault-confirm-${accountId}`, password);
    await act(async () => button('Save password')!.click());
    const posts = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((call) =>
      String(call[0]).includes('/password'),
    );
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String((posts[0][1] as RequestInit).body))).toEqual({
      password,
      confirm: password,
    });
    expect(notify).toHaveBeenCalledWith('Password updated.');
    expect(document.body.textContent).not.toContain(password);
    expect(document.querySelectorAll('input[type="password"]')).toHaveLength(0);
  });
});
