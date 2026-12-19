/** 桌面版自检：窗口隐藏时自动走一遍主要流程，把实际渲染结果报告给本地服务写入日志。 */
const errors: string[] = [];
window.addEventListener('error', (e) => errors.push(String(e.message)));
window.addEventListener('unhandledrejection', (e) => errors.push(String((e as PromiseRejectionEvent).reason)));

const post = (step: string, data: Record<string, unknown>) =>
  fetch('/api/selftest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ step, errors: [...errors], ...data }) }).catch(() => {});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => boolean, ms: number) => {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (fn()) return true;
    await sleep(200);
  }
  return false;
};
const json = (m: string, url: string, body?: unknown) =>
  fetch(url, { method: m, headers: m === 'GET' ? {} : { 'Content-Type': 'application/json' }, body: m === 'GET' ? undefined : JSON.stringify(body ?? {}) }).then((r) => r.json());

export async function runSelftest() {
  const startOk = await until(() => !!document.querySelector('.start, .home'), 8000);
  post('start-page', { ok: startOk, ua: navigator.userAgent, size: [innerWidth, innerHeight], text: document.body.innerText.slice(0, 120) });
  const p = await json('POST', '/api/projects', { name: '自检项目' });
  await json('POST', `/api/projects/${p.id}/example`);
  let j = await json('POST', `/api/projects/${p.id}/align`, { method: 'mafft' });
  await until(() => false, 0);
  for (let k = 0; k < 60; k++) {
    const s = await json('GET', `/api/jobs/${j.id}`);
    if (s.status !== 'running') break;
    await sleep(500);
  }
  j = await json('POST', `/api/projects/${p.id}/build`, { params: { method: 'iqtree', model: 'MFP', bootstrap: 'ufboot', replicates: 1000, seed: 1 } });
  let status = 'running';
  for (let k = 0; k < 120 && status === 'running'; k++) {
    status = (await json('GET', `/api/jobs/${j.id}`)).status;
    await sleep(500);
  }
  location.hash = `#/p/${p.id}/tree`;
  const treeOk = await until(() => document.querySelectorAll('.svg-host .ps-label').length >= 10, 15000);
  post('tree-view', {
    ok: treeOk,
    buildStatus: status,
    labels: document.querySelectorAll('.svg-host .ps-label').length,
    toolbar: !!document.querySelector('.toolbar, .topbar'),
    inspector: !!document.querySelector('.inspector'),
  });
  location.hash = `#/p/${p.id}/alignment`;
  const alnOk = await until(() => !!document.querySelector('canvas'), 8000);
  post('alignment-view', { ok: alnOk });
  await json('DELETE', `/api/projects/${p.id}`);
  post('done', { ok: errors.length === 0 });
}
