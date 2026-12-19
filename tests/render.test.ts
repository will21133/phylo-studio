import { test } from 'node:test';
import assert from 'node:assert/strict';
import { XMLValidator } from 'fast-xml-parser';
import { renderTree, keyOfNode } from '../core/render.ts';
import { defaultStyle, applyStyleCommand, sanitizeStyle, type TreeStyle } from '../core/style.ts';
import { cladeKey, parseNewick, toNewick, collectSplits } from '../core/tree.ts';
import { UserError } from '../core/util.ts';

const NWK = "((('A <b>&\"x\"':0.1,B:0.2):0.05,(C:0.1,D:0.3):0.1):0.02,(E:0.2,F:0.1):0.1,G:0.4);";
const SUP: Record<string, number> = {};
for (const k of collectSplits(parseNewick(NWK)).keys()) SUP[k] = 88;

function valid(svg: string) {
  const r = XMLValidator.validate(svg);
  assert.equal(r, true, JSON.stringify(r));
}

const style = (patch: Partial<TreeStyle> = {}): TreeStyle => ({ ...defaultStyle(), ...patch });

test('所有布局组合都生成合法 SVG，特殊字符被正确转义', () => {
  for (const layout of ['rectangular', 'circular'] as const) {
    for (const branchLengths of ['scaled', 'cladogram'] as const) {
      for (const interactive of [false, true]) {
        const r = renderTree(NWK, SUP, style({ layout, branchLengths, showBranchLengths: true }), {
          interactive,
          selectedId: 1,
          title: '标题 <x>',
        });
        valid(r.svg);
        assert.ok(r.svg.includes('A &lt;b&gt;&amp;&quot;x&quot;'));
        assert.ok(r.width > 50 && r.height > 50);
      }
    }
  }
});

test('叶子顺序包含全部物种；节点范围正确', () => {
  const r = renderTree(NWK, SUP, style());
  assert.equal(r.leafOrder.length, 7);
  const root = r.nodes.find((n) => n.isRoot)!;
  assert.equal(root.start, 0);
  assert.equal(root.end, 6);
  for (const n of r.nodes.filter((x) => x.isLeaf)) assert.equal(n.start, n.end);
});

test('支持度：每个划分只显示一次，低于阈值不显示', () => {
  const r = renderTree(NWK, SUP, style({ supportThreshold: 50 }));
  const shown = r.nodes.filter((n) => n.support !== undefined);
  assert.equal(shown.length, collectSplits(parseNewick(NWK)).size);
  const r2 = renderTree(NWK, SUP, style({ supportThreshold: 90 }));
  assert.ok(!r2.svg.includes('>88<'));
});

test('外类群定根 + 上色 + 折叠 + 分组标签', () => {
  let s = defaultStyle();
  s = applyStyleCommand(s, { op: 'setRoot', root: { mode: 'outgroup', taxa: ['G'] } });
  const ck = cladeKey(['C', 'D']);
  s = applyStyleCommand(s, { op: 'setColor', key: ck, color: '#ff0000' });
  s = applyStyleCommand(s, { op: 'setCladeLabel', key: ck, text: '分组一' });
  s = applyStyleCommand(s, { op: 'setCollapsed', key: cladeKey(['E', 'F']), value: true });
  const r = renderTree(NWK, SUP, s);
  valid(r.svg);
  assert.equal(r.warnings.length, 0, r.warnings.join());
  assert.ok(r.rootNote.includes('G'));
  assert.ok(r.svg.includes('#FF0000'));
  assert.ok(r.svg.includes('分组一'));
  assert.ok(r.svg.includes('2 个物种'));
  const c = r.nodes.find((n) => !n.isLeaf && keyOfNode(r, n) === ck)!;
  assert.equal(c.color, '#FF0000');
  // G 在最下面
  assert.equal(r.leafOrder[r.leafOrder.length - 1], 'G');
});

test('外类群不是完整分支时给出提示并回退到中点定根', () => {
  const s = applyStyleCommand(defaultStyle(), { op: 'setRoot', root: { mode: 'outgroup', taxa: ['A <b>&"x"', 'G'] } });
  const r = renderTree(NWK, SUP, s);
  assert.equal(r.rootNote, '中点定根');
  assert.ok(r.warnings.some((w) => w.includes('外类群')));
});

test('翻转分支改变叶子顺序但不改变拓扑', () => {
  const before = renderTree(NWK, SUP, style({ ladderize: 'none' }));
  const root = before.nodes.find((n) => n.isRoot)!;
  const s = applyStyleCommand(style({ ladderize: 'none' }), { op: 'flip', key: keyOfNode(before, root) });
  const after = renderTree(NWK, SUP, s);
  assert.notDeepEqual(after.leafOrder, before.leafOrder);
  assert.deepEqual([...after.leafOrder].sort(), [...before.leafOrder].sort());
});

test('改名只影响显示，并且样式在新树上继承', () => {
  let s = applyStyleCommand(defaultStyle(), { op: 'setLabel', name: 'B', label: '新名字' });
  s = applyStyleCommand(s, { op: 'setColor', key: cladeKey(['C', 'D']), color: '#00AA00' });
  // 另一棵树（多了一个物种 H），C+D 仍是一个分支
  const other = '((A:1,B:1):1,((C:1,D:1):1,H:1):1,(E:1,F:1,G:1):1);';
  const r = renderTree(other, {}, s);
  assert.ok(r.svg.includes('新名字'));
  assert.ok(r.svg.includes('#00AA00'));
  assert.equal(r.warnings.length, 0);
});

test('没有分支长度的树自动改为不按比例', () => {
  const r = renderTree('((a,b),(c,d));', {}, defaultStyle());
  valid(r.svg);
  assert.ok(r.warnings.some((w) => w.includes('分支长度')));
});

test('大树（2000 个物种的梯形树）渲染不爆栈且速度可接受', () => {
  let nwk = 't0:1';
  for (let i = 1; i < 2000; i++) nwk = `(${nwk},t${i}:1):1`;
  nwk += ';';
  const t0 = Date.now();
  const r = renderTree(nwk, {}, defaultStyle(), { interactive: true });
  assert.equal(r.leafOrder.length, 2000);
  assert.ok(Date.now() - t0 < 5000);
  // 读写也不能爆栈
  assert.equal(toNewick(parseNewick(nwk)).length > 0, true);
});

test('样式命令输入校验', () => {
  const s = defaultStyle();
  assert.throws(() => applyStyleCommand(s, { op: 'setColor', key: 'A', color: 'red' }), UserError);
  assert.throws(() => applyStyleCommand(s, { op: 'setOption', key: 'fontSize', value: 999 }), UserError);
  assert.throws(() => applyStyleCommand(s, { op: 'setOption', key: 'nope' as any, value: 1 }), UserError);
  assert.throws(() => applyStyleCommand(s, { op: 'setLabel', name: 'A', label: 'x'.repeat(500) }), UserError);
  assert.throws(() => applyStyleCommand(s, { op: 'bogus' } as any), UserError);
  assert.throws(() => applyStyleCommand(s, { op: 'setRoot', root: { mode: 'outgroup', taxa: [] } }), UserError);
  // 原对象不被修改
  applyStyleCommand(s, { op: 'setColor', key: 'A', color: '#123456' });
  assert.deepEqual(s.colors, {});
});

test('损坏的样式数据也能安全打开', () => {
  const s = sanitizeStyle({ fontSize: 'huge', colors: { A: 'red', B: '#112233' }, root: { mode: 'outgroup', taxa: 5 }, flipped: [1, 'x'] });
  assert.equal(s.fontSize, defaultStyle().fontSize);
  assert.deepEqual(s.colors, { B: '#112233' });
  assert.deepEqual(s.root, { mode: 'midpoint' });
  assert.deepEqual(s.flipped, ['x']);
  assert.deepEqual(sanitizeStyle(null), defaultStyle());
});

test('分组标签在两种布局里都会画出来', () => {
  let s = applyStyleCommand(defaultStyle(), { op: 'setCladeLabel', key: cladeKey(['C', 'D']), text: '类群甲' });
  for (const layout of ['rectangular', 'circular'] as const) {
    s = applyStyleCommand(s, { op: 'setOption', key: 'layout', value: layout });
    const r = renderTree(NWK, SUP, s);
    valid(r.svg);
    assert.ok(r.svg.includes('类群甲'), layout);
  }
});
