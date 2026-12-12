import { realpath } from "node:fs/promises";
import path from "node:path";

export type OptimizedImage = {
  size: "thumbnail" | "modal" | "download";
  album: string;
  filename: string;
};

/**
 * Decode each segment exactly once. The album and size checked for access
 * must describe the same file that will be served from disk.
 */
export function parseOptimizedImage(pathname: string): OptimizedImage | null {
  const parts = pathname.split("/");
  if (parts.length !== 4 || parts[0] !== "") return null;
  const size = parts[1];
  if (size !== "thumbnail" && size !== "modal" && size !== "download") return null;

  try {
    const album = decodeURIComponent(parts[2]);
    const filename = decodeURIComponent(parts[3]);
    if ([album, filename].some(value =>
      !value || value.startsWith(".") || /[\\/\0]/.test(value)
    )) return null;
    if (!/\.(?:jpe?g|png|gif|webp|avif)$/i.test(filename)) return null;
    return { size, album, filename };
  } catch {
    return null;
  }
}

/** The root is already canonical. Don't follow symlinks inside the media tree. */
export async function resolveOptimizedImage(root: string, image: OptimizedImage): Promise<string | null> {
  const file = path.join(root, image.size, image.album, image.filename);
  try {
    return await realpath(file) === file ? file : null;
  } catch (err) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((err as NodeJS.ErrnoException).code ?? "")) {
      return null;
    }
    throw err;
  }
}
