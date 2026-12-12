/**
 * A burst of uploads can request multiple rebuilds while the first is writing.
 * Coalesce pending work and resolve every caller after the newest pass so an
 * older snapshot can never overwrite a newer one.
 */
export function serializeGeneration<T>(generate: (root: string) => Promise<T>) {
  const active = new Map<string, { running: Promise<T>; dirty: boolean }>();
  return (root: string): Promise<T> => {
    const pending = active.get(root);
    if (pending) {
      pending.dirty = true;
      return pending.running;
    }

    const state = {
      dirty: false,
      running: Promise.resolve().then(async (): Promise<T> => {
        try {
          let result: T;
          do {
            state.dirty = false;
            result = await generate(root);
          } while (state.dirty);
          return result;
        } finally {
          active.delete(root);
        }
      }),
    };
    active.set(root, state);
    return state.running;
  };
}
