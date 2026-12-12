/** Chromium returns at most one batch (often 100 entries) per read. */
async function collectFiles(entry: FileSystemEntry, files: File[]): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject)
    );
    files.push(file);
    return;
  }
  if (!entry.isDirectory) return;
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  while (true) {
    const entries = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject)
    );
    if (!entries.length) return;
    for (const child of entries) await collectFiles(child, files);
  }
}

export async function readDroppedFiles(transfer: DataTransfer) {
  // Drag data becomes protected after the event. Resolve every handle before
  // the first await or files after a directory can disappear from the drop.
  const fallback = Array.from(transfer.files);
  const items = Array.from(transfer.items ?? [])
    .filter(item => item.kind === 'file')
    .map(item => ({ entry: item.webkitGetAsEntry?.(), file: item.getAsFile() }));
  const files: File[] = [];
  let folderName = '';
  for (const { entry, file } of items) {
    if (entry?.isDirectory) {
      if (items.length === 1) folderName = entry.name;
      await collectFiles(entry, files);
    } else if (file) {
      files.push(file);
    } else if (entry) {
      await collectFiles(entry, files);
    }
  }
  return { files: items.length > 0 ? files : fallback, folderName };
}
