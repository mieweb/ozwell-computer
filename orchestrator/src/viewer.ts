// KeyboardEvent.key names understood by Neb. Do not send media keys or
// composition events to an input backend as attempted desktop mutations.
export const viewerKeys = [
  'Enter', 'Tab', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  ...Array.from({ length: 12 }, (_, i) => 'F' + (i + 1)),
];

// Relay presentation from mieweb/ozwell@0d17cfb. No device names, credentials
// or frame data are interpolated into this page.
export function viewerHtml() {
  const assets = '/desktop-assets';
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,interactive-widget=resizes-content">
<title>Neb desktop</title><link rel="stylesheet" href="${assets}/native.css">
</head>
<body data-keys="${viewerKeys.join(' ')}">
<header>
  <div class="brand">
    <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="3"/><path d="M8 21h8m-4-4v4M7 12V8l5 4V8"/></svg>
    Neb
  </div>
  <h1 id="device">Desktop</h1>
  <span id="state">Connecting</span>
  <nav aria-label="Desktop controls">
    <button id="control" disabled aria-pressed="false">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 3 6 17 3-7 7-3Z"/></svg>
      <span>Enable control</span>
    </button>
    <button id="keyboard" aria-controls="keys" aria-expanded="false" title="Keyboard and clipboard" aria-label="Keyboard and clipboard" disabled>
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="1" y="5" width="22" height="14" rx="2"/><path d="M5 9h.1m3.4 0h.1m3.4 0h.1m3.4 0h.1m3.4 0h.1M5 12h.1m3.4 0h.1m3.4 0h.1m3.4 0h.1m3.4 0h.1M8 15h8"/></svg>
      <span>Keyboard</span>
    </button>
    <button id="pause" title="Pause viewing" aria-label="Pause viewing" disabled>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M16 5v14"/></svg>
    </button>
    <button id="fullscreen" title="Full screen" aria-label="Full screen">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5"/></svg>
    </button>
  </nav>
</header>
<main>
  <div id="viewport" hidden>
    <canvas id="screen" tabindex="-1" aria-label="Shared desktop" aria-describedby="status"></canvas>
    <span id="cursor" aria-hidden="true" hidden></span>
  </div>
  <section id="notice">
    <h2 id="title">Connecting to desktop…</h2>
    <p id="message"></p>
    <button id="retry" hidden>Reconnect</button>
  </section>
</main>
<section id="keys" hidden aria-label="Remote keyboard">
  <div class="keyrow" id="keyrow">
    <textarea id="keyboardInput" rows="1" aria-label="Type or paste text from this device" placeholder="Type or paste from this device" autocapitalize="off" autocorrect="off" autocomplete="off" spellcheck="false"></textarea>
    <div class="keygroup" role="group" aria-label="Remote clipboard">
      <span>Remote</span>
      <button id="cut" title="Cut on the remote desktop">Cut</button>
      <button id="copy" title="Copy on the remote desktop">Copy</button>
      <button id="paste" title="Paste on the remote desktop">Paste</button>
    </div>
    <div class="keygroup" role="group" aria-label="Remote keys">
      <button data-key="Tab">Tab</button>
      <button data-key="ArrowLeft" aria-label="Left arrow">←</button>
      <button data-key="ArrowRight" aria-label="Right arrow">→</button>
      <button data-key="ArrowUp" aria-label="Up arrow">↑</button>
      <button data-key="ArrowDown" aria-label="Down arrow">↓</button>
      <button data-key="Backspace" aria-label="Backspace">⌫</button>
      <button data-key="Enter">Enter</button>
    </div>
  </div>
  <div id="review" hidden>
    <label for="textDraft">Review before sending. Line breaks and tabs can submit commands or change fields.</label>
    <span id="keyError" role="alert"></span>
    <textarea id="textDraft" rows="2" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false"></textarea>
    <button id="cancelText">Cancel</button>
    <button id="sendText">Send text</button>
  </div>
</section>
<footer>
  <span id="status" role="status">Checking the desktop session…</span>
  <span id="size"></span>
  <div class="zoom" role="group" aria-label="Desktop zoom">
    <button id="zoomOut" title="Zoom out" aria-label="Zoom out" disabled>−</button>
    <button id="fit" title="Show actual size" aria-label="Show actual size" aria-pressed="false" disabled>
      <span id="zoomLevel">—</span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9h6V3m6 0v6h6M3 15h6v6m6 0v-6h6"/></svg>
    </button>
    <button id="zoomIn" title="Zoom in" aria-label="Zoom in" disabled>+</button>
    <button id="pan" title="Drag to pan" aria-label="Drag to pan" aria-pressed="false" disabled>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 11V5a1.5 1.5 0 0 1 3 0v5-7a1.5 1.5 0 0 1 3 0v7-5a1.5 1.5 0 0 1 3 0v6-3a1.5 1.5 0 0 1 3 0v6a7 7 0 0 1-7 7h-1c-3 0-4-1-6-4l-3-5c-1-2 1-3 3-2l2 2Z"/></svg>
    </button>
  </div>
  <a href="/">Back to computers</a>
</footer>
<script src="${assets}/viewport.js"></script>
<script src="${assets}/keyboard.js"></script>
<script type="module" src="${assets}/native.js"></script>
</body></html>`;
}
