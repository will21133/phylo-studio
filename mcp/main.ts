import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Store } from '../app/store.ts';
import { Service } from '../app/service.ts';
import { createMcpServer } from './server.ts';

const service = new Service(new Store());
const server = createMcpServer(service);
await server.connect(new StdioServerTransport());
const stop = () => {
  service.jobs.cancelAll();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.stdin.on('close', stop);
