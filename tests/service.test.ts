import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import { Store } from '../app/store.ts';
import { Service } from '../app/service.ts';
import { makeServer } from '../app/server.ts';
import { locateIqtree, locateMafft } from '../app/engines.ts';
import { parseNewick, rfDistance, cladeKey } from '../core/tree.ts';
import { EXAMPLE_TRUE_TREE } from '../core/simulate.ts';
import { UserError } from '../core/util.ts';

let dir: string;
let svc: Service;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'phylo-test-'));
  svc = new Service(new Store(dir));
});
after(() => {
  svc.jobs.cancelAll();
  rmSync(dir, { recursive: true, force: true });
});

async function waitJob(id: string) {
  const j = await svc.jobs.wait(id, 300_000);
  assert.notEqual(j.status, 'running', '任务超时');
  return j;
}

test('完整流程（内置）：示例数据 → 内置比对 → NJ 建树 → 渲染 → 方法', async () => {
  const p = svc.createProject('测试项目');
  const r = svc.loadExample(p.id);
  assert.equal(r.count, 10);
  assert.equal(r.aligned, false);
  assert.throws(() => svc.startBuild(p.id, { method: 'nj', model: 'k2p', gaps: 'pairwise', replicates: 0, seed: 1 }), /比对/);
  const j1 = await waitJob(svc.startAlign(p.id, 'builtin').id);
  assert.equal(j1.status, 'done', j1.error);
  const j2 = await waitJob(svc.startBuild(p.id, { method: 'nj', model: 'k2p', gaps: 'pairwise', replicates: 100, seed: 5 }).id);
  assert.equal(j2.status, 'done', j2.error);
  const s = svc.summary(p.id);
  assert.equal(s.trees.length, 1);
  assert.ok(s.trees[0].hasSupport);
  const proj = svc.store.read(p.id);
  assert.ok(rfDistance(parseNewick(proj.trees[0].newick), parseNewick(EXAMPLE_TRUE_TREE)) <= 2);
  const { result } = svc.render(p.id, { interactive: true });
  assert.ok(result.svg.startsWith('<svg'));
  const m = svc.methods(p.id, 'zh');
  assert.ok(m.text.includes('邻接法'));
  assert.ok(m.text.includes('100 次自展'));
});

test('同一项目不能同时跑两个任务；取消有效', async () => {
  const p = svc.createProject('并发');
  svc.loadExample(p.id);
  await waitJob(svc.startAlign(p.id, 'builtin').id);
  const j = svc.startBuild(p.id, { method: 'nj', model: 'jc69', gaps: 'pairwise', replicates: 10000, seed: 1 });
  assert.throws(() => svc.startAlign(p.id, 'builtin'), /还在运行/);
  assert.throws(() => svc.importSequences(p.id, '>a\nAC\n>b\nAC\n>c\nAC', 'x'), /正在运行/);
  svc.jobs.cancel(j.id);
  const done = await waitJob(j.id);
  assert.equal(done.status, 'cancelled');
  assert.equal(svc.summary(p.id).trees.length, 0);
});

test('样式：撤销/重做、无变化不记录、历史记录', () => {
  const p = svc.createProject('样式');
  svc.loadExample(p.id);
  svc.importTree(p.id, EXAMPLE_TRUE_TREE, 'true.nwk');
  svc.style(p.id, [{ op: 'setColor', key: cladeKey(['Taxon H', 'Taxon I']), color: '#FF0000' }]);
  svc.style(p.id, [{ op: 'setColor', key: cladeKey(['Taxon H', 'Taxon I']), color: '#FF0000' }]); // 无变化
  let s = svc.summary(p.id);
  assert.equal(Object.keys(s.style.colors).length, 1);
  assert.ok(s.canUndo);
  svc.undo(p.id);
  s = svc.summary(p.id);
  assert.equal(Object.keys(s.style.colors).length, 0);
  assert.ok(!s.canUndo);
  assert.throws(() => svc.undo(p.id), /没有可以撤销/);
  svc.redo(p.id);
  assert.equal(Object.keys(svc.summary(p.id).style.colors).length, 1);
  assert.ok(s.history.some((h) => h.text.includes('上色')));
});

test('导入树：带支持度的 Newick 和带 TRANSLATE 的 NEXUS', () => {
  const p = svc.createProject('导入树');
  svc.importTree(p.id, '((a:1,b:1)0.95:1,(c:1,d:1)0.87:1,e:1);', 't.nwk'); // 比例（0–1）按整棵树换算为百分数
  const t = svc.store.read(p.id).trees[0];
  const vals = Object.values(t.supports).sort();
  assert.deepEqual(vals, [87, 95]);
  svc.importTree(p.id, `#NEXUS\nbegin trees;\ntranslate 1 Homo, 2 Pan, 3 'Gorilla gorilla';\ntree t1 = [&U] ((1:1,2:1):1,3:1);\nend;`, 't.nex');
  const t2 = svc.store.read(p.id).trees[1];
  assert.ok(t2.newick.includes('Homo') && t2.newick.includes("'Gorilla gorilla'"));
  assert.throws(() => svc.importTree(p.id, '((a,b);', 'bad'), UserError);
});

test('删除序列：比对同步更新并去掉全缺口列', async () => {
  const p = svc.createProject('删除');
  svc.importSequences(p.id, '>a\nAC-GT\n>b\nAC-GA\n>c\nACTGT\n>d\nACGGT\n', 'x.fa');
  svc.removeSequences(p.id, ['c', 'd']);
  const q = svc.store.read(p.id);
  assert.equal(q.alignment!.sequences[0].seq, 'ACGT');
  assert.throws(() => svc.removeSequences(p.id, ['a']), /太少/);
});

test('存储：损坏的项目文件不影响列表；删除进回收站', () => {
  const p = svc.createProject('回收站');
  svc.deleteProject(p.id);
  assert.ok(!svc.store.list().some((x) => x.id === p.id));
  assert.ok(readdirSync(join(dir, 'trash')).some((f) => f.startsWith(p.id)));
  assert.throws(() => svc.store.read('../../etc/passwd'), /不合法/);
});

test('MAFFT + IQ-TREE（真实引擎）完整流程', { skip: !locateMafft() || !locateIqtree() ? '未安装引擎' : false }, async () => {
  const p = svc.createProject('引擎');
  svc.loadExample(p.id);
  const a = await waitJob(svc.startAlign(p.id, 'mafft').id);
  assert.equal(a.status, 'done', a.error);
  const proj = svc.store.read(p.id);
  assert.equal(proj.alignment!.method, 'mafft');
  for (let i = 0; i < proj.dataset!.sequences.length; i++) {
    assert.equal(proj.alignment!.sequences[i].seq.replace(/-/g, ''), proj.dataset!.sequences[i].seq);
  }
  const b = await waitJob(svc.startBuild(p.id, { method: 'iqtree', model: 'MFP', bootstrap: 'ufboot', replicates: 1000, seed: 12345 }).id);
  assert.equal(b.status, 'done', b.error);
  const t = svc.store.read(p.id).trees[0];
  assert.ok(t.bestModel, '应识别出最佳模型');
  assert.ok(t.logLikelihood! < 0);
  assert.ok(Object.keys(t.supports).length >= 5);
  assert.ok(rfDistance(parseNewick(t.newick), parseNewick(EXAMPLE_TRUE_TREE)) <= 2);
  const m = svc.methods(p.id, 'en');
  assert.ok(m.text.includes('MAFFT') && m.text.includes('IQ-TREE') && m.text.includes('UFBoot'));
});

test('IQ-TREE 参数校验与名字含特殊字符', { skip: !locateIqtree() ? '未安装引擎' : false }, async () => {
  const p = svc.createProject('特殊名字');
  svc.importSequences(
    p.id,
    ">Homo sapiens (人)\nACGTACGTACGTACGTAAAA\n>Pan 'chimp'\nACGTACGTACGTACGTAAAT\n>Gorilla:g\nACGTACCTACGTACGTAATT\n>Pongo;x\nACGAACCTACGTACCTATTT\n",
    'odd.fa',
  );
  assert.throws(() => svc.startBuild(p.id, { method: 'iqtree', model: 'GTR; rm -rf /', bootstrap: 'none', replicates: 0, seed: 1 }), /不合法/);
  assert.throws(() => svc.startBuild(p.id, { method: 'iqtree', model: 'MFP', bootstrap: 'ufboot', replicates: 100, seed: 1 }), /1000/);
  const j = await waitJob(svc.startBuild(p.id, { method: 'iqtree', model: 'JC', bootstrap: 'none', replicates: 0, seed: 1 }).id);
  assert.equal(j.status, 'done', j.error);
  const names = svc.render(p.id).result.leafOrder.sort();
  assert.deepEqual(names, ["Gorilla:g", "Homo sapiens (人)", "Pan 'chimp'", 'Pongo;x'].sort());
});

// ---------- HTTP 安全 ----------

test('HTTP：拒绝外部 Host、跨站 Origin、非 JSON 请求；路径穿越', async () => {
  const server = makeServer(svc, 0);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  // makeServer 用传入的 port 生成允许的 Host；端口 0 时需要重新创建
  server.close();
  const s2 = makeServer(svc, port);
  await new Promise<void>((r) => s2.listen(port, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${port}`;
  try {
    const ok = await fetch(`${base}/api/projects`);
    assert.equal(ok.status, 200);
    const evilStatus = await new Promise<number>((resolve, reject) => {
      const rq = httpRequest({ host: '127.0.0.1', port, path: '/api/projects', headers: { Host: 'evil.com' } }, (rs) => {
        rs.resume();
        resolve(rs.statusCode ?? 0);
      });
      rq.on('error', reject);
      rq.end();
    });
    assert.equal(evilStatus, 403);
    const csrf = await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.com' }, body: '{"name":"x"}' });
    assert.equal(csrf.status, 403);
    const form = await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"name":"x"}' });
    assert.equal(form.status, 415);
    const good = await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":"正常"}' });
    assert.equal(good.status, 200);
    const bad = await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":""}' });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /不能为空/);
    for (const path of ['/..%2f..%2fpackage.json', '/%2e%2e/%2e%2e/package.json', '/assets/..%2f..%2fpackage.json']) {
      const trav = await fetch(base + path);
      assert.ok(!(await trav.text()).includes('"phylo-studio"'), path);
    }
    const nf = await fetch(`${base}/api/projects/zzzzzzzz`);
    assert.equal(nf.status, 400);
  } finally {
    s2.close();
  }
});
