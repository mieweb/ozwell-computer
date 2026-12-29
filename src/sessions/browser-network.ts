import { lookup } from 'node:dns/promises';
import { createServer, request } from 'node:http';
import { connect, type Socket } from 'node:net';
import ipaddr from 'ipaddr.js';
import { ApiError } from '../errors.js';

const SOCKET_IDLE_MS = 60_000;

export function browserUrl(value: unknown): URL {
  const url = typeof value === 'string' && value.length <= 8192 ? URL.parse(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new ApiError('invalid_request', 'A browser URL must use HTTP or HTTPS without credentials.');
  return url;
}

/** Resolve at connection time and use that exact IP. Filtering only the initial navigation
 * misses redirects, subresources and DNS changes between validation and the connection. */
export async function publicAddress(host: string): Promise<string> {
  const { address } = await lookup(host.replace(/^\[|\]$/g, ''), { order: 'ipv4first' });
  const ip = ipaddr.process(address);
  if (ip.range() !== 'unicast' || (ip.kind() === 'ipv6' && !ip.match(ipaddr.parse('2000::'), 3)))
    throw new ApiError('permission_denied', 'Private and local addresses are unavailable in browser sessions.');
  return address;
}

/** A loopback-only egress proxy. Chromium uses CONNECT for TLS, so the site still
 * authenticates to Chromium directly. Never log URLs, headers, or cookie values. */
export class BrowserNetwork {
  private sockets = new Set<Socket>();
  private server = createServer(async (req, res) => {
    try {
      const url = browserUrl(req.url);
      if (url.protocol !== 'http:') throw new Error();
      const hostname = await this.resolve(url.hostname);
      if (req.destroyed || !this.server.listening) return res.destroy();
      const headers: typeof req.headers = { ...req.headers, host: url.host };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const out = request({
        method: req.method, hostname, port: url.port || 80, path: url.pathname + url.search,
        headers, agent: false,
      }, (reply) => {
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.on('error', () => res.destroy()).pipe(res);
      });
      out.setTimeout(SOCKET_IDLE_MS, () => out.destroy());
      res.on('close', () => out.destroy());
      out.on('error', () => res.destroy());
      req.pipe(out);
    } catch { res.destroy(); }
  });

  constructor(private readonly resolve = publicAddress) {}

  async start() {
    this.server.maxConnections = 96;
    this.server.on('connection', (client) => {
      this.sockets.add(client);
      client.setTimeout(SOCKET_IDLE_MS, () => client.destroy());
      client.on('close', () => this.sockets.delete(client));
      client.on('error', () => client.destroy());
    });
    this.server.on('connect', async (req, client, head) => {
      try {
        const url = browserUrl('https://' + req.url);
        const host = await this.resolve(url.hostname);
        if (client.destroyed || !this.server.listening) return client.destroy();
        const remote = connect({ host, port: Number(url.port || 443) }, () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) remote.write(head);
          remote.pipe(client);
          client.pipe(remote);
        });
        remote.setTimeout(SOCKET_IDLE_MS, () => remote.destroy());
        remote.on('error', () => client.destroy());
        remote.on('close', () => client.destroy());
        client.on('close', () => remote.destroy());
      } catch { client.destroy(); }
    });
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy address');
    return 'http://127.0.0.1:' + address.port;
  }

  close() {
    this.server.close();
    for (const client of this.sockets) client.destroy();
  }
}
