import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { expect, it } from 'vitest';
import { viewerHtml } from '../src/viewer.ts';

it('packages a self-contained viewer with no device token form or direct control endpoint', () => {
  const html = viewerHtml();
  expect(html).not.toContain('<form');
  const scripts = [...html.matchAll(/src="\/desktop-assets\/([\w.-]+)"/g)].map(match => match[1]);
  expect(scripts).toEqual(['viewport.js', 'keyboard.js', 'native.js']);
  for (const name of scripts) {
    const source = readFileSync(new URL('../src/static/' + name, import.meta.url), 'utf8');
    expect(() => new Script(source)).not.toThrow();
    expect(source).not.toContain('/api/v1/');
    for (const [, id] of source.matchAll(/\bel\('([\w-]+)'\)/g)) expect(html).toContain('id="' + id + '"');
  }
});

function trackpad() {
  const source = readFileSync(new URL('../src/static/viewport.js', import.meta.url), 'utf8');
  const noop = () => {};
  const listeners = new Map<string, (e: unknown) => void>();
  const viewport = {
    clientWidth: 600, clientHeight: 400, addEventListener: listeners.set.bind(listeners),
    classList: { toggle: noop, remove: noop }, getBoundingClientRect: () => ({ left: 0, top: 0 }),
  };
  const screen = { width: 1200, height: 800, style: {}, setPointerCapture: noop };
  const cursor = { hidden: true, style: {} };
  const button = () => ({ setAttribute: noop });
  const sent: unknown[] = [];
  const options = {
    viewport, screen, cursor, pan: button(), fit: button(), zoomLevel: {}, zoomIn: {}, zoomOut: {},
    isControlling: () => true, focusInput: noop, sendPointer: (...args: unknown[]) => sent.push(args),
  };
  const api = new Script(source + '\nsetupViewport(options)').runInNewContext({
    options, window: { addEventListener: noop }, ResizeObserver: class { observe() {} },
  });
  api.setControl(true);
  function touch(type: string, clientX: number, clientY: number, pointerId = 1, timeStamp = 10) {
    let stopped = false;
    listeners.get(type)!({ type, clientX, clientY, pointerId, pointerType: 'touch', timeStamp,
      target: screen, preventDefault: noop, stopPropagation: () => { stopped = true; } });
    return stopped;
  }
  return { touch, sent, cursor, api };
}

it('moves relative to the visible pointer and clicks once at its last pixel from a different tap', () => {
  const { touch, cursor, sent, api } = trackpad();
  expect(cursor.hidden).toBe(false);
  touch('pointerdown', 20, 50);
  touch('pointermove', 60, 35);
  touch('pointerup', 60, 35);
  api.refresh();
  touch('pointerdown', 470, 310);
  touch('pointerup', 471, 310);
  expect(touch('click', 471, 310)).toBe(true);
  expect(sent).toEqual([[680, 370, { action: 'move' }], [680, 370, { action: 'click', button: 'left' }]]);
  touch('pointerdown', 10, 390);
  touch('pointerup', 590, 10);
  expect(sent.at(-1)).toEqual([1199, 0, { action: 'move' }]);
});

it('keeps pinch, pan, cancellation and releasing control local', () => {
  const { touch, cursor, sent, api } = trackpad();
  touch('pointerdown', 200, 100);
  touch('pointerdown', 400, 100, 2);
  touch('pointermove', 100, 100);
  touch('pointerup', 400, 100, 2);
  touch('pointermove', 110, 100);
  touch('pointerup', 110, 100);
  touch('pointerdown', 200, 100);
  touch('pointercancel', 200, 100);
  touch('pointerdown', 200, 100);
  touch('pointerup', 200, 100, 1, 650); // A long press is not a tap.
  touch('pointerdown', 200, 100);
  api.setControl(false);
  touch('pointerup', 200, 100);
  expect(cursor.hidden).toBe(true);
  expect(sent).toEqual([]);
});
