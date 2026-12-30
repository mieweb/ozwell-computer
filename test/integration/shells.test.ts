import { expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { URL_, auth, api, waitFor } from './helpers.js';

async function connect(name: string) {
  const client = new Client({ name, version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(URL_ + '/mcp'), { requestInit: { headers: auth } });
  await client.connect(transport);
  return {
    async call(action: string, args: Record<string, unknown> = {}) {
      const result = await client.callTool({ name: 'shell_session', arguments: { action, ...args } });
      const body = JSON.parse((result.content as any[])[0].text);
      if (result.isError) throw Error(body.error.message);
      return body;
    },
    async close() { await transport.terminateSession(); await client.close(); },
  };
}

it('keeps concurrent shells independent across an MCP disconnect and shared handoff', async () => {
  const a = await connect('builder');
  const b = await connect('tester');
  const ids: string[] = [];
  try {
    const open = async (actor: typeof a, name: string) => {
      const { shell_id } = await actor.call('open', { name });
      ids.push(shell_id);
      return shell_id;
    };
    const [left, right] = await Promise.all([open(a, 'build'), open(b, 'test')]);
    expect(left).not.toEqual(right);
    const listed = (await api('GET', '/api/v1/exec/shells')).body.shells;
    expect(listed).toEqual(expect.arrayContaining([
      expect.objectContaining({ shell_id: left, agent: 'builder', name: 'build' }),
      expect.objectContaining({ shell_id: right, agent: 'tester', name: 'test' }),
    ]));
    await Promise.all([
      a.call('write', { shell_id: left, text: 'cd /tmp && export VAR=alpha\n' }),
      b.call('write', { shell_id: right, text: 'cd / && export VAR=beta\n' }),
    ]);
    await a.close();
    for (const [shell_id, marker] of [[left, '/tmp-alpha'], [right, '/-beta']]) {
      await b.call('write', { shell_id, text: 'echo "$PWD-$VAR"\n' });
      const view = await waitFor(async () => {
        const v = await b.call('read', { shell_id });
        return v.output.includes(marker) && v;
      });
      expect(view.output).not.toContain(shell_id === left ? '/-beta' : '/tmp-alpha');
      expect(await b.call('read', { shell_id, offset: view.offset })).toMatchObject({ truncated: false });
    }
    await b.call('close', { shell_id: left });
    expect((await b.call('list')).shells).toContainEqual(expect.objectContaining({ shell_id: right, state: 'running' }));
    await expect(b.call('read', { shell_id: left })).rejects.toThrow(/Unknown shell/);
  } finally {
    await Promise.allSettled(ids.map(shell_id => b.call('close', { shell_id })));
    await Promise.allSettled([a.close(), b.close()]);
  }
});
