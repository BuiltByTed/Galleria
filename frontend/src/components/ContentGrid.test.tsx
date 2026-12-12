import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { processAlbumData } from '../utils/albumFilters';
import { distributePhotos, findLinkedPhoto, getNumColumns, reconstructPhoto } from '../utils/photoHelpers';
import { formatDate, formatDuration, formatFileSize } from '../utils/formatters';
import { trackSharedAlbumView } from '../utils/analytics';
import type { Photo } from '../types/photo';
import ContentGrid from './ContentGrid';
import SharedAlbum from './SharedAlbum';
import VideoPage from './VideoPage';
import VideoListView from './VideoListView';
import LinkifiedText from './LinkifiedText';

const auth = vi.hoisted(() => ({
  user: null as { role: string } | null, isAuthenticated: false, isLoading: false,
}));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('../config', () => ({ API_URL: 'https://media.example', SITE_URL: 'https://gallery.example' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../utils/analytics', () => ({
  trackPhotoClick: vi.fn(), trackSharedAlbumView: vi.fn(), trackError: vi.fn(),
}));
vi.mock('./ContentModal', () => ({
  default: ({ selectedPhoto }: { selectedPhoto: Photo }) => <div role="dialog">{selectedPhoto.id}</div>,
}));
vi.mock('./ContentModal/VideoPlayer', () => ({
  default: ({ filename }: { filename: string }) => <video aria-label={filename} />,
}));
vi.mock('./Header', () => ({ default: () => null }));
vi.mock('./Footer', () => ({ default: () => null }));
vi.mock('./Misc/ExpiredLink', () => ({ default: () => <p>Expired</p> }));

const first = reconstructPhoto(['lake.jpg', 'Lake', 0, null, 1], 'Test');
const movie = reconstructPhoto(['100%.mp4', 'Trip', 1, null, 0], 'East Coast');
const key = 'a'.repeat(64);
const header = {
  albums: [], folders: [], externalLinks: [], siteName: 'Test', headerAvatarPath: '', avatarCacheBust: 0,
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Object.assign(auth, { isAuthenticated: false, isLoading: false, user: null });
});

describe('public gallery', () => {
  it('handles SQLite flags and hides albums in unavailable folders from public navigation', () => {
    const albums = [
      { name: 'Private', published: 0 },
      { name: 'Public', published: 1 },
      { name: 'Hidden', published: 1, folder_id: 3 },
      { name: 'Gone', published: 1, folder_id: 5 },
    ];
    const data = { albums, folders: [{ id: 3, name: 'Internal', published: 0 }] };
    expect(processAlbumData(data, false)).toEqual({ albums: [albums[1]], folders: [] });
    expect(processAlbumData(data, true)).toEqual(data);
    expect(processAlbumData(['homepage', albums[1]], false).albums).toEqual([albums[1]]);
  });

  it('matches exact media identities, retains download preferences and signs encoded paths', () => {
    const photo = reconstructPhoto(['lake.jpg', null, 'East Coast', 0, null, 0], 'homepage');
    expect(photo.download).toBe('');
    expect(movie.modal).toBe('/optimized/modal/East%20Coast/100%25.jpg');
    expect(findLinkedPhoto([first, photo], 'East Coast/lake.jpg')).toBe(photo);
    expect(findLinkedPhoto([first, photo], 'ake.jpg')).toBeUndefined();
    render(<MemoryRouter><ContentGrid album="Test" secretKey={key} initialPhotos={[photo]} /></MemoryRouter>);
    expect(screen.getByRole('img').getAttribute('src')).toBe(
      `https://media.example/optimized/thumbnail/East%20Coast/lake.jpg?key=${key}`
    );
    fireEvent.click(screen.getByRole('button', { name: 'East Coast – lake.jpg' }));
    expect(screen.getByRole('dialog').textContent).toBe(photo.id);
  });

  it('balances columns and ignores unusable branding settings', () => {
    vi.stubGlobal('innerWidth', 650);
    vi.stubGlobal('__RUNTIME_BRANDING__', { gridColumns600: 0 });
    expect(getNumColumns(30)).toBe(2);
    expect(getNumColumns(1)).toBe(1);
    const third = { ...first, id: 'Test/sky.jpg' };
    expect(distributePhotos([first, movie, third], 2, { [first.id]: { width: 10, height: 40 } }))
      .toEqual([[first], [movie, third]]);
  });

  it('shows an album index instead of directing visitors to the admin panel on an empty homepage', () => {
    const albums = [{ name: 'East Coast', published: 1 }, { name: 'Hidden', published: 0 }];
    render(<MemoryRouter><ContentGrid album="homepage" albums={albums} initialPhotos={[]} /></MemoryRouter>);
    expect(screen.getByRole('link').getAttribute('href')).toBe('/album/East%20Coast');
  });

  it('opens only the requested video in mixed albums and keeps page parameters out of API calls', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json([
      ['lake.jpg', 'Lake', 0], ['100%.mp4', 'Trip', 1],
    ]));
    vi.stubGlobal('fetch', fetch);
    render(<MemoryRouter initialEntries={['/album/East%20Coast?video=100%25.mp4&ref=extra']}>
      <ContentGrid album="East Coast" />
    </MemoryRouter>);
    expect(await screen.findByLabelText('100%.mp4')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
    expect(fetch.mock.calls[0][0]).toBe('https://media.example/api/albums/East%20Coast/photos-json');
    fireEvent.click(screen.getByRole('link', { name: 'videoPage.backToAlbum' }));
    expect(screen.getAllByRole('img')).toHaveLength(2);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('keeps a scoped video share on its authorized item and never exposes a new share action', async () => {
    auth.user = { role: 'admin' };
    const fetch = vi.fn().mockResolvedValue(Response.json({
      album: movie.album, photos: [movie], videoFilename: '100%.mp4', expiresAt: null,
    }));
    vi.stubGlobal('fetch', fetch);
    render(<MemoryRouter initialEntries={[`/shared/${key}?video=other.mp4`]}>
      <Routes><Route path="/shared/:secretKey" element={<SharedAlbum {...header} />} /></Routes>
    </MemoryRouter>);
    expect(await screen.findByLabelText('100%.mp4')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(trackSharedAlbumView).toHaveBeenCalledWith(movie.album);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('removes media at the deadline without a delayed toast or navigation', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValue(Response.json({
      album: first.album, photos: [first], expiresAt: new Date(Date.now() + 1800).toISOString(),
    }));
    vi.stubGlobal('fetch', fetch);
    render(<MemoryRouter initialEntries={[`/shared/${key}`]}>
      <Routes><Route path="/shared/:secretKey" element={<SharedAlbum {...header} />} /></Routes>
    </MemoryRouter>);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole('timer').textContent).toContain('0:02');
    await act(() => vi.advanceTimersByTimeAsync(1800));
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText('Expired')).toBeTruthy();
  });

  it('revalidates a share restored from browser history before showing its media again', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ album: first.album, photos: [first], expiresAt: null }))
      .mockResolvedValueOnce(Response.json({}, { status: 410 }));
    vi.stubGlobal('fetch', fetch);
    render(<MemoryRouter initialEntries={[`/shared/${key}`]}>
      <Routes><Route path="/shared/:secretKey" element={<SharedAlbum {...header} />} /></Routes>
    </MemoryRouter>);
    expect(await screen.findByRole('img')).toBeTruthy();
    fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }));
    expect(screen.queryByRole('img')).toBeNull();
    expect(await screen.findByText('Expired')).toBeTruthy();
  });

  it('supports keyboard pagination without a scrolling or intersection event', () => {
    const photos = Array.from({ length: 101 }, (_, i) => ({ ...first, id: `Test/${i}.jpg` }));
    render(<MemoryRouter><ContentGrid album="Test" initialPhotos={photos} /></MemoryRouter>);
    expect(screen.getAllByRole('img')).toHaveLength(100);
    fireEvent.click(screen.getByRole('button', { name: 'metrics.viewMore' }));
    expect(screen.getAllByRole('img')).toHaveLength(101);
  });

  it('does not allow a viewer to create links to a private video', () => {
    auth.user = { role: 'viewer' };
    render(<MemoryRouter><VideoListView albumPublished={false} videos={[movie]} /></MemoryRouter>);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('waits for authentication before resolving a direct video link', async () => {
    auth.isLoading = true;
    const fetch = vi.fn().mockResolvedValue(Response.json({ photos: [movie] }));
    vi.stubGlobal('fetch', fetch);
    const page = () => (
      <MemoryRouter initialEntries={['/video/East%20Coast/100%25.mp4']}>
        <Routes><Route path="/video/:album/:filename" element={<VideoPage />} /></Routes>
      </MemoryRouter>
    );
    const view = render(page());
    expect(fetch).not.toHaveBeenCalled();
    auth.isLoading = false;
    auth.isAuthenticated = true;
    view.rerender(page());
    expect(await screen.findByLabelText('100%.mp4')).toBeTruthy();
    expect(screen.getByRole('link').getAttribute('href')).toBe('/album/East%20Coast');
  });

  it('links web addresses but leaves credentials and surrounding punctuation as plain text', () => {
    render(<LinkifiedText text="(WWW.example.org), https://user@example.org and https://second.example." />);
    expect(screen.getAllByRole('link').map(link => link.getAttribute('href')))
      .toEqual(['https://WWW.example.org', 'https://second.example']);
  });

  it('formats large media and missing metrics', () => {
    expect(formatFileSize(1.5 * 1024 ** 3)).toBe('1.5 GB');
    expect(formatDuration(-1)).toBe('—');
    expect(formatDate('invalid')).toBe('—');
    expect(formatDate('2026-12-01 15:00:00')).toBe(formatDate('2026-12-01T15:00:00Z'));
  });
});
