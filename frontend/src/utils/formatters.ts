/** Render invalid or unavailable values consistently in the gallery and metrics panel. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = bytes / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index++;
  }
  return `${size.toFixed(1)} ${units[index]}`;
}

export const formatNumber = (num: number): string => Number.isFinite(num) ? num.toLocaleString() : '—';

/** Metrics durations are measured in milliseconds. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatDate(dateString: string): string {
  // SQLite CURRENT_TIMESTAMP is UTC but lacks the ISO timezone suffix.
  const serialized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(dateString)
    ? dateString.replace(' ', 'T') + 'Z' : dateString;
  const date = new Date(serialized);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}
