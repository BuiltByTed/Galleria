/**
 * Album Helper Utilities
 * Pure functions for album name manipulation and validation
 */

/**
 * Sanitizes a string for album/folder names WITHOUT changing case
 * - Removes special characters (keeps only letters, numbers, spaces, hyphens, underscores)
 * - Trims whitespace
 * - Does NOT change capitalization
 * 
 * @example
 * sanitizeName("my-COOL album!!") → "my COOL album"
 */
export const sanitizeName = (str: string): string => {
  if (!str) return '';
  
  // Remove special characters, keep only letters, numbers, spaces, hyphens, and underscores
  let sanitized = str.replace(/[^a-zA-Z0-9\s\-_]/g, ' ');
  
  // Replace multiple spaces with single space
  sanitized = sanitized.replace(/\s+/g, ' ').trim();
  
  return sanitized;
};

/**
 * Sanitizes and converts a string to title case for album names
 * - Removes special characters (keeps only letters, numbers, spaces, hyphens, underscores)
 * - Converts to title case (Each Word Capitalized)
 * - Trims whitespace
 * 
 * ONLY USE for ghost tile drops where folder names may be all caps or have special chars
 * For manual album creation/renaming, use sanitizeName() to preserve user's capitalization
 * 
 * @example
 * sanitizeAndTitleCase("my-COOL album!!") → "My Cool Album"
 */
export const sanitizeAndTitleCase = (str: string): string => {
  const sanitized = sanitizeName(str);
  
  // Convert to title case
  return sanitized
    .split(' ')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
};

/** Match the server's allowed characters before creating or renaming. */
export const isValidAlbumName = (name: string): boolean => {
  const trimmed = name.trim();
  return trimmed.length >= 2 && !['homepage', 'albums-list', '_metadata'].includes(trimmed.toLowerCase()) &&
    /^[a-zA-Z0-9 _-]+$/.test(trimmed) && /[a-zA-Z0-9]/.test(trimmed);
};

/**
 * Validates if a file is an acceptable image type
 */
export const isValidImageFile = (file: File): boolean => {
  const validTypes = [
    'image/jpeg', 
    'image/jpg', 
    'image/png', 
    'image/gif', 
    'image/webp',
    'video/mp4',
    'video/quicktime', // .mov files
    'video/x-msvideo', // .avi files
    'video/x-matroska', // .mkv files
    'video/webm'
  ];
  return validTypes.includes(file.type.toLowerCase()) && /\.(jpe?g|png|gif|webp|mp4|mov|avi|mkv|webm)$/i.test(file.name);
};

/**
 * Validates multiple image/video files and returns validation result
 */
export const validateImageFiles = (
  files: File[]
): { valid: File[]; invalid: File[] } => {
  const valid: File[] = [];
  const invalid: File[] = [];
  
  files.forEach((file) => {
    if (isValidImageFile(file)) {
      valid.push(file);
    } else {
      invalid.push(file);
    }
  });
  
  return { valid, invalid };
};

