import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route, Link } from 'react-router-dom';
import InviteSignup from './InviteSignup';
import PasswordResetComplete from './PasswordResetComplete';
import PasswordResetRequest from './PasswordResetRequest';
import License from './License';
import translations from '../../i18n/locales/en.json';

vi.mock('../../config', () => ({ API_URL: '' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: string | Record<string, string>) => {
      const message = key.split('.').reduce<unknown>((value, part) =>
        (value as Record<string, unknown>)?.[part], translations);
      if (typeof message !== 'string') return values ?? key;
      return typeof values === 'object' ? message.replace('{{email}}', values.email) : message;
    },
  }),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const first = 'a'.repeat(64);
const second = 'b'.repeat(64);

function renderPage(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Link to={`/reset-password/${second}`}>Another link</Link>
      <Routes>
        <Route path="/reset-password" element={<PasswordResetRequest />} />
        <Route path="/reset-password/:token" element={<PasswordResetComplete />} />
        <Route path="/invite/:token" element={<InviteSignup />} />
        <Route path="/admin" element={<h1>Admin</h1>} />
      </Routes>
    </MemoryRouter>
  );
}

it('renders reset confirmation with plain text and never parses the email as HTML', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ success: true })));
  const { container } = renderPage('/reset-password');
  fireEvent.change(screen.getByLabelText('Email Address'), { target: { value: '<b>user</b>@example.com' } });
  fireEvent.submit(container.querySelector('form')!);
  expect((await screen.findByRole('status')).textContent).toContain('<b>user</b>@example.com');
  expect(container.querySelector('b')).toBeNull();
});

it('rejects malformed account links without contacting the API', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  renderPage('/invite/not-a-token');
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(fetcher).not.toHaveBeenCalled();
});

it('clears the previous password and identity on link changes', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ valid: true, email: 'first@example.com' }))
    .mockResolvedValueOnce(Response.json({ valid: true, email: 'next@example.com' }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal('fetch', fetcher);
  renderPage(`/reset-password/${first}`);
  await screen.findByText('first@example.com');
  fireEvent.change(screen.getByLabelText('New Password'), { target: { value: 'private-first' } });
  fireEvent.click(screen.getByText('Another link'));
  await screen.findByText('next@example.com');
  expect(screen.queryByText('first@example.com')).toBeNull();
  expect((screen.getByLabelText('New Password') as HTMLInputElement).value).toBe('');
  for (const label of ['New Password', 'Confirm New Password']) {
    fireEvent.change(screen.getByLabelText(label), { target: { value: 'private-next' } });
  }
  fireEvent.click(screen.getByRole('button', { name: 'Reset Password' }));
  expect(await screen.findByText('Password Reset Successfully')).toBeTruthy();
  expect(fetcher.mock.calls[2][0]).toBe(`/api/auth-extended/password-reset/${second}/complete`);
  expect(fetcher.mock.calls[2][1]).toMatchObject({
    referrerPolicy: 'no-referrer', method: 'POST', body: JSON.stringify({ password: 'private-next' }),
  });
});

it('displays the validated invitation and sends only the chosen name and password', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ authenticated: false }))
    .mockResolvedValueOnce(Response.json({ valid: true, email: 'guest@example.com' }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal('fetch', fetcher);
  renderPage(`/invite/${first}`);
  await screen.findByText('guest@example.com');
  fireEvent.change(screen.getByLabelText('Full Name'), { target: { value: ' Guest ' } });
  for (const label of ['Password', 'Confirm Password']) {
    fireEvent.change(screen.getByLabelText(label), { target: { value: 'private-guest' } });
  }
  fireEvent.click(screen.getByRole('button', { name: 'Complete Your Registration' }));
  expect(await screen.findByText('Admin')).toBeTruthy();
  expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual({ name: 'Guest', password: 'private-guest' });
});

it('does not display a permissive license when branding is unavailable or unrecognized', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ siteName: 'Test', photoLicense: 'unknown' }))
    .mockResolvedValueOnce(Response.json({ siteName: 'Test', photoLicense: 'all-rights-reserved' })));
  render(<License />);
  for (let attempt = 0; attempt < 2; attempt++) {
    const button = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByText(/Creative Commons/)).toBeNull();
    fireEvent.click(button);
  }
  expect(await screen.findByRole('heading', { name: 'All Rights Reserved' })).toBeTruthy();
});
