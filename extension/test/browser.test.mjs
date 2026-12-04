import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createServer } from 'node:https';
import { mkdtemp, readFile, writeFile, copyFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
const marker = 'SYNTHETIC_BROWSER_PASSWORD_NEVER_IN_RESULT';
const files = [
  'manifest.json',
  'background.js',
  'security.js',
  'popup.html',
  'popup.js',
  'popup.css',
];
test(
  'loads the actual extension, signs requests and fills an isolated website tab',
  { timeout: 60000 },
  async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'vault-chrome-')),
      extension = join(temporary, 'extension');
    await mkdir(extension);
    for (const file of files) await copyFile(resolve(file), join(extension, file));
    const fixture = await build({
      entryPoints: [resolve('test/fixtures/react-form.jsx')],
      bundle: true,
      write: false,
      platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    // Test fixture grants browser hosts for the optional all-websites mode;
    // production requests these only in response to an explicit user gesture.
    const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
    manifest.host_permissions = ['https://*/*'];
    await writeFile(join(extension, 'manifest.json'), JSON.stringify(manifest));
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(temporary, 'key.pem'),
        '-out',
        join(temporary, 'cert.pem'),
        '-subj',
        '/CN=localhost',
        '-days',
        '1',
      ],
      { stdio: 'ignore' },
    );
    let publicKey,
      serverOrigin,
      requestOrigin,
      signatureCount = 0,
      broadApproved = false,
      pairApproved = false,
      queued = false,
      blocked = false,
      fillCount = 0,
      deniedRequest;
    const canonical = (value) =>
      Array.isArray(value)
        ? `[${value.map(canonical).join(',')}]`
        : value && typeof value === 'object'
          ? `{${Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
              .join(',')}}`
          : JSON.stringify(value);
    const server = createServer(
      {
        key: await readFile(join(temporary, 'key.pem')),
        cert: await readFile(join(temporary, 'cert.pem')),
      },
      async (req, res) => {
        if (req.url === '/react-form.js') {
          res.writeHead(200, { 'Content-Type': 'text/javascript' });
          res.end(fixture.outputFiles[0].contents);
          return;
        }
        if (['/signup', '/validation'].includes(req.url)) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<div id="root"></div><script src="/react-form.js"></script>');
          return;
        }
        if (req.url === '/native-fallback') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(
            '<form><input name="username" autocomplete="username"><input name="password" type="password" autocomplete="new-password"><button>Submit</button></form>',
          );
          return;
        }
        if (req.url === '/login') {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(
            '<form method="post" action="/login"><input name="username" autocomplete="username"><input type="password" name="password"><button>Login</button></form>',
          );
          return;
        }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const input = raw ? JSON.parse(raw) : {};
        requestOrigin = req.headers.origin;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
        if (req.url === '/vault/extension/register') {
          assert.equal(input.ownerEmail, 'owner@example.net');
          assert.equal(input.deviceName, 'Grok VPS');
          publicKey = await crypto.subtle.importKey(
            'jwk',
            input.publicKey,
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['verify'],
          );
          res.end(
            JSON.stringify({
              pairingId: '30000000-0000-4000-8000-000000000001',
              fingerprint: 'ab'.repeat(12),
              expiresAt: new Date(Date.now() + 600000).toISOString(),
              authorizeUrl: `${serverOrigin}/authorize`,
            }),
          );
          return;
        }
        if (req.url === '/vault/extension') {
          const { signature, ...message } = input;
          const valid = await crypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' },
            publicKey,
            Buffer.from(signature, 'base64'),
            new TextEncoder().encode(canonical(message)),
          );
          assert.equal(valid, true);
          signatureCount++;
          assert.match(requestOrigin || '', /^chrome-extension:\/\/[a-p]{32}$/);
          if (!pairApproved) assert.equal(message.action, 'status');
          if (blocked && message.action !== 'status') {
            res.writeHead(403);
            res.end(JSON.stringify({ error: 'WEBSITE_BLOCKED' }));
            deniedRequest?.();
            return;
          }
          if (message.action === 'fill') {
            fillCount++;
            queued = false;
            assert.equal(message.origin, serverOrigin);
            res.end(JSON.stringify({ username: 'browser-user', password: marker }));
            return;
          }
          if (message.action === 'accounts') {
            res.end(
              JSON.stringify({
                accounts: [
                  {
                    id: '40000000-0000-4000-8000-000000000001',
                    label: 'browser-test',
                    username: 'browser-user',
                  },
                ],
              }),
            );
            return;
          }
          res.end(
            JSON.stringify(
              message.action === 'status'
                ? {
                    paired: pairApproved,
                    state: pairApproved ? 'approved' : 'pending',
                    allWebsites: broadApproved,
                    expiresAt: new Date(Date.now() + 600000).toISOString(),
                  }
                : {
                    requests: queued
                      ? [
                          {
                            id: '50000000-0000-4000-8000-000000000001',
                            accountId: '40000000-0000-4000-8000-000000000001',
                            mode: 'login',
                          },
                        ]
                      : [],
                  },
            ),
          );
          return;
        }
        res.end('{}');
      },
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    serverOrigin = `https://localhost:${server.address().port}`;
    let context;
    try {
      context = await chromium.launchPersistentContext(join(temporary, 'profile'), {
        headless: true,
        channel: 'chromium',
        ignoreHTTPSErrors: true,
        args: [
          `--disable-extensions-except=${extension}`,
          `--load-extension=${extension}`,
          '--ignore-certificate-errors',
        ],
      });
      let worker = context.serviceWorkers()[0];
      if (!worker) worker = await context.waitForEvent('serviceworker');
      const id = new URL(worker.url()).host;
      const popup = await context.newPage();
      await popup.goto(`chrome-extension://${id}/popup.html`);
      const pageCount = context.pages().length;
      await popup.locator('#server').fill(serverOrigin);
      await popup.locator('#owner-email').fill('owner@example.net');
      await popup.locator('#device-name').fill('Grok VPS');
      await popup.locator('#connect').click();
      await popup.waitForFunction(() =>
        document.querySelector('#status').textContent.includes('Waiting for approval'),
      );
      assert.equal(
        context.pages().length,
        pageCount,
        'Pairing must not open a Mail HQ sign-in tab',
      );
      assert.ok(!context.pages().some((page) => page.url().includes('/authorize')));
      assert.equal(fillCount, 0);
      // Upgrading a legacy link-only pending request must let the user resend
      // it to the dashboard inbox immediately, without waiting for expiry.
      await worker.evaluate(() => chrome.storage.local.remove('ownerEmail'));
      await popup.locator('#refresh').click();
      await popup.waitForFunction(() =>
        document.querySelector('#status').textContent.includes('request pairing again'),
      );
      assert.equal(await popup.locator('#connect').isEnabled(), true);
      await worker.evaluate(() =>
        chrome.storage.local.set({ ownerEmail: 'owner@example.net' }),
      );
      await popup.locator('#refresh').click();
      await popup.waitForFunction(() =>
        document.querySelector('#status').textContent.includes('Waiting for approval'),
      );
      // Simulate approval from the separate owner session. The real popup
      // notices it on its next status poll without any dashboard login here.
      pairApproved = true;
      await popup.waitForFunction(() => document.querySelector('#pair').hidden, null, {
        timeout: 10000,
      });
      assert.match(await popup.locator('#status').textContent(), /Approved and connected/);
      const website = await context.newPage();
      await website.goto(`${serverOrigin}/login`);
      await website.bringToFront();
      // Send from the real extension page while the website is the active tab.
      const result = await popup.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'fill',
          accountId: '40000000-0000-4000-8000-000000000001',
          mode: 'login',
        }),
      );
      assert.deepEqual(result, { ok: true });
      assert.ok(!JSON.stringify(result).includes(marker));
      assert.equal(await website.locator('[name=username]').inputValue(), 'browser-user');
      assert.equal(await website.locator('[type=password]').inputValue(), marker);
      assert.ok(signatureCount >= 1);
      assert.equal(website.url(), `${serverOrigin}/login`);
      assert.deepEqual(
        await popup.evaluate(() =>
          chrome.runtime.sendMessage({ action: 'automatic-all', enabled: true }),
        ),
        { error: 'APPROVE_ALL_WEBSITES_IN_DASHBOARD' },
      );
      broadApproved = true;
      assert.deepEqual(
        await popup.evaluate(() =>
          chrome.runtime.sendMessage({ action: 'automatic-all', enabled: true }),
        ),
        { ok: true },
      );
      await website.locator('[type=password]').fill('');
      queued = true;
      await worker.evaluate(() =>
        chrome.alarms.create('vault-fill', { when: Date.now() + 50 }),
      );
      await website.waitForFunction(
        (password) => document.querySelector('[type=password]').value === password,
        marker,
        { timeout: 5000 },
      );
      assert.equal(fillCount, 2);
      // A server-side block on an already configured site prevents polling
      // from retrieving credentials, even with broad Chrome host permission.
      await website.locator('[type=password]').fill('');
      blocked = true;
      queued = true;
      const denied = new Promise((resolve) => {
        deniedRequest = resolve;
      });
      await worker.evaluate(() =>
        chrome.alarms.create('vault-fill', { when: Date.now() + 50 }),
      );
      await denied;
      assert.equal(await website.locator('[type=password]').inputValue(), '');
      assert.equal(fillCount, 2);
      const storage = await worker.evaluate(() => chrome.storage.local.get(null));
      assert.ok(!JSON.stringify(storage).includes(marker));

      blocked = false;
      queued = false;
      const errors = [];
      website.on('pageerror', (error) => errors.push(error.message));
      website.on('console', (message) => errors.push(message.text()));
      const fillSignup = () =>
        popup.evaluate(() =>
          chrome.runtime.sendMessage({
            action: 'fill',
            accountId: '40000000-0000-4000-8000-000000000001',
            mode: 'signup',
          }),
        );
      for (const path of ['/signup', '/validation']) {
        await website.goto(`${serverOrigin}${path}`);
        await website.locator('input[name=confirmation]').waitFor();
        await website.bringToFront();
        assert.equal(await website.locator('[role=alert]').count(), 3);
        const filled = await fillSignup();
        assert.deepEqual(filled, { ok: true });
        assert.ok(!JSON.stringify(filled).includes(marker));
        // These test React state and blur validation, not just password dots.
        await website.waitForFunction(
          () => document.querySelector('output').dataset.ready === 'true',
        );
        assert.equal(await website.locator('[role=alert]').count(), 0);
        assert.equal(await website.locator('[name=password]').inputValue(), marker);
        assert.equal(await website.locator('[name=confirmation]').inputValue(), marker);
        assert.equal(await website.locator('output').getAttribute('data-submitted'), 'false');
        await website.locator('button').click();
        await website.waitForFunction(
          () => document.querySelector('output').dataset.submitted === 'true',
        );
        assert.equal(website.url(), `${serverOrigin}${path}`);
      }
      // No JS submit handler: a click must not leak the password into a GET URL.
      await website.goto(`${serverOrigin}/native-fallback`);
      assert.deepEqual(await fillSignup(), { ok: true });
      const navigation = [];
      website.on('request', (request) => {
        if (request.isNavigationRequest()) navigation.push(request.url());
      });
      await website.evaluate(() => {
        document.querySelector('form').addEventListener('submit', () => {
          setTimeout(() => {
            document.body.dataset.checked = 'true';
          }, 0);
        });
      });
      await website.locator('button').click();
      await website.waitForFunction(() => document.body.dataset.checked === 'true');
      assert.deepEqual(navigation, []);
      assert.equal(website.url(), `${serverOrigin}/native-fallback`);
      assert.deepEqual(errors, []);
      assert.ok(
        !JSON.stringify(await worker.evaluate(() => chrome.storage.local.get(null))).includes(
          marker,
        ),
      );
    } finally {
      await context?.close();
      await new Promise((resolve) => server.close(resolve));
      await rm(temporary, { recursive: true, force: true });
    }
  },
);
