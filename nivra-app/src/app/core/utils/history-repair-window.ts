/** One short recovery cycle for the visible conversation, regardless of gap count. */
export function historyRepairWindow(
  current: () => boolean, retry: () => void, exhausted: () => void,
): () => void {
  const steps = [2000, 4000, 9000, 3000];
  let timer: number | undefined;
  let cancelled = false;
  function schedule(index: number): void {
    timer = window.setTimeout(() => {
      if (cancelled || !current()) return;
      // Keep the final lookup silent while its result is being reconciled.
      if (index === steps.length - 1) { exhausted(); return; }
      retry();
      if (!cancelled) schedule(index + 1);
    }, steps[index]);
  }
  schedule(0);
  return () => { cancelled = true; if (timer !== undefined) window.clearTimeout(timer); };
}
