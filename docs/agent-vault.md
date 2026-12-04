# Agent Vault: native storage and Chrome autofill

Agent Vault stores your credentials in Mail HQ's D1 database, encrypted with AES-256-GCM. MCP can generate credentials, list usernames, and request autofill. A separately paired Chrome extension retrieves the password and fills a matching website. There is no external password manager, VPS broker, Playwright runtime, or additional hosting service to deploy.

The extension design supersedes the earlier browser-broker proposal. It fills forms; your agent continues navigating and submitting the website itself. A `stored` response means only that a credential was saved. A `fill_requested` response means only that a request was queued. Neither confirms account registration or login.

## Security boundary

```mermaid
flowchart LR
  Agent[Agent / Grok] -->|Scoped OAuth, no passwords| MCP[Agent Vault MCP]
  MCP --> Policy[Ownership and website permissions]
  Policy --> DB[(D1 encrypted credentials)]
  Owner[Owner behind Cloudflare Access] --> Dashboard[Vault dashboard]
  Dashboard --> Policy
  Extension[Paired Chrome extension] -->|Signed requests| API[Extension-only API]
  API --> Policy
  API -->|Credential over HTTPS| Extension
  Extension -->|Exact origin, checked form| Website[Website]
```

**This keeps passwords out of MCP results, not out of a browser that an agent fully controls.** Once filled, passwords are accessible to the website, its scripts, browser debugging, screenshots of revealed fields, and a sufficiently privileged agent. Do not grant an agent DOM-reading/debugging privileges and then claim the agent cannot obtain the password. Do not sign into the owner dashboard or reveal application on an untrusted agent's browser. The extension's signing key, profile, and permissions are also part of the trusted environment.

The trusted components are the Worker code and deployment operator, the separate vault encryption secret, Cloudflare's runtime, the owner Access session, the paired extension/profile, and the chosen website. A compromised Worker can decrypt D1; AES-GCM does not protect against a compromised runtime holding the key. The vault key is never sent to the extension, dashboard, agent, D1, KV, or R2.

Username, account labels, website origin, grant metadata, and audit metadata are intentionally visible. Username, password, optional email, API credential and private account metadata are encrypted together in D1. Usernames are decrypted for authorized MCP listing and extension selection. API credentials are stored for owner reveal/export and are **not** injected by autofill.

## Deployment

1. Install and build Mail HQ as usual: `npm ci`, `npm run typecheck`, `npm test`, `npm run build`.
2. Apply migrations `0010_agent_vault.sql`, `0011_vault_website_policy.sql`, and `0012_vault_pairing_inbox.sql` using the existing D1 migration deployment workflow (`npm run db:remote` for the configured installation). Back up D1 before upgrades.
3. Generate an independent key with `openssl rand -base64 32`. Set it with `npx wrangler secret put VAULT_ENCRYPTION_KEY` using your deployment config. Never reuse `CONFIG_ENCRYPTION_KEY`.
4. Set `VAULT_KEY_ID=v1` and `VAULT_MCP_HOST=vault.example.com` in your Worker configuration. Add that hostname as a custom domain routed to the same Worker. It must differ from `MCP_HOST`. Deploy the Worker normally.
5. Keep the dashboard origin behind Cloudflare Access. The vault machine hostname must not require interactive Access: MCP has OAuth, and the extension has signed pairing authentication. Exclude this hostname from any catch-all redirects to old domains; its OAuth discovery URL must return JSON directly, without a redirect. The consent path `/vault/oauth/authorize` remains on the protected dashboard origin.
6. Choose **All websites except blocked domains** during MCP consent and extension pairing to let the agent save credentials for new HTTPS origins automatically. Alternatively, add each exact HTTPS origin under **Agent Vault → Websites** and grant individual website permissions. Generated passwords default to 32 characters; manually configured websites support 20–64. Origins are immutable. The blocklist covers a domain and all subdomains, across all ports. Disabling a saved website also stops its agent and extension use.
7. Install and pair the Chrome extension below. Connect your MCP client independently.

Agent Vault remains disabled for credential creation if its key is missing. Existing email endpoints, tokens, mailbox ownership and OAuth grants keep their original behavior. No existing connection receives vault scopes.

Environment settings:

| Name | Where | Purpose |
|---|---|---|
| `VAULT_ENCRYPTION_KEY` | Worker secret | 32 random bytes encoded as base64 |
| `VAULT_KEY_ID` | Worker variable | Non-secret key version, e.g. `v1` |
| `VAULT_PREVIOUS_KEYS` | Temporary Worker secret | JSON object of previous key IDs to base64 keys during migration |
| `VAULT_MCP_HOST` | Worker variable | Dedicated vault MCP/extension hostname |
| `VAULT_REVEAL_AUD` | Optional Worker variable | Audience of a distinct Access application on `/vault/reveal*` |

The feature reuses `DB`, `OAUTH_KV`, `APP_ORIGIN`, and the existing Access configuration. No broker environment variables or third-party password-manager tokens are used.

## Install and pair Chrome

1. Run `npm run vault:extension:package` to create `dist/agent-vault-extension.zip`, or use the repository's `extension/` directory directly.
2. Extract the ZIP, open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**. Select the extracted directory containing `manifest.json`. Pin Agent Vault to the toolbar.
3. On the Grok computer, open extension v1.2.0 or later. Enter the vault **origin**, e.g. `https://vault.example.com`, your **Mail HQ sign-in email**, and a browser name such as **Grok VPS**. Click **Request pairing**. Chrome asks for permission to contact the vault origin. The email only routes the request; it grants no access and requires no Mail HQ login on this computer.
4. On your main computer, open **Agent Vault → Pending browser approvals**. Requests appear automatically within 15 seconds. Click **Review request**, compare its fingerprint with the requesting extension, and check the confirmation. Select the exact websites this installation may use, or explicitly select **All websites except blocked domains, including future websites**, then **Approve pairing**. You can deny unfamiliar requests. Device names are unverified. Requests expire in ten minutes; approved installations expire in 30 days. The extension checks for approval while its popup is open and shows when it is connected; it never opens the Mail HQ login page. Use Refresh after reopening the popup if needed.
5. Open a supported form on an approved website and click **Fill login** or **Fill signup**. The extension never intentionally submits forms. Review them before continuing.

Private ECDSA signing keys are non-extractable Web Crypto keys in extension IndexedDB. Extension storage contains only configuration, pairing ID, fingerprint, owner email, device name, and settings opted into automatic handling. Credentials are transient; they are not cached, placed in Chrome storage, logged, or returned by extension commands to an agent.

The extension requests `activeTab`, `scripting`, `storage`, and `alarms`. It has **optional**, not automatically granted, HTTPS host permissions. It has no debugger, cookies, external messaging, remote code, or content-script API exposed to websites. Manual fills use the active tab permission. Enabling automatic handling asks for permission on that specific website, or on all HTTPS websites when the owner selects the all-websites option. Existing installations remain restricted until explicitly upgraded.

To let an agent request fills without opening the popup each time, enable **Handle agent fill requests on this website**. For a pairing approved for all websites, use **Handle agent fill requests on all unblocked websites** instead and accept Chrome’s HTTPS host permission prompt. Existing pairings can be broadened explicitly under **Agent Vault → Access → Chrome extensions**; then refresh the popup. The server checks the blocklist on every request, regardless of browser host permissions. Every 30 seconds, the extension checks the active tab. It fills only when exactly one unexpired request matches that origin. With competing requests, use the popup to choose. Chrome may delay background alarms or suspend an inactive profile, so one-minute requests may expire; issue a new request with a new idempotency key if necessary.

## Website coverage

Credentials can be stored for **any exact HTTPS origin**. There is no Gitea restriction or site-specific adapter registry.

Autofill supports visible top-frame HTML username/email/password inputs inside a same-origin POST form. From extension v1.2.2, it also supports JavaScript-managed forms that omit **both** `action` and `method`, including the form pattern reported on Workday. Their implicit destination is the current page; explicit GET/invalid methods or an action without POST still fail closed. A submit listener blocks the ordinary native GET fallback on these forms if their JavaScript handler fails to cancel submission, so credentials do not become URL parameters. It does not intentionally submit the form or change its attributes.

Each filled field receives focus, a native value update, an `InputEvent`, change, and real blur/focusout. This lets React controlled inputs and validators that commit on blur recognize the new value, including the validation pattern reported on EA. Input events contain no additional password copy in `data`. Synthetic input events do not impersonate trusted keystrokes; sites requiring those may still need manual interaction. These behaviors are tested with local React fixtures, not live Workday or EA accounts.

Signup fills up to two password fields; replacement mode requires `autocomplete="new-password"`. The extension rejects other origins, HTTP, hidden/disabled/read-only fields, unsafe submit-button overrides (including image buttons), unsafe base targets, explicit GET forms, cross-origin frames, ambiguous password forms, and missing forms. Relative destinations are resolved against the document's base URL before checking their origin. Shadow-root forms, multi-page username-first logins, cross-origin identity-provider forms, and unusual widgets may need manual interaction or a future reviewed extension enhancement. It does not bypass MFA, CAPTCHA, email verification, anti-bot controls or consent.

A website can run scripts when input events fire. The extension checks the DOM and form destination immediately before filling, but cannot make a compromised website safe. Only authorize origins you trust with that credential. Generated passwords are unique, reducing damage from a compromised site.

## Grok integration example

Configure a new, independently authenticated MCP connection:

```json
{
  "mcpServers": {
    "agent-vault": {
      "url": "https://vault.example.com/vault/mcp"
    }
  }
}
```

Use OAuth with PKCE S256. Sign in through Mail HQ and choose either individual websites or **All websites except blocked domains**, then select operations. Nothing is preselected. All-websites permission includes existing and future websites; it does not grant email access or remove human approval for rotation/deletion. The MCP client must support remote Streamable HTTP and OAuth discovery. If your Grok interface does not support a custom OAuth MCP server, use a compatible bot runner; this repository does not assume that every Grok product exposes the same connector settings.

Example sequence after pairing the extension and enabling the target website:

1. `vault_list_accounts` returns permitted website IDs, origins, account IDs and usernames.
2. Generate and save a credential:

```json
{
  "serviceId": "<website ID from vault_list_accounts>",
  "label": "research-account",
  "username": "research-user",
  "email": "research@example.com",
  "idempotencyKey": "<new UUID>"
}
```

Call **`vault_create_credential`** with those arguments. Keep its returned `accountId` and `serviceId`. With an all-websites **create** grant, replace `serviceId` with `"origin": "https://example.com"` to add that website automatically; supply exactly one of `serviceId` or `origin`. A path, HTTP origin, username/password URL or blocked domain is rejected. No password is returned. The website account has not been created yet.

3. Have Grok open that website's registration form. Call **`vault_request_fill`**:

```json
{
  "serviceId": "<same website ID>",
  "accountId": "<returned account ID>",
  "mode": "signup",
  "idempotencyKey": "<new UUID>"
}
```

The extension fills the active matching tab automatically when enabled, or the agent/user clicks the extension's **Fill signup** button. The agent can then submit the website form and handle its response. Stop for human verification when needed. Only the website can confirm successful registration.

4. Later, open the website's login form and request the same account with `mode: "login"`. The agent can list the saved username but receives no password.

Always reuse a request's idempotency key on retries. A changed request with the same key fails. A consumed or expired fill ticket cannot be reused; request a new ticket after expiry.

## Permissions and revocation

Vault scopes are `vault:list`, `vault:create`, `vault:use`, `vault:rotate`, and `vault:delete`. D1 additionally checks current ownership, website enablement, the owner’s blocklist, and each service/operation grant or explicitly consented all-websites operation. Broad creation permission is required to discover a new website by origin; a selected-website connection cannot broaden itself. MCP tokens expire after 15 minutes; connections expire after 30 days. D1 is checked on every use and token exchange, so revocation is not delayed by OAuth KV.

The **Pending browser approvals** inbox shows only unexpired requests addressed to the authenticated owner’s exact Mail HQ email, including requests from another computer. The requested email is never authentication. Approval and denial require the owner’s Access session and a same-origin mutation; targeted requests cannot be claimed by another owner, even with their request IDs. Old link-only extension requests are not broadcast into anyone’s inbox; update the extension to send a targeted request. Pairing requests are rate limited and capped at 20 pending requests per target. Denial and expiry fail closed. MCP OAuth setup is unchanged.

Agent Vault → Access lets owners revoke a connection, remove an individual or all-websites operation permission, change a paired extension’s all-websites setting, or revoke it. **Agent Vault → Websites → Blocked domains** accepts up to 200 bare hostnames (for example `example.com`, not a URL or wildcard). Case, internationalized names, IP spellings and trailing DNS dots are normalized. A domain block includes its subdomains, but does not match lookalikes such as `notexample.com`. Blocks apply to both individual and broad grants. They prevent new credential creation and future credential delivery, including queued fills; they do not delete stored credentials or sign out existing website sessions. Only the human dashboard can change this policy. Owner management and reveal remain available for recovery. Existing connections and pairings never gain broad access automatically; reconnect MCP and explicitly select it. Website disablement stops both agent and extension access. Pending fill delivery checks the requesting agent's current grant again. Revocation cannot remove a password already delivered into a browser or cancel a request already authorized in flight.

Rotation and credential deletion require an owner approval bound to the exact action, account, service, parameters and idempotency key. Approvals expire in five minutes and are single-use. A request from an agent is not approval. The owner can deny it; the agent retries the original request only after approval.

## Rotation, reveal, export and recovery

**Website password changes:** `vault_rotate_password` generates a pending replacement after human approval. It does not claim to change the website. Open the site's password-change form, fill the current password as needed, then choose **Fill replacement** in the extension for the new fields. Once the site accepts the change and you verify it, click **I updated the website — save replacement** in the dashboard. Until that explicit confirmation, the old encrypted password remains active. Discard the pending version if you have not changed the website. Deleting a vault credential deletes both versions and pending fill requests, not the external account.

**Owner reveal/export:** disabled until `VAULT_REVEAL_AUD` is configured. Create a separate Cloudflare Access application specifically for `https://mail.example.com/vault/reveal*`, require your human identities and MFA, choose a short session duration, and use its audience as `VAULT_REVEAL_AUD`. The route checks that audience instead of the dashboard audience. It requires a second explicit confirmation with a two-minute, single-use challenge bound to the exact Access assertion, owner and account. Reveal/export covers one owned account at a time, including a pending replacement. Responses have no-store and framing/referrer restrictions. Exports intentionally contain plaintext; store them securely. An ordinary dashboard or MCP token cannot use this route.

**Master-key rotation:** first back up D1 and the current key separately. Add the old key under its old ID to the `VAULT_PREVIOUS_KEYS` secret; configure a new random `VAULT_ENCRYPTION_KEY` with a new `VAULT_KEY_ID`; redeploy. Each owner can POST `{}` to `/api/vault/rekey` through their authenticated same-origin dashboard session. Repeat until `count` is zero (up to 100 records per call; rate limited to twice per minute). This re-encrypts current and pending credentials with fresh IVs, preserving optimistic concurrency. Verify all owners' rows are migrated before removing previous keys. Backups made under an old key still require that key; retain it privately for their retention period. Never simply replace or lose the key without this procedure.

Browser process strings and DOM values cannot be reliably zeroed by JavaScript. Closing the form or extension does not guarantee removal from process memory. Encrypted deleted rows may persist in database backups; retention policy and key custody remain operator responsibilities.

## Local development and verification

```sh
npm ci
cp .dev.vars.example .dev.vars
# Set LOCAL_DEV=true and a new local-only VAULT_ENCRYPTION_KEY in .dev.vars.
npm run db:local
npm run dev
npm run typecheck
npm test
npm run build
npm run vault:extension:package
```

Local dashboard development uses the existing localhost-only bypass. For an installed extension, use an HTTPS staging hostname routed to your development Worker; production extension code does not allow HTTP or bypass Access. The browser smoke test uses a temporary local HTTPS fixture and an isolated Chromium profile:

```sh
npm --prefix extension ci
cd extension
npx playwright install chromium
npm test
```

The browser test uses synthetic credentials and temporary loopback permissions. It tests the actual extension service worker, Web Crypto signatures, no credential storage, actual form filling, React controlled input state and blur validation, JavaScript-managed signup submission, and blocked native GET fallback. The React fixture is bundled locally using the repository's existing development dependencies; no fixture or framework code ships in the extension ZIP. Main tests exercise encryption/AAD/key misuse, scoped OAuth isolation, cross-user denial, expired/revoked grants, approval binding, rate limits, replay, idempotency, malicious parameters/destinations, injection-like content and credential-free MCP/audit/error results.

## Troubleshooting

- `KEY_UNAVAILABLE` / `DECRYPTION_FAILED`: check the vault key and key ID. Do not generate a replacement key for existing data. Restore the correct secret or previous-key mapping.
- Consent has no configured websites: select all-websites create/fill permissions, or add a website in the dashboard and restart consent.
- `WEBSITE_BLOCKED` / `NOT_AUTHORIZED`: check **Websites → Blocked domains**, website enablement, and the connection’s individual or all-websites operations. Broader Chrome host permission does not override server policy.
- `VAULT_ACCESS_DENIED`: check pairing expiry/revocation, selected website origins, clock synchronization, and the dedicated vault hostname. Re-pair after reinstalling the extension or changing its ID/profile.
- `NO_SUPPORTED_FORM` / `UNSAFE_FORM_DESTINATION`: check for a visible top-frame HTML form, a same-origin POST destination, or (v1.2.2+) both `action` and `method` absent for JavaScript submission. Explicit GET methods, cross-origin actions, submitter overrides, and unsafe base destinations remain blocked. Do not grant broader origins to silence this error.
- Password dots appear but the site still says required: update to v1.2.2, reload the extension, and request another fill. It now focuses and blurs each field to run validation. If it still fails, the site's exact URL and form behavior need investigation; a successful fill is not proof the site accepted the credential.
- `FILL_EXPIRED`: the ticket was used or its one-minute lifetime elapsed. Retry the workflow with a new fill request key.
- `OUTCOME_UNKNOWN`: a Worker request was interrupted after its execution was claimed. Inspect the dashboard/audit and existing credential before creating another one. There is no automatic replay of an ambiguous mutation.
- Reveal returns 403: configure the separate path Access application/audience; complete the confirmation in the same Access session before its two-minute expiry.
- Pairing request is missing: use extension v1.2.0 or later and enter the exact email shown under **Pending browser approvals** on your main machine. Wait up to 15 seconds or refresh the dashboard. Requests expire in ten minutes and cannot be reused after approval or denial. Older extensions use link-only requests; upgrade to use the inbox.
- `FINGERPRINT_CONFIRMATION_REQUIRED`: compare the extension fingerprint with the dashboard and select its confirmation before approving.
- Extension shows waiting: approve it on your main machine, then leave the popup open or click Refresh. No Mail HQ dashboard session is required on the Grok computer.
- `PAIRING_LIMIT` / `RATE_LIMITED`: deny stale pending requests or wait for the registration limit to reset before requesting again.

Implementation references: [Cloudflare Web Crypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/), [Chrome extension permissions](https://developer.chrome.com/docs/extensions/develop/concepts/declare-permissions), [Chrome isolated worlds](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts#isolated_world), [HTML form submission attributes](https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#form-submission-attributes), [React controlled inputs](https://react.dev/reference/react-dom/components/input#controlling-an-input-with-a-state-variable).
