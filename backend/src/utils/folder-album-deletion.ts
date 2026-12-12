import path from "path";

const OPTIMIZED_SUBDIRECTORIES = ["thumbnail", "modal", "download"] as const;

export interface FolderAlbum {
  name: string;
}

export interface FolderAlbumDirectories {
  photosDir: string;
  optimizedDir: string;
  videoDir?: string | null;
}

export interface FolderAlbumDeletionDependencies {
  pathExists(targetPath: string): boolean;
  removeDirectory(targetPath: string): void;
  collectShareLinkTimers(albumName: string): void;
  deleteAlbumMetadata(albumName: string): void;
  deleteAlbumState(albumName: string): boolean;
  onVideoDirectoryDeleted?(albumName: string): void;
  onAlbumDeleted?(albumName: string): void;
}

export class FolderAlbumDeletionError extends Error {
  readonly failedAlbums: string[];
  readonly cause: unknown;

  constructor(albumName: string, cause: unknown) {
    super(`Failed to delete album "${albumName}"`);
    this.name = "FolderAlbumDeletionError";
    this.failedAlbums = [albumName];
    this.cause = cause;
  }
}

/**
 * Synchronous so all mutations can be part of one SQLite transaction.
 * The caller stages the directories and purges them only after commit.
 */
export function deleteAlbumsFromFolder(
  albums: FolderAlbum[],
  directories: FolderAlbumDirectories,
  dependencies: FolderAlbumDeletionDependencies
): void {
  const {
    photosDir,
    optimizedDir,
    videoDir,
  } = directories;

  // Validate every stored name before removing anything. A legacy or
  // malformed row must never turn recursive removal into a parent deletion.
  for (const { name } of albums) {
    if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' ||
        /[\\/\0]/.test(name)) {
      throw new FolderAlbumDeletionError(name, new Error('Invalid album directory name'));
    }
  }

  for (const album of albums) {
    try {
      const albumPath = path.join(photosDir, album.name);
      if (dependencies.pathExists(albumPath)) {
        dependencies.removeDirectory(albumPath);
      }

      for (const subdirectory of OPTIMIZED_SUBDIRECTORIES) {
        const optimizedPath = path.join(
          optimizedDir,
          subdirectory,
          album.name
        );
        if (dependencies.pathExists(optimizedPath)) {
          dependencies.removeDirectory(optimizedPath);
        }
      }

      if (videoDir) {
        const videoPath = path.join(videoDir, album.name);
        if (dependencies.pathExists(videoPath)) {
          dependencies.removeDirectory(videoPath);
          dependencies.onVideoDirectoryDeleted?.(album.name);
        }
      }

      dependencies.collectShareLinkTimers(album.name);
      dependencies.deleteAlbumMetadata(album.name);

      if (!dependencies.deleteAlbumState(album.name)) {
        throw new Error("Album state was not deleted");
      }

      dependencies.onAlbumDeleted?.(album.name);
    } catch (cause) {
      throw new FolderAlbumDeletionError(album.name, cause);
    }
  }
}
