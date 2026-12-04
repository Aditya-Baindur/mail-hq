// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { AgentVault } from '../components/agent-vault';
import { TooltipProvider } from '../components/ui/tooltip';
const view = () => createElement(TooltipProvider, null, createElement(AgentVault));
const service = {
  id: '10000000-0000-4000-8000-000000000001',
  service_key: 'example',
  origin: 'https://example.com',
  enabled: 1,
  password_length: 32,
};
let root: Root, host: HTMLDivElement;
const account = {
  id: '40000000-0000-4000-8000-000000000001',
  service_id: service.id,
  label: 'work-account',
  state: 'stored',
  version: 1,
  last_used_at: null,
};
let services: (typeof service)[], accounts: (typeof account)[];
let actionFailure: boolean, websiteFailure: boolean;
const pairing = {
  id: '30000000-0000-4000-8000-000000000001',
  device_name: 'Grok VPS',
  fingerprint: 'ab'.repeat(12),
  extension_id: 'a'.repeat(32),
  created_at: new Date().toISOString(),
  expires_at: '2099-01-01T00:00:00.000Z',
};
let pendingPairings: (typeof pairing)[];
beforeEach(() => {
  pendingPairings = [];
  services = [service];
  accounts = [account];
  actionFailure = true;
  websiteFailure = false;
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
    vi.fn(async (path: string, options?: RequestInit) => {
      if (path === '/api/vault')
        return Response.json({
          services,
          accounts,
          connections: [],
          permissions: [],
          requests: [],
          events: [],
          extensions: [],
          mcpUrl: 'https://vault.example.com/vault/mcp',
          revealEnabled: false,
          blockedDomains: ['bank.example'],
          pendingPairings,
          pairingEmail: 'owner@example.net',
        });
      if (path === '/api/vault/actions' && options?.method === 'POST') {
        if (actionFailure) return Response.json({ status: 'failed', code: 'KEY_UNAVAILABLE' });
        const input = JSON.parse(options.body as string);
        if (input.operation === 'create') accounts = [{ ...account, label: input.label }];
        if (input.operation === 'delete') accounts = [];
        return Response.json({ status: 'completed' });
      }
      if (path === '/api/vault/services' && options?.method === 'POST') {
        if (websiteFailure) return Response.json({ error: 'The website could not be saved. Try again.' }, { status: 422 });
        const input = JSON.parse(options.body as string);
        services = [{ ...service, service_key: input.key, origin: input.origin }];
        return Response.json({ ok: true });
      }
      if (path === '/api/vault/blocked-domains') return Response.json({ ok: true });
      if (path === `/api/vault/accounts/${account.id}/password` && options?.method === 'POST') {
        return Response.json({ ok: true, accountId: account.id });
      }
      if (path === `/api/vault/pairings/${pairing.id}`) {
        pendingPairings = [];
        return Response.json({ ok: true });
      }
      throw new Error('Unexpected route');
    }),
  );
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
it('lets the owner manage blocked domains and explains all-websites consent', async () => {
  await act(async () => root.render(view()));
  const tab = [...host.querySelectorAll('[role="tab"]')].find(
    (b) => b.textContent === 'Websites',
  )!;
  await act(async () =>
    tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })),
  );
  expect(host.textContent).toContain('All websites except blocked domains');
  expect(host.textContent).toContain('bank.example');
  const input = host.querySelector<HTMLInputElement>('[aria-label="Domain to block"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      input,
      'payments.example',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () =>
    input
      .closest('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );
  expect(vi.mocked(fetch)).toHaveBeenCalledWith(
    '/api/vault/blocked-domains',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ domain: 'payments.example' }),
    }),
  );
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Unblock bank.example"]')!.click(),
  );
  expect(vi.mocked(fetch)).toHaveBeenCalledWith(
    '/api/vault/blocked-domains',
    expect.objectContaining({
      method: 'DELETE',
      body: JSON.stringify({ domain: 'bank.example' }),
    }),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it('shows incoming browser requests without an approval URL and requires fingerprint and permission choices', async () => {
  pendingPairings = [pairing];
  await act(async () => root.render(view()));
  const inbox = host.querySelector('[aria-label="Pending browser approvals"]')!;
  expect(inbox.textContent).toContain('Grok VPS');
  expect(inbox.textContent).toContain('owner@example.net');
  await act(async () =>
    [...inbox.querySelectorAll('button')]
      .find((b) => b.textContent === 'Review request')!
      .click(),
  );
  const approve = [...host.querySelectorAll('button')].find(
    (b) => b.textContent === 'Approve pairing',
  )!;
  expect(approve.disabled).toBe(true);
  const check = async (text: string) =>
    act(async () =>
      [...host.querySelectorAll('label')]
        .find((l) => l.textContent?.includes(text))!
        .querySelector<HTMLButtonElement>('[role="checkbox"]')!
        .click(),
    );
  await check('All websites except blocked domains');
  expect(approve.disabled).toBe(true);
  await check('I checked this fingerprint');
  expect(approve.disabled).toBe(false);
  await act(async () => approve.click());
  expect(vi.mocked(fetch)).toHaveBeenCalledWith(
    `/api/vault/pairings/${pairing.id}`,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        serviceIds: [],
        allWebsites: true,
        fingerprint: pairing.fingerprint,
      }),
    }),
  );
  expect(host.textContent).toContain('Extension paired');
  expect(host.textContent).toContain('No browser requests waiting for approval.');
});
it('refreshes pending requests automatically, escapes device names and lets the owner deny them', async () => {
  vi.useFakeTimers();
  await act(async () => root.render(view()));
  pendingPairings = [{ ...pairing, device_name: '<img src=x onerror=alert(1)>' }];
  await act(async () => vi.advanceTimersByTimeAsync(15000));
  const inbox = host.querySelector('[aria-label="Pending browser approvals"]')!;
  expect(inbox.textContent).toContain('<img src=x onerror=alert(1)>');
  expect(inbox.querySelector('img')).toBeNull();
  await act(async () =>
    [...inbox.querySelectorAll('button')].find((b) => b.textContent === 'Deny')!.click(),
  );
  expect(vi.mocked(fetch)).toHaveBeenCalledWith(
    `/api/vault/pairings/${pairing.id}`,
    expect.objectContaining({ method: 'DELETE' }),
  );
  expect(host.textContent).toContain('Pairing request denied');
  expect(host.textContent).toContain('No browser requests waiting for approval.');
});
it('keeps credentials masked and requires confirmation before deleting or replacing', async () => {
  await act(async () => root.render(view()));
  expect(host.textContent).toContain('work-account');
  expect(host.querySelector('[aria-label="Password masked"]')).not.toBeNull();
  expect(host.querySelector('a[href*="/vault/reveal"]')).toBeNull();
  const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Delete')!;
  await act(async () => button.click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    'does not delete the account on the website',
  );
  expect(vi.mocked(fetch).mock.calls.filter(([, o]) => o?.method === 'POST')).toHaveLength(0);
});
it.each([
  ['Delete', 'Delete credential', 'Credential deleted'],
  ['Replace password', 'Generate replacement', 'Replacement generated'],
])('keeps a failed %s operation visible in its dialog and supports retry', async (trigger, action, success) => {
  await act(async () => root.render(view()));
  await act(async () =>
    [...host.querySelectorAll('button')].find((b) => b.textContent === trigger)!.click(),
  );
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await act(async () =>
    [...dialog.querySelectorAll('button')]
      .find((b) => b.textContent === action)!
      .click(),
  );
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Vault operation failed');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(document.body.textContent).not.toContain(success);
  actionFailure = false;
  await act(async () =>
    [...dialog.querySelectorAll('button')].find((b) => b.textContent === action)!.click(),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(host.textContent).toContain(success);
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

async function fill(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function submit(dialog: HTMLElement) {
  await act(async () => dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
}

it('announces credential failures within the form, preserves input and clears the error on retry', async () => {
  await act(async () => root.render(view()));
  await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'New credential')!.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const label = dialog.querySelector<HTMLInputElement>('input[placeholder="work-account"]')!;
  const username = [...dialog.querySelectorAll('label')].find((l) => l.textContent === 'Username')!.querySelector('input')!;
  await fill(label, 'personal-account');
  await fill(username, 'alex');
  await submit(dialog);
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('KEY_UNAVAILABLE');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(label.value).toBe('personal-account');
  expect(username.value).toBe('alex');
  expect(dialog.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);
  actionFailure = false;
  await submit(dialog);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(host.textContent).toContain('Credential stored');
  expect(host.textContent).toContain('personal-account');
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

it('leads from adding a website to creating a credential and keeps failed setup recoverable', async () => {
  services = [];
  accounts = [];
  websiteFailure = true;
  await act(async () => root.render(view()));
  const setup = host.querySelector('[aria-label="Get started with Agent Vault"]')!;
  expect(setup.textContent).toContain('Add your first website');
  expect(setup.querySelector('a')?.href).toBe('https://github.com/Aditya-Baindur/mail-hq/blob/main/docs/agent-vault.md#install-and-pair-chrome');
  expect(host.querySelector<HTMLDetailsElement>('.vault-browser-status')?.open).toBe(false);
  await act(async () => setup.querySelector<HTMLButtonElement>('button')!.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const label = dialog.querySelector<HTMLInputElement>('input[placeholder="example-com"]')!;
  const origin = dialog.querySelector<HTMLInputElement>('input[type="url"]')!;
  await fill(label, 'personal-site');
  await fill(origin, 'https://personal.example');
  await submit(dialog);
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('The website could not be saved. Try again.');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(label.value).toBe('personal-site');
  expect(origin.value).toBe('https://personal.example');
  websiteFailure = false;
  await submit(dialog);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(setup.textContent).toContain('Save your first credential');
  expect(setup.querySelector('button')?.textContent).toContain('New credential');
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await act(async () => setup.querySelector<HTMLButtonElement>('button')!.click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('New credential');
});

it('clears a failed dialog error when the owner closes it or starts another operation', async () => {
  await act(async () => root.render(view()));
  await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Delete')!.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await act(async () => [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Delete credential')!.click());
  expect(dialog.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'New credential')!.click());
  expect(document.querySelector('[role="dialog"] [role="alert"]')).toBeNull();
});

it('validates confirmation before setting a password and clears both fields after saving', async () => {
  await act(async () => root.render(view()));
  await act(async () =>
    [...host.querySelectorAll('button')].find((b) => b.textContent === 'Set password')!.click(),
  );
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const pwd = dialog.querySelector<HTMLInputElement>('input[name="password"]')!;
  const confirm = dialog.querySelector<HTMLInputElement>('input[name="confirm"]')!;
  await fill(pwd, 'OwnerSecret!1234');
  await fill(confirm, 'DifferentSecret!1234');
  await submit(dialog);
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('do not match');
  expect(
    vi.mocked(fetch).mock.calls.filter(([p]) => p === `/api/vault/accounts/${account.id}/password`),
  ).toHaveLength(0);

  await fill(confirm, 'OwnerSecret!1234');
  await submit(dialog);
  expect(vi.mocked(fetch)).toHaveBeenCalledWith(
    `/api/vault/accounts/${account.id}/password`,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ password: 'OwnerSecret!1234', confirm: 'OwnerSecret!1234' }),
    }),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(host.textContent).toContain('Password updated');
  expect(document.body.textContent).not.toContain('OwnerSecret!1234');
});
