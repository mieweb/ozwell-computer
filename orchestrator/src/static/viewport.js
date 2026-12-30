// Only the canvas's presentation changes. Its pixel buffer and the screenshot
// ID used for remote input stay intact while the user navigates the image.
function setupViewport({ viewport, screen, fit, zoomIn, zoomOut, zoomLevel, pan, isControlling, focusInput }) {
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const pointers = new Map();
  let width = 0, height = 0, imageWidth = 0, imageHeight = 0;
  let fitted = 1, scale = 1, left = 0, top = 0;
  let panMode = false, dragging = false, suppressClick = false, safariScale = 0;
  let pinch;
  const minScale = () => Math.min(1, fitted);
  const maxScale = () => Math.max(4, fitted * 5);
  const atFit = () => Math.abs(scale - fitted) < 0.00001;
  const canPan = () => scale > fitted + 0.00001;

  function paint() {
    const edge = (offset, space) => space > 0 ? space / 2 : clamp(offset, space, 0);
    left = edge(left, width - imageWidth * scale);
    top = edge(top, height - imageHeight * scale);
    screen.style.transform = `translate(${left}px, ${top}px) scale(${scale})`;
    zoomLevel.textContent = Math.round(100 * scale) + '%';
    zoomIn.disabled = scale >= maxScale();
    zoomOut.disabled = scale <= minScale();
    fit.disabled = atFit() && fitted === 1;
    fit.title = atFit() ? 'Show actual size' : 'Fit to window';
    fit.setAttribute('aria-label', fit.title);
    fit.setAttribute('aria-pressed', String(!atFit()));
    pan.disabled = !canPan();
    if (pan.disabled) panMode = false;
    pan.setAttribute('aria-pressed', String(panMode));
    viewport.classList.toggle('panning', panMode);
  }

  function draggingState(value) {
    dragging = value;
    viewport.classList.toggle('dragging', value);
    if (value) suppressClick = true;
  }
  function cancelGesture() {
    if (pointers.size) suppressClick = true;
    pointers.clear();
    pinch = undefined;
    safariScale = 0;
    draggingState(false);
  }
  function reset() {
    cancelGesture();
    width = height = imageWidth = imageHeight = 0;
    panMode = false;
    viewport.classList.remove('panning');
    pan.setAttribute('aria-pressed', 'false');
    fit.setAttribute('aria-pressed', 'false');
    fit.disabled = zoomIn.disabled = zoomOut.disabled = pan.disabled = true;
    zoomLevel.textContent = '—';
    screen.style.transform = '';
  }

  function refresh() {
    const w = viewport.clientWidth, h = viewport.clientHeight;
    if (viewport.hidden || !w || !h || !screen.width || !screen.height) return;
    if (w === width && h === height && screen.width === imageWidth && screen.height === imageHeight) return;
    cancelGesture();
    // Keep the same part of a zoomed desktop visible after a resize or rotation.
    const x = width ? (width / 2 - left) / (imageWidth * scale) : 0.5;
    const y = height ? (height / 2 - top) / (imageHeight * scale) : 0.5;
    const wasFit = !width || atFit();
    width = w;
    height = h;
    imageWidth = screen.width;
    imageHeight = screen.height;
    fitted = Math.min(width / imageWidth, height / imageHeight);
    scale = wasFit ? fitted : clamp(scale, minScale(), maxScale());
    left = width / 2 - x * imageWidth * scale;
    top = height / 2 - y * imageHeight * scale;
    paint();
  }

  // Keep the screenshot pixel under the cursor or pinch center stationary,
  // allowing a two-finger gesture to translate and scale at the same time.
  function zoom(value, x = width / 2, y = height / 2, pixelX = (x - left) / scale, pixelY = (y - top) / scale) {
    scale = clamp(value, minScale(), maxScale());
    left = x - pixelX * scale;
    top = y - pixelY * scale;
    paint();
  }
  function pair() {
    const [a, b] = pointers.values();
    return {
      x: (a.x + b.x) / 2, y: (a.y + b.y) / 2,
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    };
  }
  // Fingers move in separate events. Use the starting distance to avoid
  // accumulating scale errors when one of them temporarily hits a zoom limit.
  function startPinch() {
    const { x, y, distance } = pair();
    pinch = { x: (x - left) / scale, y: (y - top) / scale, ratio: scale / distance };
    safariScale = 0;
  }
  function button(action) {
    return () => {
      action();
      if (isControlling()) focusInput?.();
    };
  }
  fit.onclick = button(() => zoom(atFit() ? 1 : fitted));
  zoomIn.onclick = button(() => zoom(scale * 1.25));
  zoomOut.onclick = button(() => zoom(scale / 1.25));
  pan.onclick = button(() => { panMode = !panMode; paint(); });

  const listen = (type, listener) => viewport.addEventListener(type, listener, { capture: true, passive: false });
  function consume(e) {
    e.preventDefault();
    e.stopPropagation();
  }
  function location(e) {
    const rect = viewport.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  listen('wheel', e => {
    if (!width) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? height : 1;
    if (e.ctrlKey) {
      consume(e);
      const { x, y } = location(e);
      // Limit coarse mouse-wheel ticks while keeping trackpad deltas smooth.
      zoom(scale * Math.exp(-clamp(e.deltaY * unit / 120, -0.35, 0.35)), x, y);
    } else if (!isControlling() || panMode || (canPan() && !e.altKey)) {
      consume(e);
      left -= unit * (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX);
      top -= unit * (e.shiftKey && !e.deltaX ? 0 : e.deltaY);
      paint();
    }
  });
  // Safari trackpads deliver GestureEvents instead of Ctrl+wheel. Direct
  // touches already have a more precise centroid from the PointerEvents below.
  listen('gesturestart', e => { consume(e); safariScale = pointers.size < 2 ? scale : 0; });
  listen('gesturechange', e => {
    consume(e);
    if (!safariScale || !(e.scale > 0)) return;
    const { x, y } = location(e);
    if (Number.isFinite(x) && Number.isFinite(y)) zoom(safariScale * e.scale, x, y);
    else zoom(safariScale * e.scale);
  });
  listen('gestureend', e => { consume(e); safariScale = 0; });

  // Cancel the mouse focus change, including one synthesized from a tap.
  // Canceling the first touch's pointerdown would also lose clicks in WebKit.
  listen('mousedown', e => { if (isControlling()) e.preventDefault(); });
  listen('pointerdown', e => {
    if (!width) return;
    if (!pointers.size) suppressClick = false;
    const touch = e.pointerType === 'touch';
    const hand = panMode || e.button === 1 || !isControlling();
    if (!touch && !hand) return;
    if (hand || pointers.size) consume(e);
    else e.stopPropagation();
    const { x, y } = location(e);
    pointers.set(e.pointerId, { x, y, startX: x, startY: y });
    e.target.setPointerCapture(e.pointerId);
    if (pointers.size === 2) startPinch();
    if (hand || pointers.size > 1) draggingState(true);
  });
  listen('pointermove', e => {
    const point = pointers.get(e.pointerId);
    if (!point) {
      if (panMode || dragging) consume(e);
      return;
    }
    const { x, y } = location(e);
    if (!dragging && Math.hypot(x - point.startX, y - point.startY) < 6) {
      e.stopPropagation();
      return;
    }
    consume(e);
    draggingState(true);
    const dx = x - point.x, dy = y - point.y;
    point.x = x;
    point.y = y;
    if (pinch) {
      const center = pair();
      zoom(pinch.ratio * center.distance, center.x, center.y, pinch.x, pinch.y);
    } else {
      left += dx;
      top += dy;
      paint();
    }
  });
  function end(e) {
    if (!pointers.delete(e.pointerId)) return;
    if (e.type !== 'pointerup') suppressClick = true;
    if (pointers.size >= 2) startPinch();
    else pinch = undefined;
    if (!pointers.size) draggingState(false);
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) listen(type, end);
  for (const type of ['click', 'auxclick', 'contextmenu']) listen(type, e => {
    if (panMode || suppressClick) consume(e);
  });
  window.addEventListener('blur', cancelGesture);
  new ResizeObserver(refresh).observe(viewport);
  reset();
  return { refresh, reset, isPanning: () => panMode || dragging };
}
