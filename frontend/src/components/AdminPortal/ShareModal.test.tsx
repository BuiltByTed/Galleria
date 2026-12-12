import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ShareModal from './ShareModal';
import VideoShareModal from './VideoShareModal';

vi.mock('../../config', () => ({ API_URL: '', SITE_URL: 'https://gallery.example' }));
vi.mock('../../utils/analytics', () => ({ trackShareLinkCreated: vi.fn(), trackShareLinkDeleted: vi.fn() }));
vi.mock('../../utils/logger', () => ({ error: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const album = 'Private Album';
const filename = 'Only #1 & 2.mp4';
const albumLink = {
  id: 1, album, secretKey: 'albumKey', expiresAt: null, createdAt: '2026-01-01T00:00:00Z', videoFilename: null,
};
const videoLink = { ...albumLink, id: 2, secretKey: 'videoKey', videoFilename: filename };
const videoProps = { album, filename, videoTitle: 'Only this video', onClose: vi.fn() };

it('requires a video-aware server before offering to create or copy a video link', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ shareLinks: [albumLink] }));
  vi.stubGlobal('fetch', fetch);
  render(<VideoShareModal {...videoProps} />);
  await screen.findByRole('alert');
  expect(screen.queryByText('shareModal.copyLink')).toBeNull();
  expect(screen.queryByText('shareModal.createLink')).toBeNull();
  expect(fetch).toHaveBeenCalledOnce();
});

it('scopes the list and POST to the requested video, and provides manual copy on HTTP', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ videoFilename: filename, shareLinks: [albumLink] }))
    .mockResolvedValueOnce(Response.json({ shareLink: videoLink }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  vi.stubGlobal('fetch', fetch);
  render(<VideoShareModal {...videoProps} />);
  fireEvent.click(await screen.findByText('shareModal.createLink'));
  const button = await screen.findByRole('button', { name: 'shareModal.copyLink' });
  expect(fetch.mock.calls[0][0]).toBe(`/api/share-links/album/Private%20Album?videoFilename=${encodeURIComponent(filename)}`);
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ album, videoFilename: filename, expirationMinutes: 1440 });
  fireEvent.click(button);
  const manual = await screen.findByRole('textbox') as HTMLInputElement;
  expect(new URL(manual.value).pathname).toBe('/shared/videoKey');
  expect(new URL(manual.value).searchParams.get('video')).toBe(filename);
  fireEvent.click(screen.getByText('shareModal.revoke'));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  expect(fetch.mock.calls[2][0]).toBe('/api/share-links/2');
});

it('refuses a server response that created an album link for a single video', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ videoFilename: filename, shareLinks: [] }))
    .mockResolvedValueOnce(Response.json({ shareLink: albumLink }));
  vi.stubGlobal('fetch', fetch);
  render(<VideoShareModal {...videoProps} />);
  fireEvent.click(await screen.findByText('shareModal.createLink'));
  await screen.findByRole('alert');
  expect(screen.queryByText('shareModal.copyLink')).toBeNull();
});

it('keeps album links separate and validates custom minutes before the request', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ videoFilename: null, shareLinks: [videoLink] }))
    .mockResolvedValueOnce(Response.json({ shareLink: albumLink }));
  vi.stubGlobal('fetch', fetch);
  render(<ShareModal album={album} onClose={vi.fn()} />);
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'custom' } });
  expect(screen.queryByText('shareModal.copyLink')).toBeNull();
  fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '1.5' } });
  fireEvent.click(screen.getByText('shareModal.createLink'));
  expect(fetch).toHaveBeenCalledOnce();
  fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '12' } });
  fireEvent.click(screen.getByText('shareModal.createLink'));
  await screen.findByText('shareModal.copyLink');
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ album, expirationMinutes: 12 });
});

it('ignores an older response when the selected item changes', async () => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>(done => { resolve = done; });
  const fetch = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(Response.json({
    videoFilename: 'new.mp4', shareLinks: [],
  }));
  vi.stubGlobal('fetch', fetch);
  const { rerender } = render(<VideoShareModal {...videoProps} />);
  rerender(<VideoShareModal {...videoProps} filename="new.mp4" />);
  await screen.findByText('shareModal.createLink');
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  resolve(Response.json({ videoFilename: filename, shareLinks: [videoLink] }));
  await pending;
  expect(screen.queryByText('shareModal.copyLink')).toBeNull();
});
