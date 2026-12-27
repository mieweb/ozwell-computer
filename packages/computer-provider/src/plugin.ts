import { readFileSync } from 'node:fs';
import { dockerProvider } from './docker.ts';
import { opensourceServerProvider } from './opensource-server.ts';

/** Public plugin entry loaded by the general Orchestrator when provisioning is enabled. */
export const providerFactories = { docker: dockerProvider, 'opensource-server': opensourceServerProvider };
export const catalog = JSON.parse(readFileSync(new URL('./mcp-tools.json', import.meta.url), 'utf8')).tools;
