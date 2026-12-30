// The canvas sends desktop shortcuts. The editable field also accepts input
// from on-screen keyboards, dictation, IMEs and the browser's Paste command.
function setupKeyboard({ el, screen, isControlling, backend, send, available, release, batchSize }) {
  const toggle = el('keyboard'), tray = el('keys'), input = el('keyboardInput');
  const review = el('review'), draft = el('textDraft'), error = el('keyError');
  const namedKeys = new Set(document.body.dataset.keys.split(' '));
  const appleClient = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
  let composing = false;

  // Some mobile browsers shrink only the visual viewport when a keyboard
  // opens. Keep the desktop and typing field together above it.
  const visual = window.visualViewport;
  function fitKeyboard() {
    if (!visual) return;
    const limited = !tray.hidden && visual.scale === 1 && visual.height < window.innerHeight;
    document.body.style.height = limited ? visual.height + 'px' : '';
  }
  visual?.addEventListener('resize', fitKeyboard);

  function focus() {
    if (!isControlling()) return;
    const target = tray.hidden ? screen : review.hidden ? input : draft;
    target.focus({ preventScroll: true });
  }
  function clear() {
    composing = false;
    draft.value = input.value = error.textContent = '';
    review.hidden = true;
    el('keyrow').hidden = false;
  }
  function expand(open) {
    clear();
    tray.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    fitKeyboard();
    focus();
  }
  function setControl(on) {
    toggle.disabled = !on;
    expand(false);
  }
  toggle.onclick = () => { if (isControlling()) expand(tray.hidden); };
  el('cancelText').onclick = () => { clear(); focus(); };

  function type(text, confirmed = false) {
    if (!isControlling() || !text) return;
    text = text.replace(/\r\n?/g, '\n');
    // On some backends newline and tab are actual Enter and Tab keystrokes.
    // Keep a paste atomic at admission, and bound each driver call separately.
    const parts = [];
    let problem = '';
    if (text.length > 2048) problem = 'Send up to 2,048 characters at a time.';
    else if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) problem = 'Remove control characters before sending.';
    else {
      let part = '';
      for (const ch of text) {
        if (part.length + ch.length > batchSize) { parts.push(part); part = ''; }
        part += ch;
      }
      parts.push(part);
      if (parts.length > available()) problem = 'Wait for the desktop to catch up, then send again.';
    }
    if (problem || (!confirmed && /[\n\t]/.test(text))) {
      if (tray.hidden) expand(true);
      error.textContent = problem;
      el('keyrow').hidden = true;
      review.hidden = false;
      draft.value = text;
      focus();
      return;
    }
    for (const chunk of parts) send({ action: 'type', text: chunk });
    if (confirmed) { clear(); focus(); }
  }
  el('sendText').onclick = () => type(draft.value, true);
  function paste(e) {
    if (!isControlling() || !review.hidden || !e.clipboardData) return;
    e.preventDefault();
    type(e.clipboardData.getData('text/plain'));
  }
  for (const target of [screen, input]) target.addEventListener('paste', paste);
  const command = () => backend() === 'macos' ? 'super' : 'ctrl';
  for (const [id, key] of [['cut', 'x'], ['copy', 'c'], ['paste', 'v']]) {
    el(id).onclick = () => {
      if (!isControlling()) return;
      send({ action: 'hotkey', keys: [command(), key] });
      focus();
    };
  }
  for (const button of tray.querySelectorAll('[data-key]')) {
    button.onclick = () => {
      if (!isControlling()) return;
      send({ action: 'press', key: button.dataset.key });
      focus();
    };
  }

  document.addEventListener('keydown', e => {
    if (!isControlling()) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      release();
      return;
    }
    if (e.isComposing || composing || e.keyCode === 229) return;
    if (!review.hidden || ![screen, input, document.body].includes(e.target)) return;
    const printable = [...e.key].length === 1 && !/[\x00-\x1f\x7f]/.test(e.key);
    if (!printable && !namedKeys.has(e.key)) return;
    const key = printable ? e.key.toLowerCase() : e.key;
    const shortcut = appleClient ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    // Allow a native paste into the local field. On the canvas, X/C/V all
    // operate on the remote clipboard, including across different platforms.
    if (e.target === input && shortcut && !e.altKey && key === 'v') return;
    if (printable && ((!e.ctrlKey && !e.altKey && !e.metaKey) || e.getModifierState('AltGraph'))) {
      // Let the editable field report the final text via input, including
      // dead keys and composition. The canvas needs explicit key handling.
      if (e.target === input) return;
      e.preventDefault();
      type(e.key);
      return;
    }
    e.preventDefault();
    if (printable && !/^[ -~]$/.test(e.key)) return;
    const mods = shortcut && !e.altKey && ['x', 'c', 'v', 'a', 'z'].includes(key)
      ? [command(), e.shiftKey && 'shift']
      : [e.ctrlKey && 'ctrl', e.altKey && 'alt', e.shiftKey && 'shift', e.metaKey && 'super'];
    const keys = mods.filter(Boolean);
    send(keys.length ? { action: 'hotkey', keys: [...keys, key] } : { action: 'press', key });
  });

  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', e => {
    const active = composing;
    composing = false;
    input.value = '';
    if (active && !tray.hidden && review.hidden) type(e.data);
  });
  input.addEventListener('beforeinput', e => {
    if (tray.hidden || !review.hidden || composing || e.isComposing || !isControlling()) return;
    const key = { deleteContentBackward: 'Backspace', deleteContentForward: 'Delete',
      insertLineBreak: 'Enter', insertParagraph: 'Enter' }[e.inputType];
    // A line break can also arrive as text. Deletion leaves the field empty.
    if (!key || (key === 'Enter' && !e.cancelable)) return;
    if (e.cancelable) e.preventDefault();
    send({ action: 'press', key });
  });
  input.addEventListener('input', e => {
    if (composing || e.isComposing) return;
    const text = input.value;
    input.value = '';
    if (!tray.hidden && review.hidden && e.inputType !== 'insertFromComposition') type(text);
  });
  return { setControl, focus };
}
