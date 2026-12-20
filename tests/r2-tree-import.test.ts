// 第 2 轮：树的导入与解析（下划线、双值支持度、比例换算、FigTree/MrBayes 注释、引号内方括号、保留原根、名字对不上的报告）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../app/store.ts';
import { Service } from '../app/service.ts';
import { parseNewick, toNewick, leafNames, rootAtMidpoint, sameTopology, cladeKey, splitKey } from '../core/tree.ts';
import { parseTreeFile, extractSupports, matchTaxa } from '../core/treeimport.ts';
import { applyRootStyle, renderTree } from '../core/render.ts';
import { defaultStyle } from '../core/style.ts';

const BIRDS = ['Gallus_gallus', 'Meleagris_gallopavo', 'Coturnix_japonica', 'Anas_platyrhynchos', 'Passer_domesticus', 'Taeniopygia_guttata', 'Corvus_corax', 'Pica_pica'];
// 合成序列（等长，视为已比对）
const FASTA = BIRDS.map((n, i) => `>${n}\n${'ACGTTGCA'.repeat(3)}${'ACGT'[i % 4]}${'TGCA'[(i >> 1) % 4]}`).join('\n') + '\n';
const FASTA_SPACES = FASTA.replace(/_/g, ' ');

const SUPPORT_SCALE =
  '((((Gallus_gallus:0.04,Meleagris_gallopavo:0.06)95:0.03,Coturnix_japonica:0.09)1:0.02,Anas_platyrhynchos:0.17)88:0.02,((Passer_domesticus:0.07,Taeniopygia_guttata:0.07)100:0.04,(Corvus_corax:0.05,Pica_pica:0.08)72:0.05)60:0.02);';
const SHALRT_UFBOOT =
  '((((Gallus_gallus:0.04,Meleagris_gallopavo:0.06)85.3/95:0.03,Coturnix_japonica:0.09)70/99:0.02,Anas_platyrhynchos:0.17)/88:0.02,((Passer_domesticus:0.07,Taeniopygia_guttata:0.07)100/100:0.04,(Corvus_corax:0.05,Pica_pica:0.08)12/72:0.05):0.02);';
const TRANSLATE_NEX = `#NEXUS
begin taxa;
  dimensions ntax=8;
  taxlabels Gallus_gallus Meleagris_gallopavo Coturnix_japonica Anas_platyrhynchos Passer_domesticus Taeniopygia_guttata Corvus_corax Pica_pica;
end;
begin trees;
  translate
    1 Gallus_gallus,
    2 Meleagris_gallopavo,
    3 Coturnix_japonica,
    4 Anas_platyrhynchos,
    5 Passer_domesticus,
    6 Taeniopygia_guttata,
    7 Corvus_corax,
    8 Pica_pica
  ;
  tree tree1 = [&U] ((((1:0.04,2:0.06):0.03,3:0.09):0.02,4:0.17):0.02,((5:0.07,6:0.07):0.04,(7:0.05,8:0.08):0.05):0.02);
end;
`;
const FIGTREE = `#NEXUS
begin taxa;
	dimensions ntax=8;
	taxlabels
	'Gallus gallus'
	'Meleagris gallopavo'
	'Coturnix japonica'
	'Anas platyrhynchos'
	'Passer domesticus'
	'Taeniopygia guttata'
	'Corvus corax'
	'Pica pica'
;
end;

begin trees;
	tree tree_1 = [&R] (((('Gallus gallus'[&!color=#ff0000]:0.04,'Meleagris gallopavo':0.06)[&label=95,!color=#0000ff]:0.03,'Coturnix japonica':0.09)[&label=80]:0.02,'Anas platyrhynchos':0.17)[&label=99]:0.02,(('Passer domesticus':0.07,'Taeniopygia guttata':0.07)[&label=100]:0.04,('Corvus corax':0.05,'Pica pica':0.08)[&label=70]:0.05):0.02);
end;

begin figtree;
	set appearance.backgroundColorAttribute="Default";
	set branchLabels.displayAttribute="label";
end;
`;
const MRBAYES = `#NEXUS
begin trees;
   translate
      1 Gallus_gallus,
      2 Meleagris_gallopavo,
      3 Coturnix_japonica,
      4 Anas_platyrhynchos,
      5 Passer_domesticus,
      6 Taeniopygia_guttata,
      7 Corvus_corax,
      8 Pica_pica;
   tree con_50_majrule = [&U] (1[&prob=1.0]:0.04,2:0.06,(3:0.09,(4:0.17,((5:0.07,6:0.07)[&prob=0.98]:0.04,(7:0.05,8:0.08)[&prob=0.65]:0.05)[&prob=1.0]:0.02)[&prob=0.9]:0.02)[&prob=0.77]:0.03);
end;
`;
const QUOTED = "(('Gallus gallus':0.1,'Meleagris_gallopavo':0.1):0.1,'Coturnix (japonica)':0.2,'Anas [platy]':0.3,'O''Brien sp.':0.2);";
const POLYTOMY = '(Gallus_gallus,Meleagris_gallopavo,Coturnix_japonica,(Anas_platyrhynchos,Passer_domesticus,Taeniopygia_guttata,Corvus_corax),Pica_pica);';
const MISMATCH = '(((Gallus_gallus:0.04,Meleagris_gallopavo:0.06):0.03,Coturnix_japonica:0.09):0.02,Anas_platyrhynchos:0.17,(Homo_sapiens:0.1,Mus_musculus:0.1):0.2);';

let dir: string;
let svc: Service;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'phylo-r2-tree-'));
  svc = new Service(new Store(dir));
});
after(() => {
  svc.jobs.cancelAll();
  rmSync(dir, { recursive: true, force: true });
});

const ALL = [...BIRDS].sort();
const key = (names: string[]) => splitKey(new Set(names), ALL);
const withSeqs = (fasta = FASTA) => {
  const p = svc.createProject('r2');
  svc.importSequences(p.id, fasta, 'birds.fasta');
  return p.id;
};

test('不带引号的下划线保持原样，导入后与序列名一致，比较时能找到共有物种', () => {
  assert.deepEqual(leafNames(parseNewick('(Gallus_gallus,Pica_pica,Corvus_corax);')), ['Gallus_gallus', 'Pica_pica', 'Corvus_corax']);
  const id = withSeqs();
  const a = svc.importTreeReport(id, SUPPORT_SCALE, 'support_scale.nwk');
  assert.deepEqual(leafNames(parseNewick(a.tree.newick)).sort(), ALL);
  assert.deepEqual(a.warnings.filter((w) => /对不上|不完全一致/.test(w)), []);
  const b = svc.importTreeReport(id, TRANSLATE_NEX, 'translate.nex');
  // NEXUS 的 TRANSLATE 表与 Newick 一致：名字保持下划线
  assert.deepEqual(leafNames(parseNewick(b.tree.newick)).sort(), ALL);
  const cmp = svc.compare(id, a.tree.id, b.tree.id);
  assert.equal(cmp.commonTaxa, 8);
  assert.ok(cmp.same);
});

test('只差下划线/空格或大小写时自动对应到序列名并提示', () => {
  const id = withSeqs(FASTA_SPACES);
  const r = svc.importTreeReport(id, SUPPORT_SCALE, 'support_scale.nwk');
  const names = leafNames(parseNewick(r.tree.newick)).sort();
  assert.deepEqual(names, ALL.map((x) => x.replace(/_/g, ' ')));
  assert.ok(r.warnings.some((w) => w.includes('8 个物种名') && w.includes('已改为序列中的名字')), r.warnings.join('\n'));
  // 支持度键用的是对应后的名字
  assert.equal(r.tree.supports[splitKey(new Set(['Gallus gallus', 'Meleagris gallopavo']), names)], 95);
  // 大小写
  const m = matchTaxa(['gallus_GALLUS', 'Pica_pica'], ['Gallus gallus', 'Pica_pica']);
  assert.deepEqual([...m.renames], [['gallus_GALLUS', 'Gallus gallus']]);
  // 有歧义时不自动对应
  const amb = matchTaxa(['A_b'], ['A b', 'a B']);
  assert.equal(amb.renames.size, 0);
  // FigTree 文件（引号内是空格）对应到带下划线的序列名
  const id2 = withSeqs();
  const f = svc.importTreeReport(id2, FIGTREE, 'figtree.tre');
  assert.deepEqual(leafNames(parseNewick(f.tree.newick)).sort(), ALL);
});

test('IQ-TREE 双值支持度“85.3/95”：保存两组，默认显示最后一个（UFBoot），可切换', () => {
  const id = withSeqs();
  const r = svc.importTreeReport(id, SHALRT_UFBOOT, 'shalrt_ufboot.nwk');
  assert.equal(r.supportSets.length, 2);
  assert.equal(r.supportChoice, 'label/1');
  const gm = key(['Gallus_gallus', 'Meleagris_gallopavo']);
  const gmc = key(['Gallus_gallus', 'Meleagris_gallopavo', 'Coturnix_japonica']);
  const cp = key(['Corvus_corax', 'Pica_pica']);
  const gmca = key(['Gallus_gallus', 'Meleagris_gallopavo', 'Coturnix_japonica', 'Anas_platyrhynchos']);
  assert.equal(r.tree.supports[gm], 95);
  assert.equal(r.tree.supports[gmc], 99);
  assert.equal(r.tree.supports[cp], 72);
  assert.equal(r.tree.supports[gmca], 88); // “/88”：只有第二个值
  assert.ok(r.tree.warnings.some((w) => w.includes('SH-aLRT/UFBoot') && w.includes('当前显示第 2 个值（UFBoot）')), r.tree.warnings.join('\n'));
  assert.ok(r.warnings.some((w) => w.includes('当前显示')));
  const sum = svc.summary(id).trees.find((t) => t.id === r.tree.id)!;
  assert.deepEqual(sum.supportSets.map((x) => x.id), ['label/0', 'label/1']);
  assert.equal(sum.supportChoice, 'label/1');

  svc.setTreeSupport(id, r.tree.id, 'label/0');
  const t = svc.store.read(id).trees.find((x) => x.id === r.tree.id)!;
  assert.equal(t.supports[gm], 85);
  assert.equal(t.supports[cp], 12);
  assert.equal(t.supports[gmca], undefined); // SH-aLRT 缺失
  assert.ok(t.warnings.some((w) => w.includes('当前显示第 1 个值（SH-aLRT）')));
  assert.equal(t.warnings.filter((w) => w.includes('当前显示')).length, 1);
  assert.throws(() => svc.setTreeSupport(id, r.tree.id, 'nope'), /没有这组支持度/);

  // 导入时直接选择（MCP 参数）
  const r2 = svc.importTreeReport(id, SHALRT_UFBOOT, 'x.nwk', 'ai', { support: 1 });
  assert.equal(r2.supportChoice, 'label/0');
  assert.equal(r2.tree.supports[gm], 85);
  assert.throws(() => svc.importTreeReport(id, SHALRT_UFBOOT, 'x.nwk', 'ai', { support: 3 }), /1 到 2/);

  // 项目文件往返保留多组支持度
  const copy = svc.importProject(svc.exportProject(id));
  const ct = copy.trees.find((x) => x.name === t.name && x.supportChoice === 'label/0')!;
  assert.ok(ct && ct.supportSets?.length === 2);
});

test('支持度比例按整棵树判断：0–100 的树里值为 1 的节点仍显示 1', () => {
  const id = withSeqs();
  const r = svc.importTreeReport(id, SUPPORT_SCALE, 'support_scale.nwk');
  assert.equal(r.tree.supports[key(['Gallus_gallus', 'Meleagris_gallopavo', 'Coturnix_japonica'])], 1);
  assert.equal(r.tree.supports[key(['Gallus_gallus', 'Meleagris_gallopavo'])], 95);
  // 全部 ≤ 1：视为比例
  const e = extractSupports(parseNewick('((a,b)0.95,(c,d)1,e);'));
  assert.deepEqual(Object.values(e.sets[0].values).sort(), [100, 95]);
  assert.ok(e.notes.some((x) => x.includes('比例')));
});

test('FigTree [&label=…] 与 MrBayes [&prob=…] 注释读作支持度', () => {
  const id = withSeqs();
  const f = svc.importTreeReport(id, FIGTREE, 'figtree.tre');
  assert.equal(f.tree.supports[key(['Gallus_gallus', 'Meleagris_gallopavo'])], 95);
  assert.equal(f.tree.supports[key(['Corvus_corax', 'Pica_pica'])], 70);
  assert.equal(Object.keys(f.tree.supports).length, 5);
  const m = svc.importTreeReport(id, MRBAYES, 'mrbayes_con.tre');
  assert.equal(m.tree.supports[key(['Passer_domesticus', 'Taeniopygia_guttata'])], 98);
  assert.equal(m.tree.supports[key(['Corvus_corax', 'Pica_pica'])], 65);
  assert.equal(m.tree.supports[key(['Gallus_gallus', 'Meleagris_gallopavo'])], 77);
  assert.ok(m.warnings.some((w) => w.includes('后验概率')));
  // BEAST 风格：花括号里的逗号、引号值；NHX 的 B
  const b = extractSupports(parseNewick('((a:1,b:1)[&height_95%_HPD={0.1,0.2},posterior=0.99]:1,(c:1,d:1)[&posterior=0.5]:1,e:1);'));
  assert.equal(b.sets[0].id, 'attr/posterior');
  assert.deepEqual(Object.values(b.sets[0].values).sort(), [50, 99]);
  const nhx = extractSupports(parseNewick('((a,b)[&&NHX:B=87:S=x],(c,d)[&&NHX:B=60],e);'));
  assert.deepEqual(Object.values(nhx.sets[0].values).sort(), [60, 87]);
  // MrBayes 的 prob 与 prob(percent) 相同时不重复列出
  const dup = extractSupports(parseNewick('((a,b)[&prob=0.9,prob(percent)="90"],(c,d)[&prob=1,prob(percent)="100"],e);'));
  assert.equal(dup.sets.length, 1);
});

test('引号内的方括号不当作注释；导出 Newick 仍然合法', () => {
  const t = parseNewick(QUOTED);
  assert.deepEqual(leafNames(t), ['Gallus gallus', 'Meleagris_gallopavo', 'Coturnix (japonica)', 'Anas [platy]', "O'Brien sp."]);
  const back = parseNewick(toNewick(t));
  assert.deepEqual(leafNames(back), leafNames(t));
  const p = svc.createProject('quoted');
  svc.importTree(p.id, QUOTED, 'quoted.nwk');
  const out = svc.exportNewick(p.id);
  assert.deepEqual(leafNames(parseNewick(out)).sort(), leafNames(t).sort());
  // 引号外的注释照常去掉；没有闭合的注释给出错误
  assert.deepEqual(leafNames(parseNewick('(a[x],b[y [nested]],c);')), ['a', 'b', 'c']);
  assert.throws(() => parseNewick('(a,b[oops,c);'), /方括号/);
});

test('导入的树默认按原样显示根；不覆盖用户设置的外类群或中点定根', () => {
  const id = withSeqs();
  svc.importTree(id, SUPPORT_SCALE, 'a.nwk');
  let p = svc.store.read(id);
  assert.deepEqual(p.style.root, { mode: 'asis' });
  // 原样：根的两个孩子与文件一致
  const shown = applyRootStyle(parseNewick(p.trees[0].newick), p.style).tree;
  const sides = shown.children.map((c) => leafNames(c).sort().join(','));
  assert.ok(sides.includes(['Anas_platyrhynchos', 'Coturnix_japonica', 'Gallus_gallus', 'Meleagris_gallopavo'].join(',')));
  assert.ok(renderTree(p.trees[0].newick, p.trees[0].supports, p.style).rootNote.includes('原样'));

  // 建出的树（无根）用中点定根；切回导入的树又按原样
  svc.store.update(id, (q) => {
    q.trees.push({ ...q.trees[0], id: 't_built', name: '建出的树', source: 'built' });
  });
  svc.setActiveTree(id, 't_built');
  assert.equal(svc.store.read(id).style.root.mode, 'midpoint');
  svc.setActiveTree(id, p.trees[0].id);
  assert.equal(svc.store.read(id).style.root.mode, 'asis');

  // 用户选了外类群：导入新树不改变
  svc.style(id, [{ op: 'setRoot', root: { mode: 'outgroup', taxa: ['Pica_pica'] } }]);
  svc.importTree(id, TRANSLATE_NEX, 'b.nex');
  p = svc.store.read(id);
  assert.deepEqual(p.style.root, { mode: 'outgroup', taxa: ['Pica_pica'] });

  // 用户明确选了中点定根（即使与默认相同）：之后导入也不改变
  const id2 = withSeqs();
  svc.style(id2, [{ op: 'setRoot', root: { mode: 'midpoint' } }]);
  svc.importTree(id2, SUPPORT_SCALE, 'a.nwk');
  assert.equal(svc.store.read(id2).style.root.mode, 'midpoint');

  // 撤销 / 恢复默认样式后，未明确选择时根仍随当前树
  const id3 = withSeqs();
  svc.importTree(id3, SUPPORT_SCALE, 'a.nwk');
  svc.style(id3, [{ op: 'setColor', key: cladeKey(['Pica_pica', 'Corvus_corax']), color: '#FF0000' }]);
  svc.undo(id3);
  assert.equal(svc.store.read(id3).style.root.mode, 'asis');
  svc.style(id3, [{ op: 'setColor', key: cladeKey(['Pica_pica', 'Corvus_corax']), color: '#FF0000' }]);
  svc.style(id3, [{ op: 'reset' }]);
  assert.equal(svc.store.read(id3).style.root.mode, 'asis');
});

test('没有分支长度的多分叉树：中点定根不会把某个叶子单独放在根的一侧', () => {
  const t = parseNewick(POLYTOMY);
  const r = rootAtMidpoint(t);
  assert.ok(sameTopology(t, r));
  for (const c of r.children) assert.ok(c.children.length > 0, `根的孩子是叶子：${c.name}`);
  // 星形树：中点就在中心节点上，直接以它为根
  const star = rootAtMidpoint(parseNewick('(a:1,b:1,c:1,d:1);'));
  assert.equal(star.children.length, 4);
  const star0 = rootAtMidpoint(parseNewick('(a,b,c);'));
  assert.equal(star0.children.length, 3);
  // 原有行为：有分支长度时在最长路径中点所在的边上定根
  const m = rootAtMidpoint(parseNewick('((a:1,b:5):1,c:2,d:1);'));
  assert.equal(m.children.length, 2);
  // 服务层默认保留原根，并能正常渲染
  const p = svc.createProject('poly');
  svc.importTree(p.id, POLYTOMY, 'polytomy_topo.nwk');
  const res = svc.render(p.id).result;
  assert.ok(res.svg.includes('<svg'));
});

test('树和序列的物种名对不上时给出清楚的报告', () => {
  const id = withSeqs();
  const r = svc.importTreeReport(id, MISMATCH, 'mismatch.nwk');
  const w = r.warnings.find((x) => x.includes('不完全一致'));
  assert.ok(w, r.warnings.join('\n'));
  assert.match(w!, /共有 4 个/);
  assert.match(w!, /只在树中 2 个/);
  assert.match(w!, /只在序列中 4 个/);
  assert.match(w!, /Homo_sapiens/);
  assert.match(w!, /Passer_domesticus/);
  // 完全对不上
  const r2 = svc.importTreeReport(id, '((x1,x2),(x3,x4));', 'none.nwk');
  assert.ok(r2.warnings.some((x) => x.includes('完全对不上')), r2.warnings.join('\n'));
  // 没有序列时不报告
  const p = svc.createProject('noseq');
  assert.deepEqual(svc.importTreeReport(p.id, MISMATCH, 'm.nwk').warnings, []);
});

test('NEXUS：多棵树只取第一棵并提示；引号名字的 TRANSLATE；缺少 TREE 语句报错', () => {
  const nex = `#NEXUS\nbegin trees;\n translate 1 'Anas [platy]', 2 'O''Brien sp.', 3 Pica_pica;\n tree a = [&R] ((1,2),3);\n tree b = ((1,3),2);\nend;`;
  const r = parseTreeFile(nex);
  assert.deepEqual(leafNames(r.tree), ['Anas [platy]', "O'Brien sp.", 'Pica_pica']);
  assert.ok(r.notes.some((x) => x.includes('2 棵树')));
  assert.throws(() => parseTreeFile('#NEXUS\nbegin taxa;\nend;'), /没有找到树/);
  // 树名里有等号以外的字符、tree * 写法
  assert.deepEqual(leafNames(parseTreeFile('#NEXUS\nBEGIN TREES;\nTREE * PAUP_1 = [&U] (a,(b,c));\nEND;').tree), ['a', 'b', 'c']);
  // 以注释开头的 Newick
  assert.deepEqual(leafNames(parseTreeFile('[&R] ((a,b),c);').tree), ['a', 'b', 'c']);
});
