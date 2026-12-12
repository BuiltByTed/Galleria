import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  deleteAlbumsFromFolder,
  FolderAlbumDeletionError,
  type FolderAlbumDeletionDependencies,
} from "./folder-album-deletion.js";

const directories = {
  photosDir: "/photos",
  optimizedDir: "/optimized",
  videoDir: "/video",
};

function createDependencies(
  overrides: Partial<FolderAlbumDeletionDependencies> = {}
): FolderAlbumDeletionDependencies {
  return {
    pathExists: () => true,
    removeDirectory: () => undefined,
    collectShareLinkTimers: () => undefined,
    deleteAlbumMetadata: () => undefined,
    deleteAlbumState: () => true,
    ...overrides,
  };
}

test("deleteAlbumsFromFolder deletes every album before resolving", () => {
  const events: string[] = [];
  const dependencies = createDependencies({
    removeDirectory: targetPath => {
      events.push(`remove:${targetPath}`);
    },
    collectShareLinkTimers: albumName => {
      events.push(`cancel:${albumName}`);
    },
    deleteAlbumMetadata: albumName => {
      events.push(`metadata:${albumName}`);
    },
    deleteAlbumState: albumName => {
      events.push(`state:${albumName}`);
      return true;
    },
    onVideoDirectoryDeleted: albumName => {
      events.push(`video:${albumName}`);
    },
    onAlbumDeleted: albumName => {
      events.push(`deleted:${albumName}`);
    },
  });

  deleteAlbumsFromFolder(
    [{ name: "First" }, { name: "Second" }],
    directories,
    dependencies
  );

  assert.deepEqual(events, [
    `remove:${path.join("/photos", "First")}`,
    `remove:${path.join("/optimized", "thumbnail", "First")}`,
    `remove:${path.join("/optimized", "modal", "First")}`,
    `remove:${path.join("/optimized", "download", "First")}`,
    `remove:${path.join("/video", "First")}`,
    "video:First",
    "cancel:First",
    "metadata:First",
    "state:First",
    "deleted:First",
    `remove:${path.join("/photos", "Second")}`,
    `remove:${path.join("/optimized", "thumbnail", "Second")}`,
    `remove:${path.join("/optimized", "modal", "Second")}`,
    `remove:${path.join("/optimized", "download", "Second")}`,
    `remove:${path.join("/video", "Second")}`,
    "video:Second",
    "cancel:Second",
    "metadata:Second",
    "state:Second",
    "deleted:Second",
  ]);
});

test("deleteAlbumsFromFolder aborts and reports a filesystem failure", () => {
  const attemptedPaths: string[] = [];
  const deletedStates: string[] = [];
  const failure = new Error("permission denied");
  const failingPath = path.join("/optimized", "modal", "Broken");
  const dependencies = createDependencies({
    removeDirectory: targetPath => {
      attemptedPaths.push(targetPath);
      if (targetPath === failingPath) {
        throw failure;
      }
    },
    deleteAlbumState: albumName => {
      deletedStates.push(albumName);
      return true;
    },
  });

  assert.throws(
    () => deleteAlbumsFromFolder(
      [{ name: "Broken" }, { name: "Untouched" }],
      directories,
      dependencies
    ),
    err => {
      assert.ok(err instanceof FolderAlbumDeletionError);
      assert.deepEqual(err.failedAlbums, ["Broken"]);
      assert.equal(err.cause, failure);
      return true;
    }
  );

  assert.equal(attemptedPaths.includes(failingPath), true);
  assert.equal(
    attemptedPaths.some(targetPath => targetPath.includes("Untouched")),
    false
  );
  assert.deepEqual(deletedStates, []);
});

test("deleteAlbumsFromFolder treats a missing album-state delete as failure", () => {
  const attemptedStates: string[] = [];
  const dependencies = createDependencies({
    deleteAlbumState: albumName => {
      attemptedStates.push(albumName);
      return false;
    },
  });

  assert.throws(
    () => deleteAlbumsFromFolder(
      [{ name: "Stale" }, { name: "Untouched" }],
      directories,
      dependencies
    ),
    err => {
      assert.ok(err instanceof FolderAlbumDeletionError);
      assert.deepEqual(err.failedAlbums, ["Stale"]);
      assert.match(String(err.cause), /Album state was not deleted/);
      return true;
    }
  );

  assert.deepEqual(attemptedStates, ["Stale"]);
});

test("deleteAlbumsFromFolder aborts and reports a database exception", () => {
  const attemptedMetadata: string[] = [];
  const failure = new Error("database is locked");
  const dependencies = createDependencies({
    deleteAlbumMetadata: albumName => {
      attemptedMetadata.push(albumName);
      throw failure;
    },
  });

  assert.throws(
    () => deleteAlbumsFromFolder(
      [{ name: "Locked" }, { name: "Untouched" }],
      directories,
      dependencies
    ),
    err => {
      assert.ok(err instanceof FolderAlbumDeletionError);
      assert.deepEqual(err.failedAlbums, ["Locked"]);
      assert.equal(err.cause, failure);
      return true;
    }
  );

  assert.deepEqual(attemptedMetadata, ["Locked"]);
});

test("deleteAlbumsFromFolder validates all album paths before the first removal", () => {
  const removed: string[] = [];
  const dependencies = createDependencies({ removeDirectory: target => { removed.push(target); } });
  for (const name of ["", ".", "..", "bad/name", "bad\\name", "bad\0name"]) {
    assert.throws(
      () => deleteAlbumsFromFolder([{ name: "Valid" }, { name }], directories, dependencies),
      FolderAlbumDeletionError
    );
  }
  assert.deepEqual(removed, []);
});
