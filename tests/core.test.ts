import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSequenceFile, toFasta } from '../core/seqio.ts';
import {
  parseNewick,
  toNewick,
  leafNames,
  rootWithOutgroup,
  rootAtMidpoint,
  sameTopology,
  rfDistance,
  collectSplits,
} from '../core/tree.ts';
import { encode, baseWeights, distanceMatrix, neighborJoining } from '../core/distance.ts';
import { pairAlign, centerStarAlign, BLOSUM62 } from '../core/align.ts';
import { runNj } from '../core/njbuild.ts';
import { simulateDna, EXAMPLE_TRUE_TREE, exampleDataset } from '../core/simulate.ts';
import { UserError } from '../core/util.ts';

// ---------- 文件读取 ----------

test('FASTA：多行序列、小写、U→T、空行', () => {
  const r = parseSequenceFile('>s1 human\nacgu\nACGT\n\n>s2\nACGTACGT\n>s3\nACG-ACGT\n');
  assert.equal(r.format, 'FASTA');
  assert.equal(r.type, 'dna');
  assert.deepEqual(r.sequences.map((s) => s.seq), ['ACGTACGT', 'ACGTACGT', 'ACG-ACGT']);
  assert.equal(r.sequences[0].name, 's1 human');
  assert.equal(r.aligned, true);
});

test('FASTA：Windows 换行和 BOM', () => {
  const r = parseSequenceFile('﻿>a\r\nACGT\r\n>b\r\nACGA\r\n');
  assert.equal(r.sequences.length, 2);
  assert.equal(r.sequences[1].seq, 'ACGA');
});

test('FASTA：重名自动改名并提示', () => {
  const r = parseSequenceFile('>x\nACGT\n>x\nACGT\n>x\nACGA\n');
  assert.deepEqual(r.sequences.map((s) => s.name), ['x', 'x (2)', 'x (3)']);
  assert.equal(r.warnings.length, 2);
});

test('蛋白质识别', () => {
  const r = parseSequenceFile('>p1\nMKTLLVAGGW\n>p2\nMKTLIVAGHW\n');
  assert.equal(r.type, 'protein');
});

test('非法字符给出清楚的错误', () => {
  assert.throws(() => parseSequenceFile('>a\nACGT%\n>b\nACGT\n'), (e: Error) => {
    return e instanceof UserError && e.message.includes('“a”') && e.message.includes('%');
  });
});

test('空序列、空文件、未知格式', () => {
  assert.throws(() => parseSequenceFile(''), UserError);
  assert.throws(() => parseSequenceFile('>a\n\n>b\nACGT'), /空的/);
  assert.throws(() => parseSequenceFile('hello world'), /无法识别/);
});

test('PHYLIP：顺序和交错格式', () => {
  const seq = parseSequenceFile('3 8\nalpha ACGTACGT\nbeta  ACGTACGA\ngamma ACGTACGC\n');
  assert.equal(seq.format, 'PHYLIP');
  assert.equal(seq.sequences[2].seq, 'ACGTACGC');
  const inter = parseSequenceFile('2 8\nalpha ACGT\nbeta  ACGA\n\nACGT\nACGT\n');
  assert.deepEqual(inter.sequences.map((s) => s.seq), ['ACGTACGT', 'ACGAACGT']);
  assert.throws(() => parseSequenceFile('2 9\na ACGT\nb ACGT\n'), /对不上/);
});

test('NEXUS：带注释、引号名、交错', () => {
  const nex = `#NEXUS
begin data; dimensions ntax=2 nchar=8; format datatype=dna gap=- interleave;
matrix
'Homo sapiens' ACGT [comment]
Pan ACGA
'Homo sapiens' ACGT
Pan ACGT
;
end;`;
  const r = parseSequenceFile(nex);
  assert.equal(r.format, 'NEXUS');
  assert.deepEqual(r.sequences.map((s) => s.name), ['Homo sapiens', 'Pan']);
  assert.equal(r.sequences[0].seq, 'ACGTACGT');
});

test('MEGA 格式', () => {
  const meg = `#mega
!Title Test;
!Format DataType=DNA
  indel=-;
#Homo_sapiens ACGTACGT
#Pan_troglodytes ACGTACGA
`;
  const r = parseSequenceFile(meg);
  assert.equal(r.format, 'MEGA');
  assert.deepEqual(r.sequences.map((s) => s.name), ['Homo sapiens', 'Pan troglodytes']);
  assert.equal(r.sequences[1].seq, 'ACGTACGA');
});

test('FASTA 往返', () => {
  const r = parseSequenceFile(toFasta([{ name: 'a b', seq: 'A'.repeat(150) }, { name: 'c', seq: 'C'.repeat(150) }]));
  assert.equal(r.sequences[0].seq.length, 150);
});

// ---------- 树 ----------

test('Newick 读写往返（引号、下划线、支持度、科学计数法）', () => {
  const t = parseNewick("(('Homo sapiens':0.1,Pan_troglodytes:2e-3)95:0.05,Gorilla:0.2,'O''Brien':0);");
  // 不带引号的下划线保持原样（与 IQ-TREE 等软件输出的名字、序列名一致）
  assert.deepEqual(leafNames(t), ['Homo sapiens', 'Pan_troglodytes', 'Gorilla', "O'Brien"]);
  assert.equal(t.children[0].label, '95');
  const back = parseNewick(toNewick(t));
  assert.deepEqual(leafNames(back), leafNames(t));
  assert.equal(back.children[0].children[1].length, 0.002);
});

test('Newick 错误信息', () => {
  assert.throws(() => parseNewick('((a,b),c'), UserError);
  assert.throws(() => parseNewick('(a,a);'), /重复/);
  assert.throws(() => parseNewick('(a:x,b);'), /不是数字/);
});

test('外类群定根后拓扑不变、外类群在根的一侧', () => {
  const t = parseNewick('((a:1,b:1):1,(c:1,d:1):1,e:2);');
  const r = rootWithOutgroup(t, ['e'])!;
  assert.ok(r);
  assert.equal(r.children.length, 2);
  assert.deepEqual(leafNames(r.children[1]), ['e']);
  assert.ok(sameTopology(t, r));
  const r2 = rootWithOutgroup(t, ['c', 'd'])!;
  assert.deepEqual(leafNames(r2.children[1]).sort(), ['c', 'd']);
  assert.equal(rootWithOutgroup(t, ['a', 'c']), null); // 不是一个分支
  assert.equal(rootWithOutgroup(t, ['zzz']), null);
});

test('中点定根：根到两侧最远叶子距离相等', () => {
  const t = parseNewick('((a:1,b:5):1,c:2,d:1);');
  const r = rootAtMidpoint(t);
  const depth = (n: any, d = 0): number[] =>
    n.children.length ? n.children.flatMap((c: any) => depth(c, d + (c.length ?? 0))) : [d];
  const left = Math.max(...depth(r.children[0], r.children[0].length));
  const right = Math.max(...depth(r.children[1], r.children[1].length));
  assert.ok(Math.abs(left - right) < 1e-9, `${left} vs ${right}`);
  assert.ok(sameTopology(t, r));
});

test('拓扑比较与 RF 距离', () => {
  const a = parseNewick('((a,b),(c,d),e);');
  const b = parseNewick('((b,a),e,(d,c));');
  const c = parseNewick('((a,c),(b,d),e);');
  assert.ok(sameTopology(a, b));
  assert.equal(rfDistance(a, c), 4);
});

// ---------- 距离与 NJ ----------

test('距离：p / JC69 / K2P 数值正确', () => {
  const enc = encode(['AAAAAAAAAA', 'AAAAAAAAGC'], 'dna');
  const w = baseWeights(enc, 'pairwise');
  assert.ok(Math.abs(distanceMatrix(enc, w, 'p').D[1] - 0.2) < 1e-12);
  const jc = -0.75 * Math.log(1 - (4 / 3) * 0.2);
  assert.ok(Math.abs(distanceMatrix(enc, w, 'jc69').D[1] - jc) < 1e-12);
  // P = 0.1（A→G 转换），Q = 0.1（A→C 颠换）
  const k2p = -0.5 * Math.log(1 - 0.2 - 0.1) - 0.25 * Math.log(1 - 0.2);
  assert.ok(Math.abs(distanceMatrix(enc, w, 'k2p').D[1] - k2p) < 1e-12);
});

test('距离：缺口的成对删除与完全删除', () => {
  const enc = encode(['AC-T', 'ACGA', 'A-GT'], 'dna');
  const pw = distanceMatrix(enc, baseWeights(enc, 'pairwise'), 'p').D;
  assert.ok(Math.abs(pw[1] - 1 / 3) < 1e-12); // a vs b：比较 A,C,T 三位，1 处不同
  const cw = distanceMatrix(enc, baseWeights(enc, 'complete'), 'p').D;
  assert.ok(Math.abs(cw[1] - 0.5) < 1e-12); // 只剩第 1、4 列
});

test('距离：饱和时报告失败而不是给出错误数字', () => {
  const enc = encode(['ACGTACGT', 'CATGCATG'], 'dna');
  const { failures } = distanceMatrix(enc, baseWeights(enc, 'pairwise'), 'jc69');
  assert.equal(failures.length, 1);
});

test('NJ：可加性距离矩阵能精确还原树', () => {
  // 来自 ((a:2,b:3):4,c:5,d:6) 的可加距离
  const t = parseNewick('((a:2,b:3):4,(c:5,d:6):1,e:7);');
  const names = ['a', 'b', 'c', 'd', 'e'];
  const path = (x: string, y: string) => {
    // 用树计算两叶之间的距离
    const anc = (n: any, name: string, acc: any[] = []): any[] | null => {
      if (!n.children.length) return n.name === name ? [...acc, n] : null;
      for (const c of n.children) {
        const r = anc(c, name, [...acc, n]);
        if (r) return r;
      }
      return null;
    };
    const px = anc(t, x)!;
    const py = anc(t, y)!;
    let k = 0;
    while (k < px.length && k < py.length && px[k] === py[k]) k++;
    let d = 0;
    for (let q = k; q < px.length; q++) d += px[q].length ?? 0;
    for (let q = k; q < py.length; q++) d += py[q].length ?? 0;
    return d;
  };
  const D = new Float64Array(25);
  for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) D[i * 5 + j] = i === j ? 0 : path(names[i], names[j]);
  const nj = neighborJoining(names, D);
  assert.ok(sameTopology(nj, t));
  // 总树长应一致
  const total = (n: any): number => n.children.reduce((s: number, c: any) => s + (c.length ?? 0) + total(c), 0);
  assert.ok(Math.abs(total(nj) - total(t)) < 1e-9);
});

// ---------- 比对 ----------

test('BLOSUM62 对称', () => {
  for (let i = 0; i < 20; i++) for (let j = 0; j < 20; j++) assert.equal(BLOSUM62[i][j], BLOSUM62[j][i]);
});

test('两两比对：插入缺失位置正确，去掉缺口后等于原序列', () => {
  const [a, b] = pairAlign('ACGTACGTACGTAAACCCGGGTTT', 'ACGTACGTACGTCCCGGGTTT', 'dna');
  assert.equal(a.length, b.length);
  assert.equal(a.replace(/-/g, ''), 'ACGTACGTACGTAAACCCGGGTTT');
  assert.equal(b.replace(/-/g, ''), 'ACGTACGTACGTCCCGGGTTT');
  assert.equal((b.match(/-/g) ?? []).length, 3);
});

test('多序列比对：模拟数据去缺口后等于原序列，且能建出正确的树', () => {
  const { unaligned } = simulateDna(EXAMPLE_TRUE_TREE, 600, 7, 0.3);
  const aln = centerStarAlign(unaligned, 'dna');
  const L = aln[0].seq.length;
  for (let i = 0; i < aln.length; i++) {
    assert.equal(aln[i].seq.length, L);
    assert.equal(aln[i].seq.replace(/-/g, ''), unaligned[i].seq);
  }
  const out = runNj({
    names: aln.map((s) => s.name),
    rows: aln.map((s) => s.seq),
    type: 'dna',
    model: 'jc69',
    gaps: 'pairwise',
    bootstrap: 0,
    seed: 1,
  });
  assert.ok(rfDistance(parseNewick(out.newick), parseNewick(EXAMPLE_TRUE_TREE)) <= 2);
});

// ---------- 完整 NJ 流程 ----------

test('NJ + 自展：真实比对上还原真树，支持度在 0–100，种子可复现', () => {
  const { aligned } = simulateDna(EXAMPLE_TRUE_TREE, 1500, 3);
  const inp = {
    names: aligned.map((s) => s.name),
    rows: aligned.map((s) => s.seq),
    type: 'dna' as const,
    model: 'k2p' as const,
    gaps: 'pairwise' as const,
    bootstrap: 100,
    seed: 42,
  };
  const a = runNj(inp);
  const b = runNj(inp);
  assert.ok(sameTopology(parseNewick(a.newick), parseNewick(EXAMPLE_TRUE_TREE)));
  assert.deepEqual(a.supports, b.supports);
  const vals = Object.values(a.supports);
  assert.equal(vals.length, collectSplits(parseNewick(a.newick)).size);
  assert.ok(vals.every((v) => v >= 0 && v <= 100));
  assert.ok(vals.filter((v) => v >= 70).length >= vals.length - 1);
});

test('NJ 输入校验', () => {
  const base = { names: ['a', 'b', 'c'], rows: ['ACGT', 'ACGA', 'ACG'], type: 'dna' as const, model: 'p' as const, gaps: 'pairwise' as const, bootstrap: 0, seed: 1 };
  assert.throws(() => runNj(base), /还没有比对/);
  assert.throws(() => runNj({ ...base, rows: ['ACGT', 'ACGA', 'ACGC'], model: 'poisson' }), /Poisson/);
  assert.throws(() => runNj({ ...base, names: ['a', 'b'], rows: ['A', 'A'] }), /至少需要 3/);
  assert.throws(
    () => runNj({ ...base, rows: ['A-', '-A', 'AA'], gaps: 'complete' }),
    /没有剩下任何位点/,
  );
});

test('示例数据可用', () => {
  const ex = exampleDataset();
  assert.equal(ex.length, 10);
  assert.ok(new Set(ex.map((s) => s.seq.length)).size > 1, '示例数据应该是未比对的');
});
