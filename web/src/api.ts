// A per-page identity keeps two tabs sharing one login from both driving the desktop.
// crypto.randomUUID requires a secure context, but the local HTTP viewer also works.
export const viewerId = crypto.randomUUID?.() ?? (() => {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  const hex = Array.from(b, n => n.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
})();

// Fastify rejects a JSON content-type without a body, so only label requests that have one.
export const api = <T>(path: string, opts: RequestInit = {}): Promise<T> =>
  fetch(path, { credentials: 'same-origin', ...opts, headers: { 'X-Ozwell-Viewer-Id': viewerId, ...(opts.body != null && { 'content-type': 'application/json' }), ...opts.headers } })
    .then(async (r) => { if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error?.message || r.statusText); return r.json(); });
