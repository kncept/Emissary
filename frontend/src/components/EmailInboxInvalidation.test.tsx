import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearEmailRefreshRequest } from '../api/email-checks.ts';
import { resetJMAPClientCache } from '../api/jmap-client.ts';
import { resetEmailListCache } from '../email-list-cache.ts';
import EmailList from './EmailList.tsx';
import EmailView from './EmailView.tsx';
import Layout from './Layout.tsx';

const jmapEmail = {
  id: 'e1',
  from: [{ email: 'sender@example.com' }],
  to: [{ email: 'user@example.com' }],
  subject: 'Welcome to Emissary',
  preview: 'Hello from the test suite.',
  receivedAt: '2026-11-11T00:00:00Z',
  keywords: {},
  mailboxIds: { inbox: true },
};

const jmapEmailFull = {
  ...jmapEmail,
  textBody: [{ partId: 'text1', type: 'text/plain' }],
  htmlBody: [{ partId: 'html1', type: 'text/html' }],
  bodyValues: {
    text1: { value: 'Hello from the test suite.', isEncodingProblem: false, isTruncated: false },
    html1: { value: '<p>Hello from the test suite.</p>', isEncodingProblem: false, isTruncated: false },
  },
  messageId: '<msg-1@example.com>',
};

function createMockResponse(data: unknown) {
  return {
    status: 200,
    ok: true,
    json: async () => data,
    text: async () => JSON.stringify(data),
    headers: new Headers({ 'content-type': 'application/json' }),
  };
}

describe('inbox invalidation after EmailView mutations (F-H1)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let fetchMock: ReturnType<typeof vi.fn>;

  const apiCallCount = () =>
    fetchMock.mock.calls.filter(([url]) => String(url) === '/api/').length;

  const flush = async (ms = 0) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };

  const mountApp = async () => {
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={['/']}>
          <Layout onLogout={() => {}}>
            <Routes>
              <Route path="/" element={<EmailList />} />
              <Route path="/email/:id" element={<EmailView />} />
            </Routes>
          </Layout>
        </MemoryRouter>,
      );
    });
    await flush();
  };

  const clickEmailLink = async (emailId: string) => {
    // Find and click the email link in the inbox
    const emailLink = container.querySelector(`a[href="/email/${encodeURIComponent(emailId)}"]`);
    expect(emailLink).toBeTruthy();
    await act(async () => {
      emailLink!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await flush(100); // Wait for email to load
  };

  const clickBackLink = async () => {
    // Find and click the Back link in EmailView
    const backLink = Array.from(container.querySelectorAll('a')).find(
      (a) => a.textContent?.includes('Back')
    );
    expect(backLink).toBeTruthy();
    await act(async () => {
      backLink!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await flush();
  };

  const clickButtonByText = async (text: string) => {
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.includes(text)
    );
    expect(btn).toBeTruthy();
    await act(async () => {
      btn!.click();
    });
    await flush();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-20T12:00:00Z'));
    window.localStorage.clear();
    resetJMAPClientCache();
    resetEmailListCache();
    clearEmailRefreshRequest();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/auth/login') {
        return { status: 401, ok: false, json: async () => ({ error: 'Invalid credentials' }) };
      }
      if (url === '/api/auth/logout') {
        return createMockResponse({});
      }
      if (url === '/.well-known/jmap') {
        return createMockResponse({
          username: 'user@example.com',
          apiUrl: '/api/',
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct_user' },
        });
      }
      if (url === '/api/') {
        const request = JSON.parse(String(init?.body ?? '{}')) as { methodCalls?: Array<[string, Record<string, unknown>, string]> };
        if (request.methodCalls?.some((call) => call[0] === 'Mailbox/query')) {
          return createMockResponse({
            methodResponses: [
              ['Mailbox/query', { accountId: 'acct_user', state: 'm1', ids: ['inbox-id'] }, 'mailboxQuery'],
              ['Mailbox/get', { accountId: 'acct_user', state: 'm1', list: [{ id: 'inbox-id', role: 'inbox', name: 'Inbox' }], notFound: [] }, 'mailboxGet'],
            ],
            sessionState: '1',
          });
        }
        if (request.methodCalls?.some((call) => call[0] === 'Email/get' && call[1]?.ids)) {
          // Single email fetch for EmailView
          return createMockResponse({
            methodResponses: [
              ['Email/get', { accountId: 'acct_user', state: '1', list: [jmapEmailFull], notFound: [] }, 'get1'],
            ],
            sessionState: '1',
          });
        }
        if (request.methodCalls?.some((call) => call[0] === 'Email/set')) {
          // Mark read/flag/delete: apply the change and report success.
          const calls = request.methodCalls as Array<[string, Record<string, unknown>, string]>;
          const setCall = calls.find((call) => call[0] === 'Email/set');
          const args = setCall?.[1] as Record<string, unknown> | undefined;
          const update = args?.update as Record<string, unknown> | undefined;
          const destroy = args?.destroy as string[] | undefined;
          const updated: Record<string, unknown> = {};
          if (update) {
            for (const id of Object.keys(update)) updated[id] = {};
          }
          if (destroy) {
            for (const id of destroy) updated[id] = {};
          }
          return createMockResponse({
            methodResponses: [
              ['Email/set', { accountId: 'acct_user', state: '1', updated, notUpdated: {} }, 'set1'],
            ],
            sessionState: '1',
          });
        }
        // Email list query
        return createMockResponse({
          methodResponses: [
            ['Email/query', { accountId: 'acct_user', queryState: '1', ids: ['e1'], total: 1 }, 'query1'],
            ['Email/get', { accountId: 'acct_user', state: '1', list: [jmapEmail], notFound: [] }, 'get1'],
          ],
          sessionState: '1',
        });
      }
      if (url === '/api/auth/refresh') {
        return createMockResponse({
          accessToken: 'new-token',
          refreshToken: 'new-refresh',
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600000,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows the email as read when coming back from EmailView', async () => {
    await mountApp();

    // Click on email to navigate to EmailView; opening auto-marks it read
    // and writes that status to just this email's cache entry.
    await clickEmailLink('e1');
    const markButton = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Mark')
    );
    expect(markButton?.textContent).toBe('Mark Unread');

    const callsAfterOpen = apiCallCount();

    // Click Back: the list restores from cache, so that one row reads as
    // read with no extra whole-list fetch.
    await clickBackLink();

    const row = container.querySelector('.email-row')!;
    expect(row.classList.contains('read')).toBe(true);
    expect(row.classList.contains('unread')).toBe(false);
    // Efficient: coming back did not refetch the whole list.
    expect(apiCallCount()).toBe(callsAfterOpen);
  });

  it('shows the email as unread when toggled unread before coming back', async () => {
    await mountApp();

    // Click on email to navigate to EmailView
    await clickEmailLink('e1');

    // Toggle the open email back to unread; only this email's cache entry
    // is updated.
    await clickButtonByText('Mark Unread');
    const callsAfterToggle = apiCallCount();

    // Click Back to return to inbox
    await clickBackLink();

    const row = container.querySelector('.email-row')!;
    expect(row.classList.contains('unread')).toBe(true);
    expect(row.classList.contains('read')).toBe(false);
    expect(apiCallCount()).toBe(callsAfterToggle);
  });

  it('shows the email as flagged when coming back from EmailView', async () => {
    await mountApp();

    // Click on email to navigate to EmailView
    await clickEmailLink('e1');

    // Flag the email; only this email's cache entry is updated.
    await clickButtonByText('Flag');
    const callsAfterFlag = apiCallCount();

    // Click Back to return to inbox
    await clickBackLink();

    const row = container.querySelector('.email-row')!;
    expect(row.classList.contains('flagged')).toBe(true);
    expect(apiCallCount()).toBe(callsAfterFlag);
  });

  it('invalidates inbox cache after deleting email in EmailView', async () => {
    await mountApp();
    const initialApiCalls = apiCallCount();

    // Click on email to navigate to EmailView
    await clickEmailLink('e1');

    // Delete the email
    await clickButtonByText('Delete');

    // Confirm deletion in dialog
    await clickButtonByText('Delete');

    // Should have made an additional API call to refresh the inbox
    // (navigate('/') triggers a refresh via requestEmailRefresh)
    expect(apiCallCount()).toBeGreaterThan(initialApiCalls);
  });
});