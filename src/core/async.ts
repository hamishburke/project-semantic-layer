/** Yield to the event loop so long-running work does not block the UI thread. Works in Obsidian (including popout windows) and Node. */
export function yieldToEventLoop(): Promise<void> {
  const g = globalThis as unknown as { window?: { setTimeout(cb: () => void, ms: number): number }; setTimeout(cb: () => void, ms: number): unknown };
  const timer = g.window ?? g;
  return new Promise((resolve) => {
    timer.setTimeout(resolve, 0);
  });
}
