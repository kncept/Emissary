import { useEffect, useState } from 'react';
import { useParams, useNavigate, useLocation, Link } from 'react-router-dom';
import { parseISO, format } from 'date-fns';
import { getEmail, getRawEmail, markRead, markFlagged, deleteEmail } from '../api.ts';
import { downloadBinary } from '../api/generated/jmap.ts';
import { getJmapSession, resolveAccountId } from '../api/jmap-client.ts';
import { getToken } from '../api/auth-fetch.ts';
import { requestEmailRefresh } from '../api/email-checks.ts';
import { updateCachedEmail } from '../email-list-cache.ts';
import { isMailboxRole, mailboxLabel, mailboxPath } from '../mailboxes.ts';
import type { Email, MailboxRole, EmailAttachment } from '../types.ts';
import ConfirmDialog from './ConfirmDialog.tsx';
import { createEmailHtmlDocument, MAILTO_MESSAGE_TYPE } from '../sanitize.ts';
import { parseMailtoUrl, mailtoToComposeQuery } from '../mailto.ts';

// Save the raw message as a .eml file using a temporary object URL. The JMAP
// downloadUrl requires an Authorization header, which a normal link cannot set.
function downloadRawMime(raw: string, id: string): void {
  const basename = id.split('/').pop() || 'email.eml';
  const safeName = basename.replace(/[^A-Za-z0-9._-]/g, '_');
  const filename = safeName.toLowerCase().endsWith('.eml') ? safeName : `${safeName}.eml`;
  const blob = new Blob([raw], { type: 'message/rfc822' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function formatSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

export default function EmailView() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  // Links from a folder carry its role so Back and refresh target that folder
  // instead of always returning to the Inbox.
  const stateRole = (location.state as { mailboxRole?: unknown } | null)?.mailboxRole;
  const mailboxRole: MailboxRole = isMailboxRole(stateRole) ? stateRole : 'inbox';
  const backPath = mailboxPath(mailboxRole);
  const [email, setEmail] = useState<Email | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [rawCache, setRawCache] = useState<{ id: string; mime: string } | null>(null);
  const [rawLoading, setRawLoading] = useState(false);
  const [rawError, setRawError] = useState('');

  // Delivered ids are full object keys such as
  // users/alice@example.com/inbox/<timestamp>_<ses-id>.eml. Links encode
  // them; older links (or routers that do not decode params) may still
  // contain %2F, so decode only in that case.
  const emailID = (() => {
    if (!id) return '';
    if (!/%2f/i.test(id)) return id;
    try {
      return decodeURIComponent(id);
    } catch {
      return id;
    }
  })();

  // A route change to another message resets the view during render, so the
  // effect below can stay focused on the asynchronous fetch.
  const [loadedEmailID, setLoadedEmailID] = useState(emailID);
  if (loadedEmailID !== emailID) {
    setLoadedEmailID(emailID);
    setEmail(null);
    setLoading(true);
    setError('');
    setShowRaw(false);
    setRawCache(null);
    setRawError('');
  }

  useEffect(() => {
    if (!emailID) return;
    let active = true;
    const loadEmail = async () => {
      try {
        const data = await getEmail(emailID);
        if (!active) return;
        setEmail(data);
        // Mark as read if unread
        if (data && !data.read) {
          try {
            await markRead(data.id, true);
            if (active) {
              setEmail({ ...data, read: true });
              // Refresh just this email's status in the folder cache so it
              // reads as read when the user comes back, without refetching
              // the whole list.
              updateCachedEmail(mailboxRole, data.id, { read: true });
            }
          } catch {
            // Ignore mark-read errors, email still displayed
          }
        }
      } catch {
        if (active) setError('Failed to load email');
      } finally {
        if (active) setLoading(false);
      }
    };
    void loadEmail();
    return () => {
      active = false;
    };
  }, [emailID, mailboxRole]);

  useEffect(() => {
    if (!showRaw) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowRaw(false);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [showRaw]);

  // Handle mailto link clicks from the sandboxed email iframe
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      // Verify the message type
      if (event.data?.type !== MAILTO_MESSAGE_TYPE) return;

      // Parse the mailto URL and navigate to compose with pre-filled fields
      const mailtoData = parseMailtoUrl(event.data.href || '');
      if (!mailtoData) return;

      navigate(`/compose${mailtoToComposeQuery(mailtoData)}`);
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [navigate]);

  const handleMarkRead = async (read: boolean) => {
    if (!email) return;
    try {
      await markRead(email.id, read);
      setEmail({ ...email, read });
      // Refresh just this email's status in the folder cache so it stays
      // fresh when the user comes back, without refetching the whole list.
      updateCachedEmail(mailboxRole, email.id, { read });
    } catch {
      // Error handling
    }
  };

  const handleMarkFlagged = async (flagged: boolean) => {
    if (!email) return;
    try {
      await markFlagged(email.id, flagged);
      setEmail({ ...email, flagged });
      // Refresh just this email's status in the folder cache so it stays
      // fresh when the user comes back, without refetching the whole list.
      updateCachedEmail(mailboxRole, email.id, { flagged });
    } catch {
      // Error handling
    }
  };

  const handleDelete = async () => {
    if (!email) return;
    setDeleting(true);
    try {
      await deleteEmail(email.id);
      requestEmailRefresh(mailboxRole);
      navigate(backPath);
    } catch {
      setError('Failed to delete email');
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  };

  const loadRawMime = async (): Promise<string> => {
    if (rawCache?.id === email!.id) return rawCache.mime;
    setRawLoading(true);
    setRawError('');
    try {
      const raw = await getRawEmail(email!.id);
      setRawCache({ id: email!.id, mime: raw });
      return raw;
    } catch {
      setRawError('Failed to load raw email MIME');
      return '';
    } finally {
      setRawLoading(false);
    }
  };

  const handleViewRaw = async () => {
    setShowRaw(true);
    await loadRawMime();
  };

  const handleDownloadRaw = async () => {
    const raw = await loadRawMime();
    if (raw) downloadRawMime(raw, email!.id);
  };

  // Downloads a single attachment through the JMAP binary download route,
  // attaching the current access token so the authenticated download route
  // is authorised, then saves it as a file via a temporary object URL.
  const handleDownloadAttachment = async (attachment: EmailAttachment) => {
    setError('');
    try {
      const session = await getJmapSession();
      const accountId = await resolveAccountId(session);
      const token = getToken();
      const res = await downloadBinary(
        accountId,
        attachment.blobId,
        attachment.name,
        { type: attachment.type },
        { headers: token ? { Authorization: `Bearer ${token}` } : {} },
      );
      if (res.status !== 200 || !res.data) {
        setError('Failed to download attachment');
        return;
      }
      const blob = res.data as Blob;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = attachment.name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch {
      setError('Failed to download attachment');
    }
  };

  const formatDate = (dateStr: string) => {
    try {
      return format(parseISO(dateStr), 'PPpp');
    } catch {
      return dateStr;
    }
  };

  if (loading) {
    return (
      <div className="email-view-loading">
        <div className="spinner"></div>
      </div>
    );
  }

  if (error || !email) {
    return (
      <div className="email-view-error">
        <p>{error || 'Email not found'}</p>
        <Link to={backPath} className="btn btn-secondary">
          Back to {mailboxLabel(mailboxRole)}
        </Link>
      </div>
    );
  }

  const attachments = email.attachments ?? [];

  return (
    <article className="email-view">
      <header className="email-header">
        <div className="email-header-main">
          <h1 className="email-subject">{email.subject || '(No subject)'}</h1>
          <div className="email-meta-row">
            <span className="email-from">
              <strong>From:</strong> {email.from}
            </span>
            <span className="email-to">
              <strong>To:</strong> {email.to}
            </span>
            <time className="email-date" dateTime={email.timestamp}>
              {formatDate(email.timestamp)}
            </time>
          </div>
        </div>
        <div className="email-actions">
          <button
            className={`btn ${email.read ? 'btn-secondary' : 'btn-primary'}`}
            onClick={() => handleMarkRead(!email.read)}
          >
            {email.read ? 'Mark Unread' : 'Mark Read'}
          </button>
          <button
            className={`btn ${email.flagged ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => handleMarkFlagged(!email.flagged)}
          >
            {email.flagged ? 'Unflag' : 'Flag'}
          </button>
          <Link to={`/compose/${encodeURIComponent(email.id)}`} className="btn btn-secondary">
            Reply
          </Link>
          <Link to={`/compose/forward/${encodeURIComponent(email.id)}`} className="btn btn-secondary">
            Forward
          </Link>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void handleViewRaw()}
            disabled={rawLoading}
          >
            View MIME
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void handleDownloadRaw()}
            disabled={rawLoading}
          >
            Download
          </button>
          <button className="btn btn-danger" onClick={() => setConfirmDelete(true)}>
            Delete
          </button>
          <Link to={backPath} className="btn btn-secondary">
            Back
          </Link>
        </div>
      </header>
      <div className="email-body">
        {email.html ? (
          <iframe
            className="email-html-frame"
            title="Email content"
            sandbox="allow-scripts allow-popups"
            srcDoc={createEmailHtmlDocument(email.html)}
          />
        ) : (
          <pre>{email.body}</pre>
        )}
      </div>
      {attachments.length > 0 && (
        <div className="email-attachments">
          <h3>Attachments</h3>
          {attachments.map((attachment) => (
            <div key={attachment.blobId} className="email-attachment-row">
              <span className="email-attachment-name">{attachment.name}</span>
              <span className="email-attachment-type">{attachment.type}</span>
              <span className="email-attachment-size">{formatSize(attachment.size)}</span>
              <button
                type="button"
                className="btn btn-secondary"
                aria-label={`Download ${attachment.name}`}
                onClick={() => void handleDownloadAttachment(attachment)}
              >
                Download
              </button>
            </div>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={confirmDelete}
        title="Delete email"
        message="Delete this email? This cannot be undone."
        busy={deleting}
        onConfirm={handleDelete}
        onCancel={() => setConfirmDelete(false)}
      />
      {showRaw && (
        <div
          className="modal-overlay"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) setShowRaw(false);
          }}
        >
          <div className="modal-card modal-wide" role="dialog" aria-modal="true" aria-label="Raw email MIME">
            <div className="modal-header">
              <h3>Raw email MIME</h3>
            </div>
            <div className="modal-body">
              {rawLoading ? (
                <div className="spinner small"></div>
              ) : rawError ? (
                <p className="confirm-message">{rawError}</p>
              ) : (
                <pre className="raw-mime-content">{rawCache?.id === email.id ? rawCache.mime : ''}</pre>
              )}
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void handleDownloadRaw()}
                disabled={rawLoading}
              >
                Download
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setShowRaw(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </article>
  );
}