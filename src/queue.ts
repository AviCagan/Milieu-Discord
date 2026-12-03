/**
 * Run tasks one at a time for each key, in the order they were asked for. The bot is a single
 * process, so this is enough to stop two things that arrive together from both acting on the
 * same free slot, seat or name. A task that fails does not hold up the ones behind it.
 */
export function serialQueue(): <T>(key: string, task: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>();
  return <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const run = (tails.get(key) ?? Promise.resolve()).then(task, task);
    tails.set(
      key,
      run.catch(() => undefined),
    );
    return run;
  };
}
