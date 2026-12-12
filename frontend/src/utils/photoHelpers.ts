import type { Photo, ImageDimensions } from '../types/photo';

/**
 * Album rows are [filename, title, type, description, downloads_enabled].
 * Homepage rows also carry an album name before the numeric type flag.
 * Keep raw identities for comparisons and encode only the URL segments.
 */
export function reconstructPhoto(data: unknown[], albumName: string): Photo {
  if (!Array.isArray(data)) throw new Error('Invalid media row');
  const [filename, title] = data;
  const album = typeof data[2] === 'string' ? data[2] : albumName;
  const typeIndex = typeof data[2] === 'string' ? 3 : 2;
  const description = data[typeIndex + 1];
  const enabled = data[typeIndex + 2];
  if (typeof filename !== 'string' || !filename || !album) throw new Error('Invalid media row');

  const video = data[typeIndex] === 1;
  const downloadsEnabled = enabled === undefined || enabled === 1 || enabled === true;
  const previewFile = video ? filename.replace(/\.[^.]+$/, '.jpg') : filename;
  const path = `${encodeURIComponent(album)}/${encodeURIComponent(previewFile)}`;

  return {
    id: `${album}/${filename}`,
    thumbnail: `/optimized/thumbnail/${path}`,
    modal: `/optimized/modal/${path}`,
    download: video || !downloadsEnabled ? '' : `/optimized/download/${path}`,
    title: typeof title === 'string' && title ? title : filename,
    description: typeof description === 'string' && description ? description : undefined,
    album,
    media_type: video ? 'video' : 'photo',
    downloads_enabled: downloadsEnabled,
  };
}

/** Match exact filenames for old links, or album/filename for unambiguous homepage links. */
export function findLinkedPhoto(photos: Photo[], param: string): Photo | undefined {
  return photos.find(photo => photo.id === param || photo.id.split('/').pop() === param);
}

/** Respect the administrator's per-breakpoint override, within the editor's 1–8 range. */
export function getNumColumns(photoCount: number): number {
  const width = window.innerWidth;
  const breakpoint = [1600, 1200, 900, 600, 0].find(min => width >= min) ?? 0;
  const branding = (window as Window & { __RUNTIME_BRANDING__?: Record<string, unknown> }).__RUNTIME_BRANDING__;
  const custom = branding?.[`gridColumns${breakpoint}`];
  const responsive = breakpoint === 1600 ? 5 : breakpoint === 1200 ? 4 : breakpoint === 900 ? 3 : breakpoint === 600 ? 2 : 1;
  const columns = typeof custom === 'number' && Number.isInteger(custom) && custom >= 1 && custom <= 8
    ? custom : Math.min(responsive, photoCount < 12 ? 2 : photoCount < 24 ? 3 : 5);
  return Math.max(1, Math.min(photoCount, columns));
}

/** Place each image in the shortest column, estimating unloaded images at 4:3. */
export function distributePhotos(photos: Photo[], numColumns: number, dimensions: ImageDimensions): Photo[][] {
  const columns: Photo[][] = Array.from({ length: numColumns }, () => []);
  const heights: number[] = Array(numColumns).fill(0);
  for (const photo of photos) {
    const shortest = heights.indexOf(Math.min(...heights));
    const size = dimensions[photo.id];
    columns[shortest].push(photo);
    heights[shortest] += size?.width > 0 && size.height > 0 ? size.height / size.width : 0.75;
  }
  return columns;
}
