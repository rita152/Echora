import { createServer } from '../../src/server.js';

const [dataDir, agentDir] = process.argv.slice(2) as [string, string];
const server = await createServer({
  dataDir,
  agentDir,
  homedir: process.env.HOME,
  env: {
    ...process.env,
    PATH: '',
    ECHORA_OFFLINE_PROBE_ONLY: '1',
  },
  token: 'recovery-test-token-at-least-32-characters',
});
if (process.env.KILL_AFTER_USAGE === '1') {
  const insertUsage = server.store.insertUsage.bind(server.store);
  server.store.insertUsage = (record) => {
    const inserted = insertUsage(record);
    if (inserted) process.kill(process.pid, 'SIGKILL');
    return inserted;
  };
}
const address = await server.app.listen({ host: '127.0.0.1', port: 0 });
process.send!({ address, pid: process.pid });
process.on('message', () => { void server.app.close().then(() => process.exit()); });
