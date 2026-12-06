import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readBrowserSession } from '../src/browser-session.ts';

const origin = 'https://orchestrator.example';
const cookieName = '__Host-session';
const read = (cookies?: string) => readBrowserSession(origin, cookieName, cookies);
const fetchSession = vi.fn<typeof fetch>();

describe('proxy browser sessions', () => {
  beforeEach(() => {
    fetchSession.mockReset();
    vi.stubGlobal('fetch', fetchSession);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('verifies only the named session chunks at the configured HTTPS origin', async () => {
    fetchSession.mockResolvedValue(Response.json({ user: 'sub-47', preferredUsername: 'alice', email: 'private' }));
    const session = await read('other=private; __Host-session_0=aa==; __Host-session_csrf=private; __Host-session_1=bb; __Host-session_1_more=private');
    expect(session).toEqual({ user: 'sub-47', displayName: 'alice' });
    const [url, options] = fetchSession.mock.calls[0]!;
    expect(String(url)).toBe(origin + '/oauth2/userinfo');
    expect(Object.fromEntries(new Headers(options?.headers))).toEqual({
      accept: 'application/json', cookie: '__Host-session_0=aa==; __Host-session_1=bb',
    });
    expect(options).toMatchObject({ redirect: 'error', cache: 'no-store', signal: expect.any(AbortSignal) });
  });

  it('uses the stable subject for display if the proxy only supplies a user id', async () => {
    fetchSession.mockResolvedValue(Response.json({ user: 'sub-47' }));
    expect(await read('__Host-session=session')).toEqual({ user: 'sub-47', displayName: 'sub-47' });
  });

  it.each([undefined, '__Host-session_csrf=secret', '__Host-session=', '__Host-session=a; __Host-session=b', '__Host-session=x,other=y'])(
    'skips absent, ambiguous or malformed session cookies', async cookie => {
      expect(await read(cookie)).toBeNull();
      expect(fetchSession).not.toHaveBeenCalled();
    },
  );

  it.each([401, 403])('treats proxy HTTP %s as a rejected session', async status => {
    fetchSession.mockResolvedValue(new Response(null, { status }));
    expect(await read('__Host-session=session')).toBeNull();
  });

  it.each([
    () => Promise.resolve(Response.json({ user: '   ', preferredUsername: 'alice' })),
    () => Promise.resolve(new Response('sign in', { status: 200 })),
    () => Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } })),
    () => Promise.resolve(new Response('sensitive upstream detail', { status: 503 })),
    () => Promise.reject(new Error('sensitive upstream detail')),
  ])('fails closed on invalid or unavailable proxy responses without revealing their contents', async reply => {
    fetchSession.mockImplementation(reply);
    await expect(read('__Host-session=session')).rejects.toMatchObject({
      reason: 'target_unavailable', statusCode: 503, message: 'The sign-in proxy could not verify the browser session.',
    });
  });

  it.each([
    ['http://orchestrator.example', cookieName],
    ['https://user:password@orchestrator.example', cookieName],
    [origin + '/other', cookieName],
    [origin, '.*'],
  ])('rejects invalid origin or cookie configuration before sending a request', async (url, name) => {
    await expect(readBrowserSession(url, name, '__Host-session=secret')).rejects.toMatchObject({ statusCode: 503 });
    expect(fetchSession).not.toHaveBeenCalled();
  });
});
