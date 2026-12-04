# CDN management

The owner can open **Workspace → CDN** (`/#cdn`) to browse public files, upload files, create folders, copy public URLs, download, copy, move/rename, and delete files. Agent access manages OAuth connections and optional API keys; Activity shows the latest 50 changes.

The UI uses Mail HQ's existing Geist fonts, monochrome tokens, tabs, buttons, and dialogs. Its scoped styles are in `app/cdn.css`. The standalone CDN agent page uses the same palette and bundled Geist fonts, with Connections, API keys, and Activity tabs. The existing design system is unchanged.

## Private integration

Production config binds `CDN` to the `CdnManagement` named entrypoint on the `cdn-agents` Worker. Portable installations can omit this binding; the tab is hidden when it is unavailable.

`/api/cdn/*` runs through Mail HQ's existing verified Access session and same-origin mutation checks. The signed-in account must be the configured `OWNER_EMAIL` and the account principal must be an admin. The local-development identity cannot invoke this integration. The CDN Worker separately checks that the forwarded owner identity is in its owner allowlist.

Only explicitly allowed file and connection routes are forwarded. Caller cookies, Access assertions, bearer credentials, and any supplied owner header are discarded; Mail HQ supplies the verified identity through the private service binding. The public CDN and owner page routes never trust that management header. There is no public endpoint that bypasses authentication.

The CDN implementation remains in the separate `admin.cdn/cdn-list/agent-service` project. Deploy it first when changing the management entrypoint, then build and deploy Mail HQ with `wrangler.production.jsonc`. No new Mail HQ database migration or agent key is required.

## File behavior

- Uploads stream and retain the CDN's 100 MB limit. The browser sends the file's content length, forwarded to the CDN service.
- Uploads and copy/move destinations preserve existing objects on name collisions. Copy/move checks the source ETag. A source that changes during a move is kept and the UI reports the partial operation.
- Delete and revoke actions require explicit confirmation. Folder deletion is not recursive.
- Public URLs include the object's ETag. Downloads through Mail HQ are returned as attachments; uploaded HTML is not rendered inside the workspace.
- The filter searches loaded entries. Pagination uses Load more. Reserved application/internal paths stay excluded.
- Public caches can retain deleted objects. Revocation blocks new requests; work already running may finish.

## Verification

`tests/cdn.test.ts` covers signed owner sessions, non-owner rejection, cross-origin mutations, route allowlisting, credential stripping, streaming, and disabled portable/local integrations. `tests/cdn-ui.test.ts` covers folder navigation and paging, untrusted names, failed folder creation, upload collision handling, and revocation confirmation/retry.

The CDN project's local Workers suite additionally exercises the named service binding, public-header rejection, protected paths, streamed uploads, owner audit entries, and API key revocation. Synthetic browser captures are recorded in `.impeccable/review/cdn/`; they do not establish live authenticated account behavior.
