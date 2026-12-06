import { DeviceError } from './device-store.ts';

function sessionCookies(header: string | undefined, cookieName: string): string | undefined {
  // oauth2-proxy splits large sessions into <name>_0, <name>_1, etc.
  const sessionName = new RegExp('^' + cookieName + '(?:_\\d+)?$');
  const cookies = new Map<string, string>();
  for (const field of header?.split(';') ?? []) {
    const pair = field.trim();
    const equals = pair.indexOf('=');
    if (equals < 1) continue;
    const name = pair.slice(0, equals);
    if (!sessionName.test(name)) continue;
    const value = pair.slice(equals + 1);
    if (!value || /[^\x21-\x7e]|[",;\\]/.test(value) || cookies.has(name)) return undefined;
    cookies.set(name, pair);
  }
  return cookies.size ? [...cookies.values()].join('; ') : undefined;
}

function validIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}

export async function readBrowserSession(
  publicOrigin: string, cookieName: string, cookieHeader: string | undefined,
): Promise<{ user: string; displayName: string } | null> {
  try {
    // The configured origin is the only host allowed to receive a session cookie.
    const origin = new URL(publicOrigin);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash
      || !/^[A-Za-z0-9_-]{1,128}$/.test(cookieName)) throw new Error();
    const cookie = sessionCookies(cookieHeader, cookieName);
    if (!cookie) return null;
    const response = await fetch(new URL('/oauth2/userinfo', origin), {
      headers: { accept: 'application/json', cookie },
      redirect: 'error', signal: AbortSignal.timeout(5000), cache: 'no-store',
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return null;
      throw new Error();
    }
    const info = await response.json() as { user?: unknown; preferredUsername?: unknown } | null;
    if (!validIdentity(info?.user)) throw new Error();
    return { user: info.user, displayName: validIdentity(info.preferredUsername) ? info.preferredUsername : info.user };
  } catch {
    // Upstream errors can contain credentials or personal claims.
    throw new DeviceError('target_unavailable', 'The sign-in proxy could not verify the browser session.', 503);
  }
}
