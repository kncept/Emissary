import type { Email, MailboxRole } from './types.ts';

// Module-level cache shared by mailbox mounts. Kept out of the component so
// the component module only exports React components (needed for Fast Refresh).
// Each folder keeps its own list so switching between Inbox, Drafts and Sent
// never replaces another folder's cached messages.
const cachedEmails = new Map<MailboxRole, Email[]>();

export function getCachedEmails(role: MailboxRole = 'inbox'): Email[] | null {
  return cachedEmails.get(role) ?? null;
}

export function setCachedEmails(emails: Email[], role: MailboxRole = 'inbox'): void {
  cachedEmails.set(role, emails);
}

// Drop one folder's cached list so the next mount fetches fresh data (used
// after moving messages into that folder from elsewhere).
export function invalidateEmailListCache(role: MailboxRole): void {
  cachedEmails.delete(role);
}

// Update a single message inside a folder's cached list (for example its
// read or flagged status after it was opened in EmailView). No-op when the
// folder has no cached list or the id is not in it, so callers don't need to
// check first. Keeps the returned-from-cache list fresh without refetching.
export function updateCachedEmail(
  role: MailboxRole = 'inbox',
  id: string,
  changes: Partial<Email>,
): void {
  const current = cachedEmails.get(role);
  if (!current) return;
  let updated = false;
  const next = current.map((email) => {
    if (email.id === id) {
      updated = true;
      return { ...email, ...changes };
    }
    return email;
  });
  if (updated) cachedEmails.set(role, next);
}

// Reset every folder (or just one) between independent mounts in tests.
export function resetEmailListCache(role?: MailboxRole): void {
  if (role) cachedEmails.delete(role);
  else cachedEmails.clear();
}
