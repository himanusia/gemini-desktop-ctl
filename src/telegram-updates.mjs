/**
 * Telegram allows one getUpdates caller per bot. Whoever holds the local bus port
 * (tg-switchboard, gemini-tg-bridge, or a lone --tg-confirm) is that caller and
 * publishes every button tap there as a server-sent event. Everyone else listens.
 */
import http from 'node:http';

const BUS_URL = new URL(process.env.TG_SWITCHBOARD_URL || 'http://127.0.0.1:18790');
const ALLOWED_UPDATES = ['message', 'callback_query'];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function tgApi(token, method, body = {}) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

/** Becomes the one poller for this machine. Resolves null when another process already is. */
export function claimUpdates(token) {
  const listeners = new Set();
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || !req.url.startsWith('/events')) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('event: connected\ndata: {"ok":true}\n\n');
    listeners.add(res);
    req.on('close', () => listeners.delete(res));
  });
  const bus = {
    async poll({ offset = 0, timeout = 20 } = {}) {
      const resp = await tgApi(token, 'getUpdates', { offset, timeout, allowed_updates: ALLOWED_UPDATES });
      for (const { callback_query: cb } of resp.result || []) {
        if (!cb) continue;
        const data = JSON.stringify({ id: cb.id, data: cb.data, from: cb.from });
        for (const res of listeners) res.write(`event: callback_query\ndata: ${data}\n\n`);
      }
      return resp;
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
  return new Promise((resolve, reject) => {
    server.on('error', (e) => (e.code === 'EADDRINUSE' ? resolve(null) : reject(e)));
    server.listen(Number(BUS_URL.port), BUS_URL.hostname, () => resolve(bus));
  });
}

async function* tapsFromBus(signal, onReady) {
  const res = await fetch(new URL('/events', BUS_URL), { signal });
  if (!res.ok) throw new Error(`${BUS_URL} answered ${res.status}`);
  let buffer = '';
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (frame.startsWith('event: connected')) await onReady();
      const data = frame.startsWith('event: callback_query') && frame.match(/^data: (.*)$/m);
      if (data) yield JSON.parse(data[1]);
    }
  }
}

/**
 * Resolves the first button tap whose callback data is in `wanted`, or null on timeout.
 * `onReady` runs once, as soon as a tap can no longer be missed.
 */
export async function waitForTap(wanted, { token, timeoutMs, onReady }) {
  const signal = AbortSignal.timeout(timeoutMs);
  let ready = null;
  const markReady = () => (ready ??= Promise.resolve(onReady()));

  while (!signal.aborted) {
    const bus = token ? await claimUpdates(token) : null;
    try {
      if (bus) {
        await markReady();
        let offset = 0;
        while (!signal.aborted) {
          const resp = await bus.poll({ offset, timeout: 5 });
          if (!resp.ok) throw new Error(resp.description);
          const taps = resp.result.map((u) => u.callback_query).filter(Boolean);
          const hit = taps.find((cb) => wanted.includes(cb.data));
          if (hit) return hit;
          offset = Math.max(offset, ...resp.result.map((u) => u.update_id + 1));
        }
      } else {
        for await (const tap of tapsFromBus(signal, markReady)) {
          if (wanted.includes(tap.data)) return tap;
        }
      }
    } catch (e) {
      if (e.fatal) throw e;
    } finally {
      bus?.close();
    }
    if (!signal.aborted) await sleep(300);
  }
  return null;
}
