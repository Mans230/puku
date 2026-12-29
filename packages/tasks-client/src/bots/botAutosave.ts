/**
 * Saves a settings form as it changes. One save runs at a time; a change made
 * meanwhile saves after it. A value equal to the last saved one sends nothing,
 * and a failed save is retried with the next change.
 */
export function createAutosave<T>(
  initial: T | null,
  initialWrite: (value: T) => Promise<void>,
  serverSnapshot?: object,
) {
  const keyOf = (value: T) => JSON.stringify(value);
  let saved = initial === null ? null : keyOf(initial);
  let latest = initial;
  let write = initialWrite;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let again = false;
  let stopped = false;
  let inFlight: Promise<void> = Promise.resolve();
  const run = async (): Promise<void> => {
    timer = undefined;
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    const value = latest;
    if (value === null || keyOf(value) === saved) return;
    running = true;
    try {
      const writing = write(value);
      inFlight = writing.then(
        () => undefined,
        () => undefined,
      );
      await writing;
      saved = keyOf(value);
    } catch {
      // `write` reports the failure; the next change tries again.
    } finally {
      running = false;
    }
    if (again) {
      again = false;
      await run();
    }
  };
  return {
    /** A server refresh can acknowledge an earlier draft while a later edit is still in flight. */
    isSaving() {
      return running;
    },
    /** The current form, or null while it is invalid. */
    update(value: T | null, nextWrite: (value: T) => Promise<void>, snapshot?: object) {
      // The same text can be a new edit after another device changed the bot. The
      // field filter in the writer still skips a refresh with no local changes.
      if (snapshot !== serverSnapshot) {
        serverSnapshot = snapshot;
        saved = null;
      }
      latest = value;
      write = nextWrite;
    },
    schedule(delayMs: number) {
      clearTimeout(timer);
      timer = setTimeout(() => void run(), delayMs);
    },
    /** Saves an unsaved change now, such as when the form closes, also after a failed save. */
    flush() {
      clearTimeout(timer);
      return run();
    },
    /** Saves the current form now; false while it is invalid or its save failed. */
    async save() {
      clearTimeout(timer);
      timer = undefined;
      while (running) await inFlight;
      await run();
      return latest !== null && keyOf(latest) === saved;
    },
    /** Sends nothing more; resolves once a save already sent has settled. */
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
      return inFlight;
    },
    resume() {
      stopped = false;
    },
  };
}
