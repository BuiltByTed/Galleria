import { API_URL } from '../../../../config';

export interface OptimizationUpdate {
  jobId: string;
  album: string;
  filename: string;
  state: string;
  progress: number;
  title?: string;
  message?: string;
  error?: string;
}

export type WatchJob = (
  jobId: string,
  onUpdate: (update: OptimizationUpdate) => void,
  onDisconnect: () => void
) => void;

/** Share one stream across a batch, keyed by server job ID, never by display name. */
export function createOptimizationStreamHandlers() {
  let source: EventSource | null = null;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Map<string, { update: (job: OptimizationUpdate) => void; disconnect: () => void }>();
  // An update on an open stream can win the race with a parallel upload response.
  const early = new Map<string, OptimizationUpdate>();

  function close() {
    clearTimeout(timeout);
    timeout = undefined;
    source?.close();
    source = null;
    early.clear();
    listeners.clear();
  }

  function fail() {
    const pending = Array.from(listeners.values());
    close();
    pending.forEach(listener => listener.disconnect());
  }

  function receive(job: OptimizationUpdate) {
    if (!job || typeof job.jobId !== 'string' || !source) return;
    const listener = listeners.get(job.jobId);
    if (!listener) {
      if (early.size >= 256) early.delete(early.keys().next().value!);
      early.set(job.jobId, job);
      return;
    }
    listener.update(job);
    if (job.state === 'complete' || job.state === 'error') {
      listeners.delete(job.jobId);
      if (!listeners.size) close();
    }
  }

  const watchJob: WatchJob = (jobId, update, disconnect) => {
    listeners.set(jobId, { update, disconnect });
    const buffered = early.get(jobId);
    if (buffered) {
      early.delete(jobId);
      receive(buffered);
      return;
    }
    if (source) return;
    try {
      const stream = new EventSource(`${API_URL}/api/optimization-stream`, { withCredentials: true });
      source = stream;
      // Only jobs already accepted when connecting must exist in this snapshot.
      let expected = new Set(listeners.keys());
      timeout = setTimeout(fail, 60000);
      stream.onopen = () => {
        if (source !== stream) return;
        clearTimeout(timeout);
        timeout = undefined;
      };
      stream.onmessage = event => {
        if (source !== stream) return;
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'initial-state' && Array.isArray(data.jobs)) {
            for (const job of data.jobs) {
              expected.delete(job.jobId);
              receive(job);
            }
            // A restarted server can have lost the in-memory queue. Do not wait
            // forever, or blindly re-upload originals it may have processed.
            for (const jobId of expected) {
              listeners.get(jobId)?.disconnect();
              listeners.delete(jobId);
            }
            if (!listeners.size) close();
          } else if (data.type === 'optimization-update') {
            receive(data);
          }
        } catch {
          fail();
        }
      };
      stream.onerror = () => {
        if (source !== stream) return;
        // Leave transient errors to EventSource's native reconnect. A new
        // initial-state snapshot replays completions missed while offline.
        expected = new Set(listeners.keys());
        if (stream.readyState === EventSource.CLOSED) fail();
        else timeout ??= setTimeout(fail, 60000);
      };
    } catch {
      fail();
    }
  };

  return { watchJob, close };
}
