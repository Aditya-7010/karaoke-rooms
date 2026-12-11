// Socket + server clock estimation (NTP-style, keeps the lowest-RTT sample).
export const socket = io({ transports: ['websocket', 'polling'], reconnectionDelayMax: 3000 });

export const emit = (ev, data) =>
  new Promise((res) => socket.timeout(8000).emit(ev, data, (err, r) => res(err ? { ok: false, error: 'Server timed out' } : r)));

let offset = 0;
export const serverNow = () => Date.now() + offset;

async function sample() {
  const t0 = performance.now(), wall = Date.now();
  const st = await new Promise((res) => socket.timeout(2500).emit('time', (err, v) => res(err ? null : v)));
  if (st == null) return null;
  const rtt = performance.now() - t0;
  return { rtt, offset: st - (wall + rtt / 2) };
}

export async function syncClock(n = 7) {
  let best = null;
  for (let i = 0; i < n; i++) {
    const s = await sample();
    if (s && (!best || s.rtt < best.rtt)) best = s;
    await new Promise((r) => setTimeout(r, 90));
  }
  if (best) offset = best.offset;
  return best?.rtt ?? null;
}

let timer = null;
export function startClockSync() {
  clearInterval(timer);
  syncClock();
  timer = setInterval(() => !document.hidden && syncClock(4), 25000);
}
