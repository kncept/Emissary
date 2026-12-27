import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { formatDistanceToNow, parseISO } from 'date-fns';
import {
  getEmails,
  deleteEmail,
  deleteEmails,
  moveEmailsToTrash,
  markRead,
  markFlagged,
} from '../api.ts';
import {
  EMAIL_CHECK_INTERVAL_MS,
  consumeEmailRefreshRequest,
  hasEmailRefreshRequest,
  onEmailCheck,
  onEmailRefreshRequest,
} from '../api/email-checks.ts';
import {
  getCachedEmails,
  setCachedEmails,
  invalidateEmailListCache,
} from '../email-list-cache.ts';
import { mailboxDefinition } from '../mailboxes.ts';
import type { Email, MailboxRole } from '../types.ts';
import ConfirmDialog from './ConfirmDialog.tsx';

type Density = 'dense' | 'comfortable' | 'spacious';

const DENSITY_KEY = 'emissary.emailList.density';

function getInitialDensity(): Density {
  try {
    const stored = localStorage.getItem(DENSITY_KEY);
    if (stored === 'dense' || stored === 'comfortable' || stored === 'spacious') {
      return stored;
    }
  } catch {
    // ignore
  }
  return 'comfortable';
}

export default function EmailList({ role = 'inbox' }: { role?: MailboxRole }) {
  const mailbox = mailboxDefinition(role);
  const [emails, setEmails] = useState<Email[]>(getCachedEmails(role) ?? []);
  const [loading, setLoading] = useState(
    getCachedEmails(role) === null || hasEmailRefreshRequest(role),
  );
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [density, setDensity] = useState<Density>(getInitialDensity);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkConfirmOpen, setBulkConfirmOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const checkTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  // React Router may reuse this component when moving between folder routes.
  // Reset to the new folder's cached list during render, before its effect runs.
  const [loadedRole, setLoadedRole] = useState(role);
  if (loadedRole !== role) {
    setLoadedRole(role);
    setEmails(getCachedEmails(role) ?? []);
    setLoading(getCachedEmails(role) === null || hasEmailRefreshRequest(role));
    setError('');
    setSelectedIds(new Set());
    setBulkConfirmOpen(false);
    setBulkBusy(false);
  }

  const handleDensityChange = (newDensity: Density) => {
    setDensity(newDensity);
    try {
      localStorage.setItem(DENSITY_KEY, newDensity);
    } catch {
      // ignore
    }
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const allSelected = emails.length > 0 && emails.every((email) => selectedIds.has(email.id));
  const someSelected = selectedIds.size > 0 && !allSelected;

  // React does not support the indeterminate attribute declaratively.
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected;
  }, [someSelected]);

  const toggleSelectAll = () => {
    setSelectedIds(allSelected ? new Set() : new Set(emails.map((email) => email.id)));
    setBulkConfirmOpen(false);
  };

  const loadEmails = useCallback(async (background = false) => {
    try {
      // The JMAP client selects the account (including admin masquerade)
      // through accountId; there is no separate user filter.
      const data = await getEmails(role);
      setEmails(data);
      setCachedEmails(data, role);
      if (import.meta.env.DEV) {
        console.log('[EmailList] loaded', role, '->', data.length, 'emails');
      }
      // Keep only selections that are still visible after a refresh.
      setSelectedIds((current) => {
        const visibleIds = new Set(data.map((email) => email.id));
        const next = new Set([...current].filter((id) => visibleIds.has(id)));
        return next.size === current.size ? current : next;
      });
      setError('');
    } catch {
      // A failed background check keeps the current folder visible; it will be
      // retried on the next timer. Initial/full refreshes show the error.
      if (!background) {
        setError('Failed to load emails');
        console.error('[EmailList] loadEmails failed for role', role);
      }
    } finally {
      if (!background) setLoading(false);
    }
  }, [role]);

  useEffect(() => {
    // getEmails reports every check, so this also restarts the timer when a
    // refresh comes from outside the mailbox (e.g. after sending a message).
    const scheduleNextCheck = () => {
      if (checkTimer.current !== null) clearTimeout(checkTimer.current);
      checkTimer.current = setTimeout(() => {
        checkTimer.current = null;
        void loadEmails(true);
      }, EMAIL_CHECK_INTERVAL_MS);
    };

    const unsubscribe = onEmailCheck(scheduleNextCheck);
    const unsubscribeRefreshRequest = onEmailRefreshRequest(() => {
      setLoading(true);
      void loadEmails();
    }, role);

    // Fetch on first mount, or when an explicit refresh was requested for this
    // folder while it was unmounted. Otherwise (e.g. Back from an email)
    // restore the cached list without a fetch; the polling timer keeps it fresh.
    const refreshRequested = consumeEmailRefreshRequest(role);
    if (getCachedEmails(role) === null || refreshRequested) {
      // A local async wrapper keeps the effect free of synchronous state
      // updates; loadEmails only updates state after its await.
      const initialize = async () => {
        await loadEmails();
      };
      void initialize();
    }

    return () => {
      unsubscribe();
      unsubscribeRefreshRequest();
      if (checkTimer.current !== null) {
        clearTimeout(checkTimer.current);
        checkTimer.current = null;
      }
    };
  }, [loadEmails, role]);

  const commitEmails = (next: Email[]) => {
    setCachedEmails(next, role);
    setEmails(next);
  };

  const handleDelete = async () => {
    if (!deleteId) return;
    setDeleting(true);
    try {
      await deleteEmail(deleteId);
      const next = (getCachedEmails(role) ?? emails).filter((email) => email.id !== deleteId);
      commitEmails(next);
      setSelectedIds((current) => {
        if (!current.has(deleteId)) return current;
        const updated = new Set(current);
        updated.delete(deleteId);
        return updated;
      });
      setDeleteId(null);
    } catch {
      setActionError('Failed to delete email');
      setDeleteId(null);
    } finally {
      setDeleting(false);
    }
  };

  const updateEmail = (id: string, changes: Partial<Email>) => {
    const next = (getCachedEmails(role) ?? emails).map((email) =>
      email.id === id ? { ...email, ...changes } : email,
    );
    commitEmails(next);
  };

  const handleToggleRead = async (email: Email) => {
    const read = !email.read;
    updateEmail(email.id, { read });
    setActionError('');
    try {
      await markRead(email.id, read);
    } catch {
      updateEmail(email.id, { read: email.read });
      setActionError('Failed to update read status');
    }
  };

  const handleToggleFlagged = async (email: Email) => {
    const flagged = !email.flagged;
    updateEmail(email.id, { flagged });
    setActionError('');
    try {
      await markFlagged(email.id, flagged);
    } catch {
      updateEmail(email.id, { flagged: email.flagged });
      setActionError('Failed to update flag');
    }
  };

  const handleBulkAction = async () => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    setBulkBusy(true);
    setActionError('');
    try {
      if (role === 'trash') {
        await deleteEmails(ids);
      } else {
        await moveEmailsToTrash(ids);
        // Trash may have been visited earlier; its cached list is now stale.
        invalidateEmailListCache('trash');
      }
      const next = (getCachedEmails(role) ?? emails).filter(
        (email) => !selectedIds.has(email.id),
      );
      commitEmails(next);
      setSelectedIds(new Set());
      setBulkConfirmOpen(false);
    } catch {
      setActionError(role === 'trash' ? 'Failed to delete emails' : 'Failed to move emails to trash');
      setBulkConfirmOpen(false);
    } finally {
      setBulkBusy(false);
    }
  };

  const formatDate = (dateStr: string) => {
    try {
      const date = parseISO(dateStr);
      return formatDistanceToNow(date, { addSuffix: true });
    } catch {
      return dateStr;
    }
  };

  const getInitials = (name: string) => {
    return name
      .split(' ')
      .map((n) => n[0])
      .join('')
      .toUpperCase()
      .slice(0, 2);
  };

  // Sent and draft messages are identified by their recipient, not by the
  // sender (which is the current user or not yet set on a draft).
  const displayName = (email: Email) =>
    (role === 'sent' || role === 'drafts' ? email.to || email.from : email.from) || '(no recipient)';

  const selectedCount = selectedIds.size;
  const bulkLabel = role === 'trash' ? 'Delete permanently' : 'Move to trash';
  console.log('[EmailList] render', role, 'emails=', emails.length, 'loading=', loading, 'error=', !!error);

  // Only show a full-page spinner when there is nothing to display. During a
  // refresh of an already-loaded inbox, keep the current emails visible and
  // show a small spinner in the header instead; the list is replaced only once
  // the new response arrives.
  if (loading && emails.length === 0) {
    return (
      <div className="email-list-loading">
        <div className="spinner"></div>
      </div>
    );
  }

  if (error && emails.length === 0) {
    return <div className="error-message">{error}</div>;
  }

  return (
    <div className="email-list">
      <div className="email-list-header">
        <h2>{mailbox.label} ({emails.length})</h2>
        <div className="header-actions">
          {loading && emails.length > 0 && <div className="spinner small" aria-label="Refreshing" />}
          <div className="density-selector" role="group" aria-label="Display density">
            <button
              className={`density-btn ${density === 'dense' ? 'active' : ''}`}
              onClick={() => handleDensityChange('dense')}
              title="Dense (compact)"
              aria-pressed={density === 'dense'}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2 4h12v2H2V4zm0 4h12v2H2V8zm0 4h12v2H2v-2z"/></svg>
            </button>
            <button
              className={`density-btn ${density === 'comfortable' ? 'active' : ''}`}
              onClick={() => handleDensityChange('comfortable')}
              title="Comfortable (default)"
              aria-pressed={density === 'comfortable'}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2 3h12v3H2V3zm0 5h12v3H2V8zm0 5h12v3H2v-3z"/></svg>
            </button>
            <button
              className={`density-btn ${density === 'spacious' ? 'active' : ''}`}
              onClick={() => handleDensityChange('spacious')}
              title="Spacious (roomy)"
              aria-pressed={density === 'spacious'}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2 2h12v4H2V2zm0 7h12v4H2V9zm0 7h12v4H2v-4z"/></svg>
            </button>
          </div>
          <Link to="/compose" className="btn btn-primary">
            Compose
          </Link>
        </div>
      </div>
      {error && emails.length > 0 && (
        <div className="error-message" role="alert">{error}</div>
      )}
      {actionError && (
        <div className="error-message" role="alert">{actionError}</div>
      )}
      <div className={`selection-bar${selectedCount === 0 ? ' idle' : ''}`}>
        <div className="selection-summary">
          <label className="select-all-control">
            <input
              ref={selectAllRef}
              type="checkbox"
              className="select-all-checkbox"
              checked={allSelected}
              disabled={emails.length === 0}
              onChange={toggleSelectAll}
              aria-label={allSelected ? 'Uncheck all emails' : 'Check all emails'}
            />
            <span>{allSelected ? 'Uncheck all' : 'Check all'}</span>
          </label>
          <span className="selection-count" role="status">{selectedCount} selected</span>
        </div>
        <div className="selection-actions">
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={selectedCount === 0}
            onClick={() => setBulkConfirmOpen(true)}
          >
            <span aria-hidden="true">🗑️</span>
            {bulkLabel}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={selectedCount === 0}
            onClick={() => {
              setSelectedIds(new Set());
              setBulkConfirmOpen(false);
            }}
          >
            Clear selection
          </button>
        </div>
      </div>
      {emails.length === 0 ? (
        <div className="empty-state">
          <p>{mailbox.emptyMessage}</p>
          {mailbox.emptyAction && (
            <Link to="/compose" className="btn btn-secondary">
              {mailbox.emptyAction}
            </Link>
          )}
        </div>
      ) : density === 'spacious' ? (
        <ul className="email-list-items" role="list">
          {emails.map((email) => (
            <li
              key={email.id}
              className={`email-item ${email.read ? 'read' : 'unread'} ${email.flagged ? 'flagged' : ''}`}
            >
              <div className="email-select-col">
                <input
                  type="checkbox"
                  className="row-checkbox"
                  checked={selectedIds.has(email.id)}
                  onChange={() => toggleSelected(email.id)}
                  aria-label={`Select ${displayName(email)}`}
                />
              </div>
              <Link
                to={`/email/${encodeURIComponent(email.id)}`}
                state={{ mailboxRole: role }}
                className="email-link"
              >
                <div className="email-sender">
                  <span className="sender-avatar">{getInitials(displayName(email))}</span>
                  <div className="sender-info">
                    <span className="sender-name">{displayName(email)}</span>
                    <span className="email-subject">{email.subject || '(No subject)'}</span>
                  </div>
                </div>
                <div className="email-meta">
                  <time className="email-time" dateTime={email.timestamp}>
                    {formatDate(email.timestamp)}
                  </time>
                  {email.flagged && <span className="flag-icon" title="Flagged">🚩</span>}
                </div>
                <div className="email-preview">{email.body.slice(0, 100)}...</div>
              </Link>
              <div className="email-actions">
                <button
                  className="icon-btn"
                  onClick={() => void handleToggleRead(email)}
                  aria-label={email.read ? 'Mark as unread' : 'Mark as read'}
                >
                  {email.read ? '📭' : '📬'}
                </button>
                <button
                  className="icon-btn"
                  onClick={() => void handleToggleFlagged(email)}
                  aria-label={email.flagged ? 'Remove flag' : 'Flag'}
                >
                  {email.flagged ? '🚩' : '🏳️'}
                </button>
                <button
                  className="icon-btn"
                  onClick={() => setDeleteId(email.id)}
                  aria-label="Delete email"
                >
                  🗑️
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div className={`email-table density-${density}`} role="list">
          {emails.map((email) => (
            <div
              key={email.id}
              className={`email-row ${email.read ? 'read' : 'unread'} ${email.flagged ? 'flagged' : ''}`}
              role="listitem"
            >
              <div className="email-col checkbox-col">
                <input
                  type="checkbox"
                  className="row-checkbox"
                  checked={selectedIds.has(email.id)}
                  onChange={() => toggleSelected(email.id)}
                  aria-label={`Select ${displayName(email)}`}
                />
              </div>
              <div className="email-col star-col">
                <button
                  className="icon-btn star-btn"
                  onClick={() => void handleToggleFlagged(email)}
                  aria-label={email.flagged ? 'Remove star' : 'Add star'}
                  aria-pressed={email.flagged}
                >
                  {email.flagged ? '★' : '☆'}
                </button>
              </div>
              {(density === 'dense' || density === 'comfortable') && (
                <div className="email-col left-actions-col">
                  <button
                    className="icon-btn"
                    onClick={() => void handleToggleRead(email)}
                    aria-label={email.read ? 'Mark as unread' : 'Mark as read'}
                  >
                    {email.read ? '📭' : '📬'}
                  </button>
                  <button
                    className="icon-btn"
                    onClick={() => setDeleteId(email.id)}
                    aria-label="Delete email"
                  >
                    🗑️
                  </button>
                </div>
              )}
              {/* Only the avatar and the content to its right open the message. */}
              <Link
                to={`/email/${encodeURIComponent(email.id)}`}
                state={{ mailboxRole: role }}
                className="email-row-link"
              >
                <div className="email-col sender-col">
                  <span className="sender-avatar">{getInitials(displayName(email))}</span>
                  <span className="sender-name">{displayName(email)}</span>
                  {density === 'dense' && (
                    <span className="dense-subject">{email.subject || '(No subject)'}</span>
                  )}
                  {density !== 'dense' && (
                    <>
                      <span className="comfortable-subject">{email.subject || '(No subject)'}</span>
                      <span className="comfortable-preview">{email.body.slice(0, 100)}...</span>
                    </>
                  )}
                </div>
                <div className="email-col time-col">
                  <time className="email-time" dateTime={email.timestamp}>
                    {formatDate(email.timestamp)}
                  </time>
                </div>
              </Link>
            </div>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={deleteId !== null}
        title="Delete email"
        message="Delete this email? This cannot be undone."
        busy={deleting}
        onConfirm={handleDelete}
        onCancel={() => setDeleteId(null)}
      />
      <ConfirmDialog
        open={bulkConfirmOpen}
        title={bulkLabel}
        message={
          role === 'trash'
            ? `Permanently delete ${selectedCount} ${selectedCount === 1 ? 'email' : 'emails'}? This cannot be undone.`
            : `Move ${selectedCount} ${selectedCount === 1 ? 'email' : 'emails'} to Trash?`
        }
        confirmLabel={role === 'trash' ? 'Delete' : 'Move'}
        busyLabel={role === 'trash' ? 'Deleting…' : 'Moving…'}
        busy={bulkBusy}
        onConfirm={handleBulkAction}
        onCancel={() => setBulkConfirmOpen(false)}
      />
    </div>
  );
}