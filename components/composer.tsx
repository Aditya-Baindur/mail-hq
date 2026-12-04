'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Combobox } from './ui/combobox';
import { Button } from './ui/button';
import { Input } from './ui/input';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './ui/alert-dialog';
import {
  ArrowUp,
  Bold,
  Italic,
  Underline,
  List,
  ListOrdered,
  Link,
  Paperclip,
  Trash2,
  X,
  Quote,
  Check,
  Undo2,
  Type,
} from 'lucide-react';
import {
  api,
  bytes,
  ErrorNote,
  escapeHtml,
  IconButton,
  Modal,
  Spinner,
  type Attachment,
  type ComposeData,
  type Draft,
  type Mail,
  type Mailbox,
} from './shared';

type ForwardAttachment = {
  original: Attachment;
  status: 'pending' | 'copying' | 'ready' | 'failed' | 'excluded';
  attachmentId?: string;
  error?: string;
};
// Keep unresolved originals in the draft so closing it never silently drops files.
type ComposerData = ComposeData & { forwardAttachments?: ForwardAttachment[] };
const attachmentLimit = 3 * 1024 * 1024;
const messageLimit = 5 * 1024 * 1024;
function messageSize(value: ComposeData, extra: Attachment[] = []) {
  return new TextEncoder().encode(value.text + value.html).length + 30000 +
    [...value.attachments, ...extra].reduce((size, file) => size + Math.ceil(file.size / 3) * 4, 0);
}
function hasContent(value: ComposerData) {
  return !!(value.subject || value.text || value.to || value.cc || value.bcc || value.attachments.length || value.forwardAttachments?.length);
}

export function Composer({
  mailboxes,
  initialMailbox,
  reply,
  forward,
  draft,
  onClose,
  onSent,
}: {
  mailboxes: Mailbox[];
  initialMailbox?: string;
  reply?: Mail;
  forward?: Mail;
  draft?: Draft;
  onClose: () => void;
  onSent: () => void;
}) {
  const active = mailboxes.filter((b) => b.status === 'active');
  const id = useRef(draft?.id || crypto.randomUUID());
  const editor = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const saveChain = useRef<Promise<unknown>>(Promise.resolve());
  const alive = useRef(true);
  const saveDisabled = useRef(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const persisted = useRef(!!draft);
  const actionBusy = useRef(false);
  const uploadBusy = useRef(false);
  const copyRun = useRef<Promise<void> | null>(null);
  const copyController = useRef<AbortController | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const [data, setData] = useState<ComposerData>(
    () =>
      draft ? {
        ...draft.data,
        forwardAttachments: (draft.data as ComposerData).forwardAttachments?.map(file => ({
          ...file,
          status: file.status === 'copying' ? 'pending' : file.status,
        })),
      } : {
        mailboxId: reply?.mailbox_id || (active.some(box => box.id === forward?.mailbox_id) ? forward?.mailbox_id : undefined) || (active.some(box => box.id === initialMailbox) ? initialMailbox : undefined) || active[0]?.id || '',
        to: reply
          ? reply.direction === 'outbound'
            ? reply.recipients.join(', ')
            : reply.reply_to || reply.sender
          : '',
        cc: '',
        bcc: '',
        subject: reply
          ? /^re:/i.test(reply.subject)
            ? reply.subject
            : `Re: ${reply.subject}`
          : forward
            ? `Fwd: ${forward.subject}`
            : '',
        text: forward
          ? `\n\n---------- Forwarded message ----------\nFrom: ${forward.sender}\nSubject: ${forward.subject}\n\n${forward.text || forward.snippet}`
          : '',
        html: forward
          ? `<p><br></p><blockquote>${escapeHtml(`From: ${forward.sender}\nSubject: ${forward.subject}\n\n${forward.text || forward.snippet}`).replace(/\n/g, '<br>')}</blockquote>`
          : '',
        attachments: [],
        forwardAttachments: forward?.attachments?.length
          ? [...new Map(forward.attachments.map(file => [file.id, file])).values()].map(original => ({ original, status: 'pending' as const }))
          : undefined,
        replyToId: reply?.id,
        idempotencyKey: crypto.randomUUID(),
      },
  );
  const dataRef = useRef(data);
  const [extra, setExtra] = useState(!!(draft?.data.cc || draft?.data.bcc));
  const [formatting, setFormatting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [discardError, setDiscardError] = useState('');
  const [link, setLink] = useState<string | null>(null);
  const selection = useRef<Range | null>(null);
  const forwardFiles = data.forwardAttachments || [];
  const unresolvedFiles = forwardFiles.filter(file => file.status === 'pending' || file.status === 'copying' || file.status === 'failed');
  const preparingFiles = forwardFiles.some(file => file.status === 'pending' || file.status === 'copying');
  const tooLarge = messageSize(data) > messageLimit;
  const initialContent = useRef(data.html || escapeHtml(data.text).replace(/\n/g, '<br>'));
  // Dialog content mounts in a portal after this component's first effect.
  const attachEditor = useCallback((node: HTMLDivElement | null) => {
    editor.current = node;
    if (node) node.innerHTML = initialContent.current;
  }, []);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const changeData = useCallback((change: (current: ComposerData) => ComposerData) => {
    const next = change(dataRef.current);
    dataRef.current = next;
    if (alive.current) {
      setSaved(false);
      setData(next);
    }
  }, []);
  const update = (values: Partial<ComposerData>) => changeData(current => ({ ...current, ...values }));
  const save = (value: ComposerData) => {
    saveChain.current = saveChain.current
      .catch(() => {})
      .then(() =>
        api(`/drafts/${id.current}`, {
          method: 'PUT',
          body: JSON.stringify({ mailboxId: value.mailboxId, data: value }),
        }),
      ).then(() => { persisted.current = true; });
    return saveChain.current;
  };
  useEffect(() => {
    if (saveDisabled.current || !data.mailboxId || !hasContent(data))
      return;
    const timer = setTimeout(() => {
      if (saveDisabled.current) return;
      save(data)
        .then(() => {
          if (alive.current && dataRef.current === data && !saveDisabled.current) setSaved(true);
        })
        .catch((e) => {
          if (alive.current) setError(e.message);
        });
    }, 900);
    saveTimer.current = timer;
    return () => clearTimeout(timer);
  }, [data]);
  useEffect(() => {
    if (copyRun.current || saveDisabled.current || actionBusy.current || uploadBusy.current || !data.mailboxId ||
      !data.forwardAttachments?.some(file => file.status === 'pending')) return;
    const controller = new AbortController();
    copyController.current = controller;
    const updateFile = (sourceId: string, patch: Partial<ForwardAttachment>, copy?: Attachment) => {
      changeData(current => ({
        ...current,
        attachments: copy ? [...current.attachments, copy] : current.attachments,
        forwardAttachments: current.forwardAttachments?.map(file => file.original.id === sourceId ? { ...file, ...patch } : file),
      }));
    };
    // The deferred, shared run survives StrictMode's effect replay without a second upload.
    const task = Promise.resolve().then(async () => {
      while (alive.current && !controller.signal.aborted && !saveDisabled.current) {
        const next = dataRef.current.forwardAttachments?.find(file => file.status === 'pending');
        if (!next) break;
        const original = next.original;
        updateFile(original.id, { status: 'copying', error: undefined });
        try {
          if (original.size > attachmentLimit) throw new Error('This file exceeds the 3 MB attachment limit. Exclude it to continue.');
          const response = await fetch(`/api/attachments/${encodeURIComponent(original.id)}`, { signal: controller.signal });
          if (!response.ok) throw new Error('This file could not be retrieved. Retry or exclude it from this forward.');
          if (!response.headers.get('content-type')?.includes('application/octet-stream'))
            throw new Error('Your session could not download this file. Sign in again, then retry.');
          const content = await response.arrayBuffer();
          if (controller.signal.aborted || !alive.current) throw new Error('Attachment preparation was interrupted.');
          if (content.byteLength > attachmentLimit) throw new Error('This file exceeds the 3 MB attachment limit. Exclude it to continue.');
          if (messageSize(dataRef.current, [{ ...original, size: content.byteLength }]) > messageLimit)
            throw new Error('This file would exceed the 5 MB email limit. Remove another attachment and retry, or exclude this file.');
          const copy = await api<Attachment>(`/attachments?mailboxId=${encodeURIComponent(dataRef.current.mailboxId)}`, {
            method: 'POST',
            headers: { 'Content-Type': original.content_type || 'application/octet-stream', 'X-Filename': encodeURIComponent(original.filename) },
            body: content,
            signal: controller.signal,
          });
          updateFile(original.id, { status: 'ready', attachmentId: copy.id, error: undefined }, copy);
        } catch (failure) {
          updateFile(original.id, {
            status: controller.signal.aborted ? 'pending' : 'failed',
            error: controller.signal.aborted ? undefined : failure instanceof Error ? failure.message : 'This file could not be added. Retry or exclude it.',
          });
        }
      }
    }).finally(() => {
      if (copyRun.current === task) {
        copyRun.current = null;
        copyController.current = null;
      }
    });
    copyRun.current = task;
  }, [data, busy, uploading, changeData]);
  function command(name: string, value?: string) {
    editor.current?.focus();
    document.execCommand(name, false, value);
    if (editor.current) update({ html: editor.current.innerHTML, text: editor.current.innerText });
  }
  function pauseSave() {
    saveDisabled.current = true;
    if (saveTimer.current) clearTimeout(saveTimer.current);
  }
  async function close() {
    if (actionBusy.current || uploadBusy.current || discardOpen) return;
    pauseSave();
    actionBusy.current = true;
    setBusy(true);
    try {
      copyController.current?.abort();
      await copyRun.current;
      if (hasContent(dataRef.current)) await save(dataRef.current);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      saveDisabled.current = false;
      actionBusy.current = false;
      setBusy(false);
    }
  }
  async function discard() {
    if (actionBusy.current || uploadBusy.current) return;
    pauseSave();
    actionBusy.current = true;
    setBusy(true);
    setDiscardError('');
    try {
      copyController.current?.abort();
      await copyRun.current;
      await saveChain.current.catch(() => {});
      if (persisted.current) await api(`/drafts/${id.current}`, { method: 'DELETE' });
      setDiscardOpen(false);
      onClose();
    } catch (e) {
      setDiscardError((e as Error).message);
      saveDisabled.current = false;
      actionBusy.current = false;
      setBusy(false);
    }
  }
  async function submit() {
    if (actionBusy.current || uploadBusy.current || discardOpen) return;
    const current = dataRef.current;
    // The attachment section explains these blocked states for both send paths.
    if (current.forwardAttachments?.some(file => !['ready', 'excluded'].includes(file.status)) || messageSize(current) > messageLimit) return;
    if (!current.mailboxId || !current.text.trim() || !form.current?.reportValidity()) return;
    pauseSave();
    actionBusy.current = true;
    setBusy(true);
    setError('');
    try {
      await saveChain.current.catch(() => {});
      const recipients = (value: string) =>
        value
          .split(/[,;]+/)
          .map((x) => x.trim())
          .filter(Boolean);
      const result = await api<{ status: string; error?: string }>('/send', {
        method: 'POST',
        body: JSON.stringify({
          ...current,
          to: recipients(current.to),
          cc: recipients(current.cc),
          bcc: recipients(current.bcc),
          attachmentIds: current.attachments.map((a) => a.id),
          draftId: id.current,
        }),
      });
      if (result.status !== 'accepted')
        throw new Error(
          result.error ||
            (result.status === 'sending'
              ? 'This message is still being processed. Check Sent before retrying.'
              : 'Delivery status is uncertain. Check Sent before sending again.'),
        );
      onSent();
    } catch (e) {
      setError((e as Error).message);
      saveDisabled.current = false;
      actionBusy.current = false;
      setBusy(false);
    }
  }
  async function upload(files: FileList | null) {
    if (!files || actionBusy.current || uploadBusy.current || copyRun.current || preparingFiles) return;
    if (Array.from(files).some(file => file.size > attachmentLimit)) {
      setError('Each attachment must be under 3 MB. Remove the larger file and try again.');
      if (input.current) input.current.value = '';
      return;
    }
    uploadBusy.current = true;
    setUploading(true);
    setError('');
    try {
      for (const file of Array.from(files)) {
        if (messageSize(dataRef.current, [{ id: '', filename: file.name, size: file.size, content_type: file.type }]) > messageLimit)
          throw new Error('This email would exceed the 5 MB sending limit. Remove an attachment and try again.');
        const attachment = await api<Attachment>(`/attachments?mailboxId=${data.mailboxId}`, {
          method: 'POST',
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
            'X-Filename': encodeURIComponent(file.name),
          },
          body: file,
        });
        changeData(current => ({ ...current, attachments: [...current.attachments, attachment] }));
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      uploadBusy.current = false;
      setUploading(false);
      if (input.current) input.current.value = '';
    }
  }
  return (
    <Modal
      title={reply ? 'Reply' : forward ? 'Forward message' : draft ? 'Draft' : 'New message'}
      onClose={() => void close()}
      wide
    >
      <form
        ref={form}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            void submit();
          }
        }}
      >
        <div className="compose-fields">
          <label>
            <span>From</span>
            <Combobox
              label="Send from mailbox"
              className="sender-combobox"
              searchPlaceholder="Search senders…"
              emptyText="No sending mailboxes found."
              value={data.mailboxId}
              disabled={!!reply || data.attachments.length > 0 || forwardFiles.some(file => file.status !== 'excluded') || busy || uploading}
              onValueChange={(mailboxId) => update({ mailboxId })}
              options={active.map((b) => ({ value: b.id, label: b.address, description: b.name }))}
            />
          </label>
          <label>
            <span>To</span>
            <Input
              autoFocus={!reply}
              required
              disabled={busy}
              aria-label="Recipients"
              placeholder="name@example.com"
              value={data.to}
              onChange={(e) => update({ to: e.target.value })}
            />
            <button type="button" className="text-button" onClick={() => setExtra(!extra)}>
              Cc / Bcc
            </button>
          </label>
          {extra && (
            <>
              <label>
                <span>Cc</span>
                <Input
                  aria-label="Cc recipients"
                  disabled={busy}
                  value={data.cc}
                  onChange={(e) => update({ cc: e.target.value })}
                />
              </label>
              <label>
                <span>Bcc</span>
                <Input
                  aria-label="Bcc recipients"
                  disabled={busy}
                  value={data.bcc}
                  onChange={(e) => update({ bcc: e.target.value })}
                />
              </label>
            </>
          )}
          <label>
            <span>Subject</span>
            <Input
              required
              disabled={busy}
              aria-label="Subject"
              placeholder="Subject"
              value={data.subject}
              onChange={(e) => update({ subject: e.target.value })}
            />
          </label>
        </div>
        {formatting && (
          <div className="format-bar" role="toolbar" aria-label="Text formatting">
            {[
              [Bold, 'Bold', 'bold'],
              [Italic, 'Italic', 'italic'],
              [Underline, 'Underline', 'underline'],
              [List, 'Bullet list', 'insertUnorderedList'],
              [ListOrdered, 'Numbered list', 'insertOrderedList'],
              [Quote, 'Quote', 'formatBlock'],
              [Undo2, 'Undo', 'undo'],
            ].map(([Icon, label, cmd]) => {
              const I = Icon as typeof Bold;
              return (
                <button
                  key={label as string}
                  type="button"
                  aria-label={label as string}
                  title={label as string}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() =>
                    command(cmd as string, cmd === 'formatBlock' ? 'blockquote' : undefined)
                  }
                >
                  <I size={16} />
                </button>
              );
            })}
            <button
              type="button"
              aria-label="Insert link"
              title="Insert link"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                const s = window.getSelection();
                selection.current = s?.rangeCount ? s.getRangeAt(0) : null;
                setLink('');
              }}
            >
              <Link size={16} />
            </button>
          </div>
        )}
        {link !== null && (
          <div className="link-input">
            <Input
              aria-label="Link URL"
              autoFocus
              placeholder="https://example.com"
              value={link}
              onChange={(e) => setLink(e.target.value)}
            />
            <Button
              type="button"
              className="small-button"
              onClick={() => {
                try {
                  const url = new URL(link);
                  if (!['https:', 'http:', 'mailto:'].includes(url.protocol)) throw new Error();
                  editor.current?.focus();
                  if (selection.current) {
                    const s = window.getSelection();
                    s?.removeAllRanges();
                    s?.addRange(selection.current);
                  }
                  command('createLink', url.href);
                  setLink(null);
                } catch {
                  setError('Use a valid https:// or mailto: link.');
                }
              }}
            >
              Add link
            </Button>
            <IconButton label="Cancel link" onClick={() => setLink(null)}>
              <X size={14} />
            </IconButton>
          </div>
        )}
        <div
          ref={attachEditor}
          className="rich-editor"
          contentEditable={!busy}
          role="textbox"
          aria-label="Message body"
          aria-multiline="true"
          data-placeholder="Write a message…"
          suppressContentEditableWarning
          onInput={() =>
            update({ html: editor.current?.innerHTML || '', text: editor.current?.innerText || '' })
          }
          onPaste={(e) => {
            e.preventDefault();
            document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
          }}
        />
        {forwardFiles.length > 0 && (
          <section className="compose-forward-attachments" aria-label="Original attachments">
            <p role={unresolvedFiles.some(file => file.status === 'failed') ? 'alert' : 'status'}>
              {preparingFiles
                ? 'Adding original attachments… You can keep writing.'
                : unresolvedFiles.length
                  ? 'Some original attachments could not be added. Retry or exclude them before sending.'
                  : `${forwardFiles.filter(file => file.status === 'ready').length} original attachment${forwardFiles.filter(file => file.status === 'ready').length === 1 ? '' : 's'} included.`}
            </p>
            {unresolvedFiles.length > 0 && <ul>
              {unresolvedFiles.map(file => <li key={file.original.id}>
                <div>
                  <strong>{file.original.filename}</strong>
                  <span>{file.status === 'failed' ? file.error : file.status === 'copying' ? 'Adding attachment…' : 'Waiting to add attachment…'}</span>
                </div>
                {file.status === 'failed' && <div>
                  <Button type="button" variant="outline" size="sm" disabled={busy || uploading || preparingFiles}
                    aria-label={`Retry ${file.original.filename}`}
                    onClick={() => changeData(current => ({ ...current, forwardAttachments: current.forwardAttachments?.map(item => item.original.id === file.original.id ? { ...item, status: 'pending', error: undefined } : item) }))}>
                    Retry
                  </Button>
                  <Button type="button" variant="ghost" size="sm" disabled={busy || uploading || preparingFiles}
                    aria-label={`Exclude ${file.original.filename} from forward`}
                    onClick={() => changeData(current => ({ ...current, forwardAttachments: current.forwardAttachments?.map(item => item.original.id === file.original.id ? { ...item, status: 'excluded', error: undefined } : item) }))}>
                    Exclude
                  </Button>
                </div>}
              </li>)}
            </ul>}
            {forwardFiles.some(file => file.status === 'excluded') && <p>
              Excluded from this forward: {forwardFiles.filter(file => file.status === 'excluded').map(file => file.original.filename).join(', ')}.
            </p>}
          </section>
        )}
        {data.attachments.length > 0 && (
          <div className="compose-attachments">
            {data.attachments.map((a) => (
              <span key={a.id}>
                <Paperclip size={13} />
                {a.filename}
                <small>{bytes(a.size)}</small>
                <button
                  type="button"
                  aria-label={`Remove ${a.filename}`}
                  disabled={busy || uploading || preparingFiles}
                  onClick={() =>
                    changeData(current => ({
                      ...current,
                      attachments: current.attachments.filter(file => file.id !== a.id),
                      forwardAttachments: current.forwardAttachments?.map(file => file.attachmentId === a.id ? { ...file, status: 'excluded' } : file),
                    }))
                  }
                >
                  <X size={13} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="compose-error">
          {tooLarge && <ErrorNote message="This email exceeds the 5 MB sending limit. Remove an attachment or shorten the message." />}
          <ErrorNote message={error} />
        </div>
        <div className="compose-footer">
          <Button
            type="submit"
            className="primary"
            disabled={busy || uploading || unresolvedFiles.length > 0 || tooLarge || !data.mailboxId || !data.text.trim()}
          >
            {busy ? <Spinner /> : <ArrowUp size={17} />}Send
          </Button>
          <IconButton
            label="Formatting options"
            active={formatting}
            onClick={() => setFormatting(!formatting)}
          >
            <Type size={17} />
          </IconButton>
          <input
            ref={input}
            type="file"
            multiple
            hidden
            onChange={(e) => void upload(e.target.files)}
          />
          <IconButton
            label="Attach files"
            disabled={busy || uploading || preparingFiles}
            onClick={() => input.current?.click()}
          >
            {uploading ? <Spinner /> : <Paperclip size={18} />}
          </IconButton>
          <span className="draft-status" role="status" aria-live="polite">
            {uploading ? 'Uploading…' : preparingFiles ? 'Adding attachments…' : saved ? <><Check size={13} /> Draft saved</> : hasContent(data) ? 'Unsaved changes' : 'Saved as you write'}
          </span>
          <IconButton label="Discard draft" disabled={busy || uploading} onClick={() => {
            if (hasContent(dataRef.current)) { setDiscardError(''); setDiscardOpen(true); }
            else void discard();
          }}>
            <Trash2 size={17} />
          </IconButton>
        </div>
      </form>
      <AlertDialog open={discardOpen} onOpenChange={open => { if (!actionBusy.current) setDiscardOpen(open); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard this draft?</AlertDialogTitle>
            <AlertDialogDescription>Your message and its attachments will be removed from drafts. This cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <ErrorNote message={discardError} />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Keep writing</AlertDialogCancel>
            <Button type="button" variant="destructive" disabled={busy} onClick={() => void discard()}>
              {busy ? 'Discarding…' : 'Discard draft'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Modal>
  );
}
