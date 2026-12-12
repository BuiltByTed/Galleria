import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ContentModal from './ContentModal';
import InfoPanel from './InfoPanel';
import VideoPlayer from './VideoPlayer';
import { mediaUrl } from './mediaUrl';
import type { Photo } from './types';

vi.mock('../../config', () => ({ API_URL: 'https://media.example', SITE_NAME: 'Gallery', SITE_URL: 'https://site.example' }));
vi.mock('../../utils/analytics', () => ({
  trackPhotoNavigation: vi.fn(),
  trackPhotoDownload: vi.fn(),
  trackModalClose: vi.fn(),
  trackVideoQualityChange: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
const hls = vi.hoisted(() => ({
  supported: false,
  loadSource: vi.fn(),
  configure: vi.fn(),
  destroy: vi.fn(),
}));
vi.mock('hls.js', () => ({
  default: class {
    static isSupported = () => hls.supported;
    static Events = {};
    constructor(config: unknown) { hls.configure(config); }
    on = vi.fn();
    loadSource = hls.loadSource;
    attachMedia = vi.fn();
    destroy = hls.destroy;
  },
}));

const photo: Photo = {
  id: 'East Lake/Blue sky.jpg',
  album: 'East Lake',
  title: 'Blue sky',
  thumbnail: '/optimized/thumbnail/East%20Lake/Blue%20sky.jpg',
  modal: '/optimized/modal/East%20Lake/Blue%20sky.jpg',
  download: '/optimized/download/East%20Lake/Blue%20sky.jpg',
};
const props = {
  selectedPhoto: photo, album: photo.album, currentIndex: 0, totalPhotos: 3,
  onNavigatePrev: vi.fn(), onNavigateNext: vi.fn(), onClose: vi.fn(),
};
const button = (name: string) => screen.getByRole('button', { name });

beforeEach(() => {
  // jsdom does not implement the native dialog's top layer.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  window.history.replaceState({ idx: 1 }, '', '/album/East%20Lake');
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  hls.supported = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('media viewer', () => {
  it('preserves shared URLs, route state and private image access without exposing an album share as a photo link', () => {
    window.history.replaceState({ idx: 2 }, '', '/shared/secret?filter=all#details');
    render(<ContentModal {...props} secretKey="secret" />);
    expect(location.pathname).toBe('/shared/secret');
    expect(new URL(location.href).searchParams.get('photo')).toBe('Blue sky.jpg');
    expect(screen.getByRole('img').getAttribute('src')).toBe('https://media.example/optimized/modal/East%20Lake/Blue%20sky.jpg?key=secret');
    expect(screen.queryByRole('button', { name: 'photo.copyLink' })).toBeNull();
    expect(document.head.querySelector('meta[property="og:url"]')).toBeNull();
    fireEvent.click(button('photo.close'));
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(location.pathname + location.search + location.hash).toBe('/shared/secret?filter=all#details');
    expect(history.state).toEqual({ idx: 2 });
  });

  it('disambiguates homepage filenames and supports navigation even when storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    window.history.replaceState({}, '', '/');
    render(<ContentModal {...props} isHomepage />);
    expect(new URL(location.href).searchParams.get('photo')).toBe(photo.id);
    const dialog = screen.getByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'ArrowLeft', altKey: true });
    expect(props.onNavigatePrev).not.toHaveBeenCalled();
    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    expect(props.onNavigateNext).toHaveBeenCalledOnce();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it('keeps navigation, retry and close accessible after image errors and restores page metadata', () => {
    document.title = 'Portfolio';
    const { unmount } = render(<ContentModal {...props} />);
    const image = screen.getByRole('img');
    fireEvent.error(image);
    fireEvent.click(button('common.retry'));
    expect(screen.getByRole('img')).not.toBe(image);
    expect(screen.getByText('1 / 3')).toBeTruthy();
    fireEvent.click(button('photo.next'));
    expect(props.onNavigateNext).toHaveBeenCalledOnce();
    expect(button('photo.close')).toBeTruthy();
    unmount();
    expect(document.title).toBe('Portfolio');
    expect(document.head.querySelector('meta[property="og:image"]')).toBeNull();
    expect(document.body.style.overflow).toBe('');
  });

  it('does not start a slideshow when activating another control by keyboard', () => {
    vi.useFakeTimers();
    render(<ContentModal {...props} />);
    fireEvent.keyDown(button('photo.photoInformation'), { key: ' ' });
    act(() => vi.advanceTimersByTime(6000));
    expect(props.onNavigateNext).not.toHaveBeenCalled();
    fireEvent.click(button('photo.playSlideshow'));
    act(() => vi.advanceTimersByTime(5000));
    expect(props.onNavigateNext).toHaveBeenCalledOnce();
  });

  it('hides irrelevant controls on a single private photo with downloads disabled', () => {
    render(<ContentModal {...props} selectedPhoto={{ ...photo, downloads_enabled: false }} totalPhotos={1} albumPublished={false} />);
    for (const name of ['photo.copyLink', 'photo.downloadPhoto', 'photo.playSlideshow', 'photo.previous', 'photo.next']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(document.head.querySelector('meta[property="og:image"]')).toBeNull();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'ArrowRight' });
    expect(props.onNavigateNext).not.toHaveBeenCalled();
  });

  it('accepts edge swipes and ignores cancelled or multi-touch gestures', () => {
    render(<ContentModal {...props} />);
    const image = screen.getByRole('img');
    const point = { clientX: 0, clientY: 20 };
    const end = { changedTouches: [{ clientX: 100, clientY: 26 }] };
    fireEvent.touchStart(image, { touches: [point, point] });
    fireEvent.touchEnd(image, end);
    fireEvent.touchStart(image, { touches: [point] });
    fireEvent.touchCancel(image);
    fireEvent.touchEnd(image, end);
    expect(props.onNavigatePrev).not.toHaveBeenCalled();
    fireEvent.touchStart(image, { touches: [point] });
    fireEvent.touchEnd(image, end);
    expect(props.onNavigatePrev).toHaveBeenCalledOnce();
  });

  it('does not save a failed download response as an image', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({}, { status: 403 }));
    vi.stubGlobal('fetch', fetch);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    render(<ContentModal {...props} secretKey="private" />);
    fireEvent.click(button('photo.downloadPhoto'));
    await screen.findByText('common.error');
    expect(fetch).toHaveBeenCalledWith('https://media.example/optimized/download/East%20Lake/Blue%20sky.jpg?key=private',
      expect.objectContaining({ credentials: 'include' }));
    expect(click).not.toHaveBeenCalled();
  });

  it('offers a selectable public permalink when clipboard access is unavailable', async () => {
    render(<ContentModal {...props} />);
    fireEvent.click(button('photo.copyLink'));
    const field = await screen.findByRole('textbox') as HTMLInputElement;
    expect(field.value).toBe('https://site.example/album/East%20Lake?photo=Blue%20sky.jpg');
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('aborts stale metadata and fetches only video metadata for videos', async () => {
    const fetch = vi.fn()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(Response.json({ duration: 95, width: 800, height: 600 }));
    vi.stubGlobal('fetch', fetch);
    const { rerender } = render(<InfoPanel photo={photo} secretKey="s" />);
    const video = { ...photo, id: 'East Lake/Test movie.mp4', media_type: 'video' as const };
    rerender(<InfoPanel photo={video} secretKey="s" />);
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(fetch.mock.calls[1][0]).toBe('https://media.example/api/videos/East%20Lake/Test%20movie.mp4/metadata?key=s');
    expect(await screen.findByText('1:35')).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('scopes share credentials to the expected media routes', () => {
    expect(mediaUrl('//example.org/optimized/download/a/b.jpg', 's')).toBeUndefined();
    expect(mediaUrl('/optimized/download/../../logout', 's')).toBeUndefined();
    expect(mediaUrl('/optimized/thumbnail/a/b.jpg?v=1&key=old', 's')).toBe('https://media.example/optimized/thumbnail/a/b.jpg?v=1&key=s');
  });

  it('signs the native HLS master request and displays a recoverable error', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    const { container } = render(<VideoPlayer album={photo.album} filename="Movie.mp4" secretKey="s" autoPlay />);
    const video = container.querySelector('video')!;
    await waitFor(() => expect(video.src).toBe('https://media.example/api/video/East%20Lake/Movie.mp4/master.m3u8?key=s'));
    fireEvent.error(video);
    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.click(button('common.retry'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('loads the HLS.js master with one key and restricts credentialed requests to the trusted API', () => {
    hls.supported = true;
    const { unmount } = render(<VideoPlayer album={photo.album} filename="Movie.mp4" secretKey="s" autoPlay />);
    expect(hls.loadSource).toHaveBeenCalledWith('https://media.example/api/video/East%20Lake/Movie.mp4/master.m3u8?key=s');
    const { xhrSetup } = hls.configure.mock.calls[0][0];
    const request = { withCredentials: false };
    expect(() => xhrSetup(request, 'https://other.example/api/video/a/b')).toThrow();
    expect(request.withCredentials).toBe(false);
    xhrSetup(request, 'https://media.example/api/video/a/b');
    expect(request.withCredentials).toBe(true);
    unmount();
    expect(hls.destroy).toHaveBeenCalledOnce();
  });
});
