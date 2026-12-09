import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DeleteAccountModal } from '../src/components/profile/DeleteAccountModal';
import { profileQuery } from '../src/lib/auth';
import { m } from '../src/paraglide/messages.js';

type Call = { url: string; init: RequestInit };
let calls: Call[] = [];
let respond: () => Response;

beforeEach(() => {
  calls = [];
  respond = () => Response.json({ ok: true });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderModal() {
  const queryClient = new QueryClient();
  queryClient.setQueryData(profileQuery().queryKey, {
    id: 'u1',
    phone: '+48600700800',
    name: 'Jan',
    sportCardType: null,
    sportCardNumber: null
  });
  const onDeleted = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <DeleteAccountModal phone="+48600700800" onDeleted={onDeleted} />
    </QueryClientProvider>
  );
  return { queryClient, onDeleted };
}

async function open() {
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: m.profile_delete_account() }))
  );
  return screen.getByRole('dialog');
}

const passwordField = () => screen.getByLabelText(m.auth_password(), { exact: false });
const confirm = (dialog: HTMLElement) =>
  [...dialog.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].at(-1)!;

test('nothing is asked of the API until the password is given and the delete confirmed', async () => {
  const { onDeleted } = renderModal();
  const dialog = await open();
  expect(dialog.textContent).toContain(m.profile_delete_text());
  // The field is a current password, with the account's number beside it
  expect(passwordField().getAttribute('autocomplete')).toBe('current-password');
  expect(dialog.querySelector<HTMLInputElement>('input[autocomplete="username"]')?.value).toBe(
    '+48600700800'
  );

  // "Keep account" closes and deletes nothing
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: m.profile_delete_keep() }))
  );
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(calls).toEqual([]);
  expect(onDeleted).not.toHaveBeenCalled();
});

test('a wrong password is said on the field and the account stays', async () => {
  const { queryClient, onDeleted } = renderModal();
  const dialog = await open();
  respond = () => Response.json({ error: 'wrong_password' }, { status: 403 });

  await act(async () => fireEvent.change(passwordField(), { target: { value: 'not-it' } }));
  await act(async () => fireEvent.click(confirm(dialog)));

  await waitFor(() => expect(dialog.textContent).toContain(m.auth_err_wrong_password()));
  expect(passwordField().getAttribute('aria-invalid')).toBe('true');
  expect(onDeleted).not.toHaveBeenCalled();
  expect(queryClient.getQueryData(profileQuery().queryKey)).toBeDefined();
  expect(screen.queryByRole('dialog')).not.toBeNull();

  // Typing again takes the refusal away
  await act(async () => fireEvent.change(passwordField(), { target: { value: 'not-it-2' } }));
  expect(dialog.textContent).not.toContain(m.auth_err_wrong_password());
});

test('too many tries are said as such, not as a wrong password', async () => {
  renderModal();
  const dialog = await open();
  respond = () => Response.json({ error: 'rate_limited' }, { status: 429 });
  await act(async () => fireEvent.change(passwordField(), { target: { value: 'whatever' } }));
  await act(async () => fireEvent.click(confirm(dialog)));
  await waitFor(() => expect(dialog.textContent).toContain(m.err_rate_limited()));
});

test('the right password deletes the account and forgets what was cached for it', async () => {
  const { queryClient, onDeleted } = renderModal();
  const dialog = await open();

  await act(async () => fireEvent.change(passwordField(), { target: { value: 'secret-pass-1' } }));
  await act(async () => fireEvent.click(confirm(dialog)));

  await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toMatch(/\/api\/auth\/me$/);
  expect(calls[0]!.init.method).toBe('DELETE');
  expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ password: 'secret-pass-1' });
  expect(queryClient.getQueryData(profileQuery().queryKey)).toBeUndefined();
  expect(screen.queryByRole('dialog')).toBeNull();
});
