import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Requester } from './providers/types.ts';

const agent = z.object({
  agent_id: z.string().trim().min(1).max(256).optional(),
  agent_name: z.string().trim().min(1).max(64).optional(),
});

/** A shared MCP client can supply a different agent per call. Only headers select the user. */
export function toolCaller(user: Requester, meta?: Record<string, unknown>): Requester {
  if (meta?.agent_id === undefined && meta?.agent_name === undefined) return user;
  const parsed = agent.safeParse(meta);
  if (!parsed.success) throw new McpError(ErrorCode.InvalidParams, 'Invalid agent_id or agent_name');
  return { ...user, agentId: parsed.data.agent_id, agentName: parsed.data.agent_name };
}

/** Keep legacy caller keys, with a separate namespace for IDs even if a name equals an ID. */
export const callerKey = (user: Requester) => encodeURIComponent(user.id) + '/' +
  (user.agentId ? 'id/' + encodeURIComponent(user.agentId) : encodeURIComponent(user.agentName ?? 'agent'));
