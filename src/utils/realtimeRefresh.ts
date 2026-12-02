export function createRealtimeRefresh(
  load: () => Promise<void>,
  onError: (error: unknown) => void,
  delay: number
) {
  let stopped = false;
  let running = false;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const refetch = () => {
    if (stopped) return;
    pending = true;
    if (!running && !timer) timer = setTimeout(run, delay);
  };

  const run = async () => {
    timer = null;
    if (stopped) return;
    running = true;
    pending = false;
    try {
      await load();
    } catch (error) {
      if (!stopped) onError(error);
    } finally {
      running = false;
      if (pending && !stopped) refetch();
    }
  };

  return {
    start: () => { void run(); },
    refetch,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
