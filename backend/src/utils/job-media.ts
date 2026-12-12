import { isMediaPathPart } from './media-file.js';

export function isMediaSegment(value: unknown): value is string {
  return isMediaPathPart(value) && !value.startsWith('.') && !value.includes('..');
}

export function isPhotoName(value: unknown): value is string {
  return isMediaSegment(value) && /\.(jpe?g|png|gif|webp|avif)$/i.test(value);
}

export function isVideoName(value: unknown): value is string {
  return isMediaSegment(value) && /\.(mp4|mov|avi|mkv|webm)$/i.test(value);
}
