import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Store } from '../app/store.ts';
import { Service } from '../app/service.ts';
import { makeServer } from '../app/server.ts';
import { parseNewick, compareTrees, pruneTree, leafNames } from '../core/tree.ts';
import { trimGappyColumns } from '../core/trim.ts';
import { EXAMPLE_TRUE_TREE } from '../core/simulate.ts';
import { UserError } from '../core/util.ts';
import { locateTrimal } from '../app/engines.ts';

let dir: string;
let svc: Service;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'phylo-feat-'));
  svc = new Service(new Store(join(dir, 'data')));
});
after(() => {
  svc.jobs.cancelAll();
  rmSync(dir, { recursive: true, force: true });
});
const wait = (id: string) => svc.jobs.wait(id, 300_000);

test('修剪：阈值、全删、序列变空、恢复', () => {
  const seqs = [
    { name: 'a', seq: 'AC--GT' },
    { name: 'b', seq: 'AC-TGT' },
    { name: 'c', seq: 'ACG-GT' },
    { name: 'd', seq: 'ACGTGT' },
  ];
  const r = trimGappyColumns(seqs, 0.25);
  assert.equal(r.removed, 2);
  assert.deepEqual(r.sequences.map((s) => s.seq), ['ACGT', 'ACGT', 'ACGT', 'ACGT']);
  assert.equal(trimGappyColumns(seqs, 0.5).removed, 0);
  assert.throws(() => trimGappyColumns([{ name: 'x', seq: '--' }, { name: 'y', seq: '--' }], 0.5), UserError);
  assert.throws(() => trimGappyColumns([{ name: 'x', seq: '-A' }, { name: 'y', seq: 'A-' }, { name: 'z', seq: 'A-' }], 0.4), /全是缺口/);
  assert.throws(() => trimGappyColumns(seqs, 1), UserError);

  const p = svc.createProject('修剪');
  svc.importSequences(p.id, seqs.map((s) => `>${s.name}\n${s.seq}`).join('\n'), 'x.fa');
  svc.trimAlignment(p.id, 25);
  let q = svc.store.read(p.id);
  assert.equal(q.alignment!.sequences[0].seq, 'ACGT');
  assert.equal(q.alignment!.trim!.removed, 2);
  // 再次修剪是基于原始比对，而不是在已修剪的基础上叠加
  svc.trimAlignment(p.id, 30);
  q = svc.store.read(p.id);
  assert.equal(q.alignment!.trim!.originalLength, 6);
  svc.restoreAlignment(p.id);
  q = svc.store.read(p.id);
  assert.equal(q.alignment!.sequences[0].seq, 'AC--GT');
  assert.throws(() => svc.restoreAlignment(p.id), /没有被修剪/);
});

test('追加序列：重名改名、类型不同拒绝、比对失效', () => {
  const p = svc.createProject('追加');
  assert.throws(() => svc.importSequences(p.id, '>x\nACGT', 'a.fa', 'user', 'append'), /还没有序列/);
  svc.importSequences(p.id, '>a\nAC-GT\n>b\nACAGT\n>c\nACCGT\n', 'a.fa');
  assert.ok(svc.store.read(p.id).alignment);
  const r = svc.importSequences(p.id, '>a\nACGTT\n>d\nAGGT\n', 'b.fa', 'user', 'append');
  assert.equal(r.count, 5);
  const q = svc.store.read(p.id);
  assert.deepEqual(q.dataset!.sequences.map((s) => s.name), ['a', 'b', 'c', 'a (2)', 'd']);
  assert.equal(q.dataset!.sequences[0].seq, 'ACGT'); // 缺口被去掉
  assert.equal(q.alignment, null);
  assert.ok(r.warnings.some((w) => w.includes('重名')));
  assert.throws(() => svc.importSequences(p.id, '>p\nMKLWWYYQQ\n', 'p.fa', 'user', 'append'), /蛋白质/);
  // 单条序列也可以追加
  assert.equal(svc.importSequences(p.id, '>e\nACGTA\n', 'e.fa', 'user', 'append').count, 6);
});

test('距离矩阵与 CSV（含特殊名字）', () => {
  const p = svc.createProject('距离');
  svc.importSequences(p.id, '>a,1\nAAAAAAAAAA\n>b "q"\nAAAAAAAAGC\n>c\nAAAAAAAAAA\n', 'x.fa');
  const d = svc.distances(p.id, 'p', 'pairwise');
  assert.equal(d.matrix[0][1], 0.2);
  assert.equal(d.matrix[1][1], 0);
  assert.equal(d.matrix[0][2], 0);
  const csv = svc.distancesCsv(p.id, 'p', 'pairwise');
  assert.ok(csv.includes('"a,1"') && csv.includes('"b ""q"""'));
  assert.equal(csv.trim().split('\n').length, 4);
  assert.throws(() => svc.distances(p.id, 'poisson', 'pairwise'), /DNA/);
  assert.throws(() => svc.distances(p.id, 'bogus' as any, 'pairwise'), UserError);
});

test('比较树：旋转不同=相同；不同拓扑给出差异；物种不同只比共有的', () => {
  const a = parseNewick('((a,b),(c,d),(e,f));');
  assert.ok(compareTrees(a, parseNewick('((f,e),(b,a),(d,c));')).same);
  const c = compareTrees(a, parseNewick('((a,c),(b,d),(e,f));'));
  assert.equal(c.same, false);
  assert.equal(c.rf, 4);
  assert.deepEqual(c.cladesOnlyInA.map((x) => x.join()).sort(), ['a,b', 'c,d']);
  const d = compareTrees(a, parseNewick('((a,b),(c,d),(e,f,g));'));
  assert.deepEqual(d.onlyInB, ['g']);
  assert.ok(d.same);
  const pr = pruneTree(parseNewick('((a:1,b:1):1,(c:1,x:1):1);'), new Set(['a', 'b', 'c']))!;
  assert.deepEqual(leafNames(pr).sort(), ['a', 'b', 'c']);
  assert.equal(pr.children[1].length, 2);
});

test('项目导出 → 导入：内容一致；复制；损坏/恶意文件被拒绝或清理', async () => {
  const p = svc.createProject('原项目');
  svc.loadExample(p.id);
  await wait(svc.startAlign(p.id, 'builtin').id);
  await wait(svc.startBuild(p.id, { method: 'nj', model: 'k2p', gaps: 'pairwise', replicates: 20, seed: 1 }).id);
  svc.style(p.id, [{ op: 'setLabel', name: 'Taxon A', label: '甲' }]);
  const text = svc.exportProject(p.id);
  const q = svc.importProject(text);
  assert.notEqual(q.id, p.id);
  assert.equal(q.name, '原项目（导入）');
  const a = svc.store.read(p.id);
  const b = svc.store.read(q.id);
  assert.deepEqual(b.dataset!.sequences, a.dataset!.sequences);
  assert.deepEqual(b.alignment!.sequences, a.alignment!.sequences);
  assert.equal(b.trees.length, 1);
  assert.deepEqual(b.trees[0].supports, a.trees[0].supports);
  assert.equal(b.style.labels['Taxon A'], '甲');
  assert.equal(svc.summary(q.id).trees[0].stale, false, '导入后树不应被标记为过期');
  const dup = svc.duplicateProject(p.id);
  assert.equal(dup.name, '原项目（副本）');

  assert.throws(() => svc.importProject('not json'), /不是 Phylo Studio/);
  assert.throws(() => svc.importProject('{"format":"x"}'), /不是 Phylo Studio/);
  const evil = svc.importProject(
    JSON.stringify({
      format: 'phylo-studio-project',
      project: {
        name: '<script>alert(1)</script>',
        id: '../../etc',
        dataset: { type: 'dna', sequences: [{ name: 'a', seq: '<img>' }] },
        trees: [{ newick: '((a,b),c' }, { newick: '(a,b,c);', supports: { x: 'NaN', y: 50 }, params: { method: 'iqtree', model: 5 }, durationMs: 'x' }],
        style: { colors: { a: 'javascript:alert(1)' }, fontSize: 1e9 },
      },
    }),
  );
  const e = svc.store.read(evil.id);
  assert.match(e.id, /^[a-z0-9]+$/);
  assert.equal(e.dataset, null, '非法序列被丢弃');
  assert.equal(e.trees.length, 1, '损坏的树被跳过');
  assert.deepEqual(e.trees[0].supports, { y: 50 });
  assert.equal(e.trees[0].params, undefined);
  assert.equal(e.trees[0].durationMs, undefined);
  assert.deepEqual(e.style.colors, {});
  assert.notEqual(e.style.fontSize, 1e9);
  assert.ok(e.history.some((h) => h.text.includes('损坏')));
});

test('回收站：删除后可以恢复；非法文件名被拒绝', () => {
  const p = svc.createProject('要删的');
  svc.deleteProject(p.id);
  const t = svc.store.listTrash().find((x) => x.id === p.id)!;
  assert.ok(t);
  const id = svc.store.restoreFromTrash(t.file);
  assert.equal(svc.store.read(id).name, '要删的');
  assert.ok(!svc.store.listTrash().some((x) => x.file === t.file));
  assert.throws(() => svc.store.restoreFromTrash('../projects/x.json'), UserError);
  assert.throws(() => svc.store.restoreFromTrash(t.file), UserError);
});

test('方法描述：修剪信息；比对改过后提醒', async () => {
  const p = svc.createProject('方法');
  svc.importSequences(p.id, '>a\nAC-GTACGTAC\n>b\nACAGTACGTAA\n>c\nACCGTACGAAC\n>d\nACCGAACGAAC\n', 'x.fa');
  svc.trimAlignment(p.id, 20);
  await wait(svc.startBuild(p.id, { method: 'nj', model: 'p', gaps: 'pairwise', replicates: 0, seed: 1 }).id);
  assert.match(svc.methods(p.id, 'zh').text, /缺口比例超过 20% 的列被删除（共删除 1 列）/);
  svc.restoreAlignment(p.id);
  assert.match(svc.methods(p.id, 'zh').text, /注意/);
  assert.equal(svc.summary(p.id).trees[0].stale, true);
});

test('HTTP：保存导出文件（桌面版）只能写到导出文件夹，不能覆盖，不能任意打开路径', async () => {
  process.env.PHYLO_EXPORT_DIR = join(dir, 'exports');
  const s2 = makeServer(svc, 0);
  await new Promise<void>((r) => s2.listen(0, '127.0.0.1', () => r()));
  const port = (s2.address() as AddressInfo).port;
  s2.close();
  const s = makeServer(svc, port);
  await new Promise<void>((r) => s.listen(port, '127.0.0.1', () => r()));
  const post = (path: string, body: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const a = await post('/api/save', { name: '树图.svg', content: '<svg/>' });
    assert.equal(a.status, 200);
    const b = await post('/api/save', { name: '树图.svg', content: '<svg/>' });
    assert.equal(b.body.name, '树图 (2).svg');
    const c = await post('/api/save', { name: '../../evil.svg', content: 'x' });
    assert.equal(c.status, 200);
    assert.ok(c.body.path.startsWith(join(dir, 'exports')));
    assert.equal((await post('/api/save', { name: 'x.sh', content: 'rm -rf /' })).status, 400);
    assert.equal((await post('/api/save', { name: 'x.png', content: Buffer.from([137, 80, 78, 71]).toString('base64'), encoding: 'base64' })).status, 200);
    assert.deepEqual([...readFileSync(join(dir, 'exports', 'x.png'))], [137, 80, 78, 71]);
    assert.equal((await post('/api/reveal', { path: '/etc/passwd' })).status, 400);
    assert.equal(readdirSync(join(dir, 'exports')).length, 4);
    assert.ok(!existsSync(join(dir, 'evil.svg')));
  } finally {
    s.close();
    delete process.env.PHYLO_EXPORT_DIR;
  }
});

test('trimAl（真实引擎）：只用它选出的列号，序列内容不变；方法描述写明版本和模式', { skip: !locateTrimal() ? '未安装 trimAl' : false }, async () => {
  const p = svc.createProject('trimAl');
  svc.importSequences(p.id, '>a\nACGT--ACGTACGTTT\n>b\nACGTA-ACGTACGTAA\n>c\nAC-TA-ACGTTCGTAA\n>d\nACGTA-ACG--CGTAT\n>e\nACGTAAACGTACGTAT\n', 'x.fa');
  const before = svc.store.read(p.id).alignment!.sequences;
  const j = svc.startTrimal(p.id, 'gappyout');
  const done = await svc.jobs.wait(j.id, 60_000);
  assert.equal(done.status, 'done', done.error);
  const a = svc.store.read(p.id).alignment!;
  assert.equal(a.trim?.method, 'trimal');
  assert.ok(a.trim!.removed > 0);
  // 每条修剪后的序列都是原序列按同一组列取出来的
  const L = before[0].seq.length;
  const cols: number[] = [];
  for (let k = 0, j2 = 0; k < L && j2 < a.sequences[0].seq.length; k++) {
    if (before.every((s, i) => s.seq[k] === a.sequences[i].seq[j2])) {
      cols.push(k);
      j2++;
    }
  }
  assert.equal(cols.length, a.sequences[0].seq.length);
  await svc.jobs.wait(svc.startBuild(p.id, { method: 'nj', model: 'p', gaps: 'pairwise', replicates: 0, seed: 1 }).id, 60_000);
  const m = svc.methods(p.id, 'en');
  assert.match(m.text, /trimAl v1\.\d+ \(gappyout mode\)/);
  assert.ok(m.refs.some((r) => r.includes('Capella-Gutiérrez')));
  svc.restoreAlignment(p.id);
  assert.deepEqual(svc.store.read(p.id).alignment!.sequences, before);
});
