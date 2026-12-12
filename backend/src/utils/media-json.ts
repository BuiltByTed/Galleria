import { getCurrentConfig } from '../config.js';
import { getImagesForHomepage, getImagesInAlbum } from '../database.js';
import { videoPosterName } from './album-access.js';

type Media = Pick<ReturnType<typeof getImagesInAlbum>[number],
  'album' | 'filename' | 'media_type' | 'title' | 'description'> & { sort_order?: number | null };

function titleFor(img: Media): string {
  return img.title || img.filename.replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' ');
}

export function mediaResponse(img: Media, downloadsEnabled: boolean) {
  const isVideo = img.media_type === 'video';
  const preview = isVideo ? videoPosterName(img.filename) : img.filename;
  const asset = `${encodeURIComponent(img.album)}/${encodeURIComponent(preview)}`;
  return {
    id: `${img.album}/${img.filename}`,
    title: titleFor(img),
    description: img.description || undefined,
    album: img.album,
    thumbnail: `/optimized/thumbnail/${asset}`,
    modal: `/optimized/modal/${asset}`,
    download: isVideo || !downloadsEnabled ? '' : `/optimized/download/${asset}`,
    downloads_enabled: downloadsEnabled,
    sort_order: img.sort_order ?? null,
    media_type: img.media_type,
  };
}

// Keep this positional wire format in sync with frontend/src/utils/photoHelpers.ts.
function compactMedia(img: Media, downloadsEnabled: boolean, homepage: boolean) {
  return [
    img.filename, titleFor(img), ...(homepage ? [img.album] : []),
    img.media_type === 'video' ? 1 : 0, img.description || null, downloadsEnabled ? 1 : 0,
  ];
}

export function albumJSON(album: string, downloadsEnabled: boolean) {
  return getImagesInAlbum(album).map(img => compactMedia(img, downloadsEnabled, false));
}

export function homepageJSON() {
  return {
    shuffle: getCurrentConfig().branding?.shuffleHomepage ?? true,
    photos: getImagesForHomepage().filter(img => img.album !== 'homepage')
      .map(img => compactMedia(img, img.downloads_enabled, true)),
  };
}
