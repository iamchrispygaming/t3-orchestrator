import type { Clock } from '../../src/server/clock.ts';

type Timer = { at: number; fire: () => unknown };
type Waiter = { within: number; resolve: () => void };

// Time moves only when a test calls advance(), which fires every timer it passes.
export class FakeClock implements Clock {
  private current: number;
  private timers = new Set<Timer>();
  private waiters = new Set<Waiter>();

  constructor(start = '2026-01-01T09:00:00.000Z') {
    this.current = Date.parse(start);
  }

  now(): Date {
    return new Date(this.current);
  }

  setTimer(ms: number, fire: () => unknown): () => void {
    const timer = { at: this.current + ms, fire };
    this.timers.add(timer);
    for (const waiter of this.waiters) {
      if (timer.at > this.current + waiter.within) continue;
      this.waiters.delete(waiter);
      waiter.resolve();
    }
    return () => this.timers.delete(timer);
  }

  // Whether any timer will fire within `ms` from now.
  timerDueWithin(ms: number): boolean {
    return [...this.timers].some((t) => t.at <= this.current + ms);
  }

  // Resolves once a timer is set that fires within `ms` from now: the server has
  // reached the point where it waits on the clock. No wall-clock wait.
  untilTimerDueWithin(ms: number): Promise<void> {
    if (this.timerDueWithin(ms)) return Promise.resolve();
    return new Promise((resolve) => this.waiters.add({ within: ms, resolve }));
  }

  // Moves time without firing the timers it passes, as when the event loop runs a due
  // timer late and other work (a finished refresh) gets in first. The next advance fires them.
  lag(ms: number): void {
    this.current += ms;
  }

  // Fires synchronously; the promise settles once whatever the fired timers returned
  // has (a timer that starts async work, like a cleanup, can return its promise).
  advance(ms: number): Promise<void> {
    this.current += ms;
    const fired: unknown[] = [];
    for (;;) {
      const due = [...this.timers].filter((t) => t.at <= this.current).sort((a, b) => a.at - b.at)[0];
      if (!due) return Promise.all(fired).then(() => undefined);
      this.timers.delete(due);
      fired.push(due.fire());
    }
  }
}
