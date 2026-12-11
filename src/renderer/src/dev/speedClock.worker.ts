// Opt-in speed replay producer. It is outside the application's production import graph.
export {};

interface StartClockMessage {
  kind?: 'start';
  streamMs: number;
  helperMs: number;
  appendMs: number;
  streamForMs: number;
  toolUpdateMs?: number;
}

interface StopClockMessage {
  kind: 'stop';
}

type ClockMessage = StartClockMessage | StopClockMessage;

const clock = self as unknown as {
  onmessage: ((event: MessageEvent<ClockMessage>) => void) | null;
  postMessage(value: unknown): void;
};

let timers: ReturnType<typeof setInterval>[] = [];
let endTimer: ReturnType<typeof setTimeout> | null = null;

function clearAll(): void {
  for (const id of timers) clearInterval(id);
  timers = [];
  if (endTimer !== null) {
    clearTimeout(endTimer);
    endTimer = null;
  }
}

clock.onmessage = event => {
  if (event.data.kind === 'stop') {
    clearAll();
    return;
  }
  clearAll();
  let sequence = 0;
  const send = (kind: string) =>
    clock.postMessage({
      kind,
      sequence: ++sequence,
      sentAt: performance.timeOrigin + performance.now(),
    });
  if (event.data.streamMs > 0) {
    const stream = setInterval(() => send('stream'), event.data.streamMs);
    timers.push(stream);
    endTimer = setTimeout(() => {
      clearInterval(stream);
      send('stream-source-end');
    }, event.data.streamForMs);
  } else {
    endTimer = setTimeout(() => {
      send('stream-source-end');
    }, event.data.streamForMs);
  }
  if (event.data.helperMs > 0) {
    timers.push(setInterval(() => send('helper'), event.data.helperMs));
  }
  if (event.data.appendMs > 0) {
    timers.push(setInterval(() => send('append'), event.data.appendMs));
  }
  if (event.data.toolUpdateMs && event.data.toolUpdateMs > 0) {
    timers.push(setInterval(() => send('tool-update'), event.data.toolUpdateMs));
  }
};

clock.postMessage({ kind: 'ready' });
