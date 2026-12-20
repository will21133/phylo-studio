import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../app/store.ts';
import { Service, nextTreeNumber } from '../app/service.ts';
import { clipLabel, renderTree } from '../core/render.ts';
import { applyStyleCommand, defaultStyle, sanitizeStyle } from '../core/style.ts';
import { createSerialQueue, estimateRemainingMs, formatRemaining, isNothingToUndo } from '../web/src/uiLogic.ts';

let dir: string;
let svc: Service;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'phylo-r2-ui-'));
  svc = new Service(new Store(dir));
});
after(() => {
  svc.jobs.cancelAll();
  rmSync(dir, { recursive: true, force: true });
});
const wait = (id: string) => svc.jobs.wait(id, 300_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const src = (f: string) => readFileSync(new URL(`../web/src/${f}`, import.meta.url), 'utf8');

// ---------- 1. 快速撤销 / 重做 ----------

test('串行队列：按调用顺序执行，失败不影响后续，pending 计数正确', async () => {
  const q = createSerialQueue();
  const log: number[] = [];
  const ps = [30, 0, 10, 0, 20].map((d, i) =>
    q.run(async () => {
      await sleep(d);
      if (i === 1) throw new Error('x');
      log.push(i);
      return i;
    }),
  );
  assert.equal(q.pending, 5);
  const r = await Promise.allSettled(ps);
  assert.deepEqual(log, [0, 2, 3, 4]);
  assert.equal(r[1].status, 'rejected');
  assert.equal(q.pending, 0);
});

test('快速 ⌘Z ×5 再 ⌘⇧Z ×3：每次按键都按顺序交给服务器，重做不会丢失', async () => {
  const p = svc.createProject('撤销测试');
  svc.importTree(p.id, '((Passer_domesticus:1,Passer_montanus:1):1,(Pica_pica:1,Corvus_corone:1):1);', 'birds.nwk');
  const sizes = [10, 11, 12, 13, 14, 15];
  for (const v of sizes) svc.style(p.id, [{ op: 'setOption', key: 'fontSize', value: v }]);
  const q = createSerialQueue();
  // 模拟网络：每个请求的延迟不同，后发的请求可能先到；串行队列保证仍按按键顺序执行
  const call = (op: 'undo' | 'redo') =>
    q.run(async () => {
      await sleep(Math.floor(Math.random() * 15));
      return op === 'undo' ? svc.undo(p.id) : svc.redo(p.id);
    });
  const presses = [...Array(5).fill('undo'), ...Array(3).fill('redo')] as ('undo' | 'redo')[];
  const results = await Promise.allSettled(presses.map(call));
  assert.ok(results.every((r) => r.status === 'fulfilled'));
  const after = svc.store.read(p.id);
  // 15 → 撤销 5 次到 10 → 重做 3 次到 13
  assert.equal(after.style.fontSize, 13);
  assert.equal(after.redo.length, 2);
  // 多按的撤销由服务器拒绝，界面不必弹错误
  const more = await Promise.allSettled(Array.from({ length: 10 }, () => call('undo')));
  const errs = more.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
  assert.ok(errs.length > 0);
  assert.ok(errs.every((e) => isNothingToUndo(e.reason)));
  assert.ok(!isNothingToUndo(new Error('连不上 Phylo Studio 服务。')));
});

test('快捷键命令始终注册：不再依赖渲染时的 canUndo / canRedo', () => {
  const ws = src('Workspace.tsx');
  assert.doesNotMatch(ws, /undo:\s*s\.canUndo\s*\?/);
  assert.doesNotMatch(ws, /redo:\s*s\.canRedo\s*\?/);
  assert.match(ws, /undo: \(\) => void stepHistory\('undo'\)/);
  assert.match(ws, /redo: \(\) => void stepHistory\('redo'\)/);
});

// ---------- 2. 窄窗口布局 ----------

test('窄窗口：步骤标签不换行、项目名截断；状态栏任务说明保留至少约 120px', () => {
  const css = src('styles.css');
  const rule = (sel: string) => {
    const re = new RegExp(`(^|\\n)\\s*${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g');
    return [...css.matchAll(re)].map((m) => m[2]).join(';');
  };
  assert.match(rule('.ws-tab'), /white-space:\s*nowrap/);
  assert.match(rule('.ws-tabs'), /flex-wrap:\s*nowrap/);
  assert.match(rule('.ws-name'), /text-overflow:\s*ellipsis/);
  // 窄窗口下左列（项目名）可以缩到 0，不再用 auto 撑开导致标签换行
  assert.match(css, /@media \(max-width: 1100px\) \{[^}]*\.ws-head \{ grid-template-columns: minmax\(0, max-content\) auto 1fr; \}/);
  assert.match(rule('.status-job > .status-text'), /flex:\s*1 0 120px/);
  assert.match(rule('.status-job > .status-text'), /text-overflow:\s*ellipsis/);
  assert.match(rule('.status-progress'), /min-width:\s*40px/);
  assert.match(rule('.statusbar > span:not(.status-job):not(.spacer)'), /flex-shrink:\s*50/);
  const ws = src('Workspace.tsx');
  assert.match(ws, /className="status-text"/);
  assert.match(ws, /className="ws-name" title=\{`\$\{s\.name\}/);
});

test('导入项目文件：不重名时保留原名，重名时才加“（导入）”', () => {
  const a = svc.createProject('麻雀 COI 数据集');
  const text = svc.exportProject(a.id).replace('"name":"麻雀 COI 数据集"', '"name":"喜鹊 cytb 数据集"');
  const b = svc.importProject(text);
  assert.equal(b.name, '喜鹊 cytb 数据集');
  const c = svc.importProject(text);
  assert.equal(c.name, '喜鹊 cytb 数据集（导入）');
});

// ---------- 3. 菜单项随状态更新 ----------

test('“更多”菜单的菜单项每次渲染按当前状态计算（不在打开时固定）', () => {
  const ws = src('Workspace.tsx');
  assert.match(ws, /<PopupMenu x=\{moreAt\.x\} y=\{moreAt\.y\} items=\{more\}/);
  const ui = src('ui.tsx');
  assert.match(ui, /export function PopupMenu\(/);
});

// ---------- 4. 批量改名预览区域高度固定 ----------

test('批量改名：预览区域固定高度，异步加载不推动“应用”按钮', () => {
  const css = src('styles.css');
  assert.match(css, /\.rename-preview \{[^}]*height: 240px;[^}]*overflow: auto/);
  const ws = src('Workspace.tsx');
  const dlg = ws.slice(ws.indexOf('function RenameDialog'));
  assert.match(dlg, /<div className="rename-preview">/);
  // 预览容器总是渲染，不依赖 prev 是否已加载
  assert.doesNotMatch(dlg, /\{prev && \(\s*<div className="ncbi-hits"/);
});

// ---------- 5. 很长的物种名 ----------

const LONG = 'Passer montanus ' + 'voucher_sample_'.repeat(19) + 'end';

test('clipLabel：按字符截断并加省略号；0 表示不限', () => {
  assert.equal(clipLabel('Pica pica', 60), 'Pica pica');
  assert.equal(clipLabel('abcdefghijkl', 10), 'abcdefghi…');
  assert.equal(Array.from(clipLabel('树麻雀'.repeat(50), 10)).length, 10);
  assert.equal(clipLabel(LONG, 0), LONG);
  assert.equal(clipLabel(LONG, undefined), LONG);
  assert.equal(clipLabel('Passer montanus    xyz', 16), 'Passer montanus…');
});

test('300 字符的物种名：图上截断显示，树不再被压缩；选中信息与提示保留完整名称', () => {
  assert.ok(LONG.length >= 300);
  const nwk = `(('${LONG}':1,Pica_pica:1):1,(Corvus_corone:1,Passer_domesticus:1):1);`;
  const st = defaultStyle();
  assert.equal(st.maxLabelLength, 60);
  const clipped = renderTree(nwk, {}, st, { interactive: true });
  const full = renderTree(nwk, {}, { ...st, maxLabelLength: 0 }, { interactive: true });
  assert.ok(clipped.width < full.width * 0.6, `${clipped.width} vs ${full.width}`);
  assert.ok(clipped.svg.includes('…'));
  assert.ok(clipped.svg.includes(`<title>${LONG}</title>`));
  assert.ok(!full.svg.includes('…'));
  const leaf = clipped.nodes.find((n) => n.name === LONG)!;
  assert.equal(leaf.label, LONG);
  // 导出（非交互）图里不带提示
  const exported = renderTree(nwk, {}, st);
  assert.ok(!exported.svg.includes('<title>'));
  assert.ok(exported.svg.includes('…'));
  // 圆形布局同样截断
  const circ = renderTree(nwk, {}, { ...st, layout: 'circular' }, { interactive: true });
  assert.ok(circ.svg.includes(`<title>${LONG}</title>`));
});

test('设置项 maxLabelLength 的校验与旧数据兼容', () => {
  const s = defaultStyle();
  assert.equal(applyStyleCommand(s, { op: 'setOption', key: 'maxLabelLength', value: 0 }).maxLabelLength, 0);
  assert.equal(applyStyleCommand(s, { op: 'setOption', key: 'maxLabelLength', value: 120 }).maxLabelLength, 120);
  assert.throws(() => applyStyleCommand(s, { op: 'setOption', key: 'maxLabelLength', value: 5 }), /0（不限）或 10–500 的整数/);
  assert.throws(() => applyStyleCommand(s, { op: 'setOption', key: 'maxLabelLength', value: 33.5 }));
  const { maxLabelLength: _m, ...old } = defaultStyle();
  assert.equal(sanitizeStyle(old).maxLabelLength, 60);
  assert.equal(sanitizeStyle({ ...old, maxLabelLength: 'x' }).maxLabelLength, 60);
});

// ---------- 6. 树的编号 ----------

test('树的编号：NJ 与 ML 各自编号，取已有同类树的最大编号 + 1', () => {
  assert.equal(nextTreeNumber([{ name: 'NJ 树 #1' }, { name: 'NJ 树 #2' }, { name: '导入：a.nwk' }], '最大似然树'), 1);
  assert.equal(nextTreeNumber([{ name: 'NJ 树 #1' }, { name: 'NJ 树 #2' }], 'NJ 树'), 3);
  assert.equal(nextTreeNumber([{ name: 'NJ 树 #2' }], 'NJ 树'), 3); // 删除 #1 后不会再出现两个 #2
  assert.equal(nextTreeNumber([{ name: 'NJ 树 #x' }, { name: '最大似然树 #4' }], 'NJ 树'), 1);
});

test('取消的建树任务不占编号；编号在完成时计算', async () => {
  const p = svc.createProject('编号测试');
  svc.loadExample(p.id);
  await wait(svc.startAlign(p.id, 'builtin').id);
  const params = { method: 'nj' as const, model: 'k2p' as const, gaps: 'pairwise' as const, replicates: 0, seed: 1 };
  await wait(svc.startBuild(p.id, params).id);
  for (let i = 0; i < 2; i++) {
    const j = svc.startBuild(p.id, { ...params, replicates: 2000 });
    svc.jobs.cancel(j.id);
    await wait(j.id);
  }
  await wait(svc.startBuild(p.id, params).id);
  const names = svc.store.read(p.id).trees.map((t) => t.name);
  assert.deepEqual(names, ['NJ 树 #1', 'NJ 树 #2']);
});

// ---------- 7. 剩余时间 ----------

test('剩余时间估计：运行超过 10 秒才显示，按进度速度推算', () => {
  assert.equal(estimateRemainingMs(0.5, 5_000), null);
  assert.equal(estimateRemainingMs(0.005, 60_000), null);
  assert.equal(estimateRemainingMs(1, 60_000), null);
  assert.equal(estimateRemainingMs(0.25, 60_000), 180_000);
  assert.equal(estimateRemainingMs(NaN, 60_000), null);
  assert.equal(formatRemaining(240_000), '约剩 4 分钟');
  assert.equal(formatRemaining(30_000), '约剩不到 1 分钟');
  assert.equal(formatRemaining(95_000), '约剩 2 分钟');
  assert.equal(formatRemaining(3_600_000), '约剩 1 小时');
  assert.equal(formatRemaining(5_400_000), '约剩 1 小时 30 分钟');
  // 300 物种 × 500 次 NJ 自展：跑了 1 分钟、进度 20% → 约剩 4 分钟
  assert.equal(formatRemaining(estimateRemainingMs(0.2, 60_000)!), '约剩 4 分钟');
  const ws = src('Workspace.tsx');
  assert.match(ws, /estimateRemainingMs\(job\.progress, elapsed\)/);
});
