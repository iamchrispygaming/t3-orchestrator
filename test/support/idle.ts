import { createHook } from 'node:async_hooks';

// Real I/O the in-process server can start: git child processes and their pipes,
// and file-system requests. Fakes (GitHub, Agents, the clock) answer in plain JS.
const io = /^(PROCESSWRAP|PIPEWRAP|PIPECONNECTWRAP|SHUTDOWNWRAP|WRITEWRAP|FSREQCALLBACK|FSREQPROMISE|FILEHANDLE|FILEHANDLECLOSEREQ)$/;
const inFlight = new Map<number, string>();
let started = 0;

createHook({
  init(id, type) {
    if (!io.test(type)) return;
    inFlight.set(id, type);
    started++;
  },
  destroy(id) {
    inFlight.delete(id);
  },
}).enable();

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

// Turns of the event loop with no real I/O in flight or started before the server
// counts as idle: enough for any chain of fakes that answer at once.
const QUIET_TURNS = 20;

// Waits until the server has finished whatever it started: no git process or file
// request is still in flight, and nothing new began for QUIET_TURNS turns. It has
// no wall-clock deadline, so slow git under load only makes it take longer; work
// parked on a held fake (a deferred Run, a held GitHub read) does not keep it busy.
export async function untilIdle(): Promise<void> {
  let quiet = 0;
  while (quiet < QUIET_TURNS) {
    const before = started;
    await turn();
    quiet = inFlight.size === 0 && started === before ? quiet + 1 : 0;
  }
}

// Waits for `condition`, letting the server work in between. Fails once the server
// is idle and the condition still does not hold, since nothing more can change it.
export async function untilTrue(condition: () => boolean | Promise<boolean>, what = 'the condition'): Promise<void> {
  for (;;) {
    if (await condition()) return;
    const before = started;
    await untilIdle();
    if (started === before && !(await condition())) throw new Error(`The server went idle before ${what} held`);
  }
}
