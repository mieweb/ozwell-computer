import { emitKeypressEvents, type Key } from 'node:readline';
import type { ReadStream, WriteStream } from 'node:tty';
import { ASSETS, type Asset } from './assets.js';

const labels: Record<Asset, string> = {
  desktop: 'Desktop — screen, mouse/keyboard, clipboard and accessibility',
  shell: 'Shells — commands and terminal sessions as your account',
  files: 'Files — file read/write tools',
};

/** A local owner checklist, with saved choices preserved when setup is revisited. */
export function chooseAssets(initial: Asset[], fileRoot: string, input: ReadStream = process.stdin, output: WriteStream = process.stdout): Promise<Asset[]> {
  if (!input.isTTY || !output.isTTY) throw new Error('Interactive setup needs a terminal. Use neb configure --share desktop,shell,files (or a subset/none) for unattended setup.');
  return new Promise((resolve, reject) => {
    const selected = new Set(initial);
    let cursor = 0, drawn = false;
    const wasRaw = input.isRaw;
    const draw = () => {
      if (drawn) output.write('\x1b[6A\r');
      const rows = [
        'Nebuchadnezzar · Choose what this device shares',
        '↑/↓ move · Space toggle · Enter save · Esc cancel',
        ...ASSETS.map((asset, index) => `${index === cursor ? '›' : ' '} [${selected.has(asset) ? 'x' : ' '}] ${labels[asset]}${asset === 'files' ? ` (${fileRoot})` : ''}`),
        'Shell access has the privileges of your OS account.',
      ];
      const width = Math.max(20, output.columns || 80);
      output.write(rows.map(row => `\x1b[2K${row.length >= width ? row.slice(0, width - 2) + '…' : row}`).join('\n') + '\n');
      drawn = true;
    };
    const cleanup = () => {
      input.off('keypress', keypress);
      input.off('end', ended);
      input.setRawMode(wasRaw ?? false);
      input.pause();
      output.write('\x1b[?25h');
    };
    const ended = () => { cleanup(); reject(new Error('Neb setup cancelled before saving')); };
    const keypress = (_text: string, key: Key = {}) => {
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) { ended(); return; }
      if (key.name === 'return' || key.name === 'enter') { cleanup(); resolve(ASSETS.filter(asset => selected.has(asset))); return; }
      if (key.name === 'up') cursor = (cursor + ASSETS.length - 1) % ASSETS.length;
      else if (key.name === 'down') cursor = (cursor + 1) % ASSETS.length;
      else if (key.name === 'space') {
        const asset = ASSETS[cursor]!;
        if (selected.has(asset)) selected.delete(asset); else selected.add(asset);
      } else return;
      draw();
    };
    emitKeypressEvents(input);
    input.setRawMode(true);
    input.on('keypress', keypress);
    input.once('end', ended);
    output.write('\x1b[?25l');
    draw();
    input.resume();
  });
}
