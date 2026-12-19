import { spawn } from 'node:child_process';
import { Store } from './store.ts';
import { Service } from './service.ts';
import { makeServer } from './server.ts';

const PORT = Number(process.env.PHYLO_PORT || 5178);
const service = new Service(new Store());
const server = makeServer(service, PORT);
server.on('error', (e: any) => {
  if (e.code === 'EADDRINUSE') console.error(`端口 ${PORT} 已被占用。Phylo Studio 可能已经在运行：http://127.0.0.1:${PORT}`);
  else console.error(e);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Phylo Studio 已启动：http://127.0.0.1:${PORT}`);
  console.log(`项目保存在：${service.store.root}`);
  if (process.argv.includes('--open')) {
    const url = `http://127.0.0.1:${PORT}`;
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  }
});
// 桌面版：父进程（桌面程序）退出后，服务也自动退出
const parent = Number(process.env.PHYLO_PARENT_PID || 0);
if (parent > 0) {
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch {
      stop();
    }
  }, 2000).unref();
}
function stop() {
  service.jobs.cancelAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
