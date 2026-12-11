/**
 * The kitchen dashboard's live channel (GET /vendor/events, server-sent
 * events). Kept in memory, like the rate limits: one server only.
 *
 * Events only say WHAT changed ({ type: 'ticket', order_ids } or
 * { type: 'notification' }); screens then re-read what they show through the
 * normal endpoints, so every permission check still applies. Changes are
 * merged for MERGE_MS so a burst of updates sends one event.
 */
const MERGE_MS = 300;
const HEARTBEAT_MS = 25_000;

const subscribers = new Map(); // vendor id → Set of responses
const pending = new Map(); // `${vendor}|${type}` → { timer, ids }

const hasSubscribers = (vendorId) => Boolean(vendorId) && (subscribers.get(String(vendorId))?.size ?? 0) > 0;
const anySubscribers = () => subscribers.size > 0;

function send(res, type, data) {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data, at: new Date().toISOString() })}\n\n`);
}

/** Tell every open dashboard of this kitchen that something changed. */
function publish(vendorId, type, { orderId = null } = {}) {
  if (!hasSubscribers(vendorId)) return;
  const key = `${vendorId}|${type}`;
  let entry = pending.get(key);
  if (!entry) {
    entry = { ids: new Set() };
    entry.timer = setTimeout(() => {
      pending.delete(key);
      const set = subscribers.get(String(vendorId));
      if (!set) return;
      const data = type === 'ticket' ? { order_ids: [...entry.ids] } : {};
      for (const res of set) send(res, type, data);
    }, MERGE_MS);
    entry.timer.unref?.();
    pending.set(key, entry);
  }
  if (orderId) entry.ids.add(String(orderId));
}

/** GET /vendor/events: keeps the response open and streams this kitchen's events. */
function subscribe(req, res, vendorId) {
  const key = String(vendorId);
  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Proxies (nginx) must not hold the stream back.
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
  res.write('retry: 5000\n\n');
  send(res, 'hello', {});
  if (!subscribers.has(key)) subscribers.set(key, new Set());
  subscribers.get(key).add(res);
  const beat = setInterval(() => res.write(': keep-alive\n\n'), HEARTBEAT_MS);
  beat.unref?.();
  req.on('close', () => {
    clearInterval(beat);
    const set = subscribers.get(key);
    set?.delete(res);
    if (set && !set.size) subscribers.delete(key);
  });
}

module.exports = { publish, subscribe, hasSubscribers, anySubscribers };
