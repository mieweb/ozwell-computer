const el = id => document.getElementById(id);
const screen = el('screen');
const ctx = screen.getContext('2d', { alpha: false });
const control = el('control');
const pause = el('pause');
const retry = el('retry');
// Allow time for a per-character native typing delay within the relay deadline.
const textBatch = 128;
const maxPending = 24;
let session;
let releasing;
let controlling = false;
let touchControl = navigator.maxTouchPoints > 0;
const keyboard = setupKeyboard({
  el, screen, isControlling: () => controlling, backend: () => session?.backend,
  batchSize: textBatch, available: () => maxPending - session.queue.length,
  send: event => enqueue('keyboard', event),
  release: releaseControl,
});
const viewport = setupViewport({
  viewport: el('viewport'), screen, cursor: el('cursor'), fit: el('fit'), zoomIn: el('zoomIn'), zoomOut: el('zoomOut'),
  sendPointer,
  zoomLevel: el('zoomLevel'), pan: el('pan'), isControlling: () => controlling, focusInput: keyboard.focus,
});

// Leave a delivery margin beyond the peer's 28-second request deadline.
async function relay(action, body, { keepalive = false } = {}) {
  const response = await fetch(location.pathname + '/' + action, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    redirect: 'error', keepalive, signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    const error = new Error(detail?.error?.message || `Desktop request failed (${response.status}).`);
    error.unauthorized = response.status === 401;
    throw error;
  }
  return response;
}

function setControl(on) {
  controlling = on;
  if (session) session.queue.length = 0;
  document.body.classList.toggle('controlling', on);
  control.setAttribute('aria-pressed', String(on));
  control.querySelector('span').textContent = on ? 'Release control' : session?.canControl === false ? 'View only' : 'Enable control';
  const touch = on && touchControl;
  el('status').textContent = touch ? 'Drag to move the pointer. Tap to click there. Pinch to zoom.' :
    on ? 'Open Keyboard to paste. Pinch to zoom. Esc to release.' :
    session?.canControl ? 'Viewing only. Enable control to use your mouse and keyboard.' : 'View only';
  keyboard.setControl(on);
  viewport.setControl(touch);
}

function releaseControl() {
  setControl(false);
  // A stray Space or Enter must not re-enable input after release.
  screen.focus({ preventScroll: true });
}

function release(s) {
  if (!s.opening) return;
  // A tab can be hidden before open returns its handle. Resume must wait for
  // that reservation too. Allow time for renewal, an operation and teardown.
  releasing = s.opening.then(({ viewer }) =>
    relay('release', { viewer }, { keepalive: true })).catch(() => {});
}

// Never leave a stale desktop visible, or dispatch queued keys into a new login.
function stop(error) {
  const s = session;
  if (!s) return;
  clearTimeout(s.timer);
  setControl(false);
  session = undefined;
  release(s);
  screen.width = screen.height = 0;
  el('viewport').hidden = true;
  document.body.classList.remove('live');
  viewport.reset();
  control.disabled = pause.disabled = true;
  el('size').textContent = '';
  el('notice').hidden = false;
  const signIn = error?.unauthorized;
  el('state').textContent = error ? 'Offline' : 'Paused';
  el('title').textContent = signIn ? 'Sign in to view the desktop' : error ? 'Desktop unavailable' : 'Viewing paused';
  el('message').textContent = signIn ? 'Return to your computers and sign in again.' :
    error?.message || 'Resume to see the latest screen.';
  el('status').textContent = error ? 'Disconnected' : 'Screen hidden';
  retry.hidden = Boolean(signIn);
  retry.textContent = error ? 'Reconnect' : 'Resume viewing';
}

async function start() {
  if (session || document.hidden) return;
  const s = session = { queue: [], sequence: 0, lastFrame: 0, busy: false };
  retry.hidden = true;
  el('title').textContent = 'Connecting to desktop…';
  el('message').textContent = '';
  el('state').textContent = 'Connecting';
  try {
    await releasing;
    if (s !== session) return;
    s.opening = relay('open', {}).then(response => response.json());
    const opened = await s.opening;
    if (s !== session) return;
    s.viewer = opened.viewer;
    s.canControl = opened.control;
    s.backend = opened.backend;
    el('device').textContent = opened.name;
    document.title = el('device').textContent + ' · Neb';
    setControl(false);
    await pump(s);
  } catch (error) { if (session === s) stop(error); }
}

async function capture(s) {
  const response = await relay('frame', { viewer: s.viewer });
  const id = response.headers.get('x-screenshot-id');
  if (!id) throw new Error('The device did not provide desktop coordinates.');
  const frame = await createImageBitmap(await response.blob());
  try {
    if (session !== s) return;
    const resized = screen.width !== frame.width || screen.height !== frame.height;
    if (resized) {
      screen.width = frame.width;
      screen.height = frame.height;
      el('size').textContent = `${frame.width} × ${frame.height}`;
    }
    ctx.drawImage(frame, 0, 0);
    s.image = id;
    if (!s.lastFrame) {
      el('notice').hidden = true;
      el('viewport').hidden = false;
      document.body.classList.add('live');
      el('state').textContent = 'Live';
      control.disabled = !s.canControl;
      pause.disabled = false;
    }
    if (!s.lastFrame || resized) viewport.refresh();
    s.lastFrame = performance.now();
  } finally { frame.close(); }
}

// The device broker admits a single operation at a time. Keep frames and input
// serialized, coalesce pointer moves and never retry an uncertain mutation.
async function pump(s) {
  if (s !== session || s.busy) return;
  clearTimeout(s.timer);
  s.busy = true;
  const start = performance.now();
  try {
    // Clicks can arrive while a capture is in flight. Allow one newer frame
    // for responsiveness, then drain events tied to the previous frame before
    // another capture can push their coordinates out of the relay's history.
    const previousFramePending = s.queue.some(({ kind, event }) =>
      kind === 'pointer' && event.screenshot_id !== s.image);
    if (s.queue.length && (start - s.lastFrame < 400 || previousFramePending)) {
      const { kind, event } = s.queue.shift();
      await relay('input', { viewer: s.viewer, sequence: ++s.sequence, kind, event });
    } else await capture(s);
  } catch (error) {
    if (session === s) stop(error);
    return;
  } finally { s.busy = false; }
  if (session === s) {
    const delay = s.queue.length ? 0 : Math.max(0, (controlling ? 120 : 350) - (performance.now() - start));
    s.timer = setTimeout(() => pump(s), delay);
  }
}

function enqueue(kind, event) {
  if (!controlling || !session?.image || document.hidden) return;
  const queue = session.queue;
  const last = queue.at(-1)?.event;
  if (last?.action === 'move') queue.pop();
  if (event.action === 'type' && last?.action === 'type' && last.text.length + event.text.length <= textBatch) last.text += event.text;
  else if (event.action === 'scroll' && last?.action === 'scroll' &&
           last.screenshot_id === event.screenshot_id && last.x === event.x && last.y === event.y) {
    last.dx = clamp(last.dx + event.dx, -20, 20);
    last.dy = clamp(last.dy + event.dy, -20, 20);
  } else queue.push({ kind, event });
  if (queue.length > maxPending) { stop(new Error('Input fell behind. Check the desktop before continuing.')); return; }
  void pump(session);
}

const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
function pointer(e, event) {
  if (!controlling) return;
  const box = screen.getBoundingClientRect();
  const x = clamp(Math.floor((e.clientX - box.left) * screen.width / box.width), 0, screen.width - 1);
  const y = clamp(Math.floor((e.clientY - box.top) * screen.height / box.height), 0, screen.height - 1);
  viewport.mouse(x, y);
  sendPointer(x, y, event);
}
function sendPointer(x, y, event) {
  enqueue('pointer', { ...event, x, y, space: 'screenshot', screenshot_id: session.image });
}

screen.addEventListener('click', e => {
  if (!controlling) return;
  keyboard.focus();
  pointer(e, { action: 'click', button: 'left' });
});
screen.addEventListener('contextmenu', e => {
  if (!controlling) return;
  e.preventDefault();
  pointer(e, { action: 'click', button: 'right' });
});
screen.addEventListener('pointermove', e => {
  if (!controlling || e.buttons || e.pointerType !== 'mouse' || performance.now() - (session.moved || 0) < 75) return;
  session.moved = performance.now();
  pointer(e, { action: 'move' });
});
screen.addEventListener('wheel', e => {
  if (!controlling) return;
  e.preventDefault();
  const lines = delta => Math.sign(delta) * clamp(Math.round(Math.abs(delta) / (e.deltaMode ? 1 : 45)), 1, 20);
  pointer(e, { action: 'scroll', dx: lines(e.deltaX), dy: lines(e.deltaY) });
}, { passive: false });
control.onpointerdown = e => { touchControl = e.pointerType === 'touch'; };
control.onclick = () => controlling ? releaseControl() : setControl(true);
pause.onclick = () => stop();
retry.onclick = start;
function label(button, value) { button.title = value; button.setAttribute('aria-label', value); }
const full = el('fullscreen');
full.hidden = !document.fullscreenEnabled;
full.onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch { el('status').textContent = 'Full screen is unavailable in this browser.'; }
};
document.addEventListener('fullscreenchange', () => {
  label(full, document.fullscreenElement ? 'Exit full screen' : 'Full screen');
  if (controlling) keyboard.focus();
});
window.addEventListener('blur', () => { if (controlling) setControl(false); });
window.addEventListener('pagehide', () => stop());
document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
// A tab opened in the background has never shown a frame. Subsequent hides
// require an explicit Resume so returning to a tab can't restart sharing.
if (document.hidden) document.addEventListener('visibilitychange', start, { once: true });
else void start();
