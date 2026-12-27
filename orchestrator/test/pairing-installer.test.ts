import { execFileSync } from 'node:child_process';
import { text } from 'node:stream/consumers';
import { describe, expect, it } from 'vitest';
import { cliBootstrap, pairingLink } from '../src/pairing-installer.ts';

const origin = 'https://orchestrator.test:8443';
const token = 'k'.repeat(43);

describe('optional terminal setup', () => {
  it('retrieves the matching CLI archive and opens the owner’s terminal for the sharing checklist', async () => {
    const link = pairingLink(origin, token);
    const download = cliBootstrap(link);
    const script = await text(download.stream());
    expect(download.filename).toBe('connect-neb.sh');
    expect(download.length).toBe(Buffer.byteLength(script));
    expect(script).toContain('url = "' + link + '/neb.tgz"');
    expect(script).toContain('setup_neb </dev/tty');
    expect(script).toContain('umask 077');
    expect(script).toContain('--pairing-link-file ./pairing.txt');
    if (process.platform !== 'win32') execFileSync('sh', ['-n'], { input: script });
  });

  it.each([
    ['https://example.test/other', token], ['https://example.test?x=1', token], ['http://insecure.test', token],
    ['https://user@example.test', token], ["https://a'hi.test", token], ['https://a&whoami.test', token],
    [origin, 'short'], [origin, token + '\n'], [origin, token.slice(1) + "'"],
  ])('rejects unexpected origins or pairing data', (badOrigin, badToken) => {
    expect(() => pairingLink(badOrigin, badToken)).toThrow();
  });

  it('permits local development over loopback', () => {
    expect(pairingLink('http://[::1]:8080', token)).toBe('http://[::1]:8080/pair/' + token);
  });
});
