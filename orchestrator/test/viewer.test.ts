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
