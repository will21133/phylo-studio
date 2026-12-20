import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parseSequenceFile } from '../core/seqio.ts';
import { UserError } from '../core/util.ts';
import { Store } from '../app/store.ts';
import { Service } from '../app/service.ts';
import { makeServer } from '../app/server.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let dir: string;
let svc: Service;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'phylo-r2-seqio-'));
  svc = new Service(new Store(dir));
});
after(() => {
  svc.jobs.cancelAll();
  rmSync(dir, { recursive: true, force: true });
});

// 8 种鸟类的合成片段（60 位点），作为各格式的期望结果
const BIRDS: [string, string][] = [
  ['Gallus_gallus', 'GAGCCCAGTAAACCCCTCTGACTGGCCGAATAGGGATATAGGCAAAGAAATGTGCGGCGA'],
  ['Meleagris_gallopavo', 'AAGCCCAATAAACCCCTTTGACTGGCCGAATCAGGATTTAGGCAACGACATGTGCGGCAA'],
  ['Coturnix_japonica', 'AAGCCCAATAACCCACTCTGGCTGGCTGAATAGGGATACAAGCAACGACATGTGCCACAA'],
  ['Anas_platyrhynchos', 'AGGCCCAATAAACCATTCGAACTGGCCGAATAGGGATATCGTCAACGACATGTGCGGCGA'],
  ['Passer_domesticus', 'AAGCCCAATTAACCACTCTGACAGGCCGAATGGGTACACAGTCAACGACATGTGCGACGA'],
  ['Taeniopygia_guttata', 'AAGCCAAATTAGCCACTCTGACAGGCCGAATAGGGAGATAGTCAACGACATGTGCGACGA'],
  ['Corvus_corax', 'AGGCTCAATTAACCACTCTGAATGGCCGAACAGGGATAAAGGCAACGAAATGTGCGGCCA'],
  ['Pica_pica', 'AGGCTCAATTGACTACTCTGAATGGCCGAACGGGGATGAAGGCAGCGACATATGCGGCGA'],
];
const EXPECTED = BIRDS.map(([, s]) => s);

/** 把除第一条外与第一条相同的位置写成匹配字符 */
const dotted = (s: string, mc = '.') => [...s].map((c, j) => (c === EXPECTED[0][j] ? mc : c)).join('');

// 测试人员提供的复现文件（nexus_matchchar.nex），内联
const NEXUS_MATCHCHAR = `#NEXUS
[ written by hand ]
BEGIN DATA;
  DIMENSIONS NTAX=8 NCHAR=60;
  FORMAT DATATYPE=DNA MISSING=? GAP=- MATCHCHAR=. INTERLEAVE;
  MATRIX
  Gallus_gallus  GAGCCCAGTAAACCCCTCTGACTGGCCGAA [block1]
  Meleagris_gallopavo  A......A.........T............
  Coturnix_japonica  A......A...C..A.....G.....T...
  Anas_platyrhynchos  AG.....A......AT..GA..........
  Passer_domesticus  A......A.T....A.......A.......
  Taeniopygia_guttata  A....A.A.T.G..A.......A.......
  Corvus_corax  AG..T..A.T....A......A........
  Pica_pica  AG..T..A.TG..TA......A........

  Gallus_gallus  TAGGGATATAGGCAAAGAAATGTGCGGCGA
  Meleagris_gallopavo  .CA....T.......C..C.........A.
  Coturnix_japonica  ........C.A....C..C......CA.A.
  Anas_platyrhynchos  .........C.T...C..C...........
  Passer_domesticus  .G..T.C.C..T...C..C.......A...
  Taeniopygia_guttata  ......G....T...C..C.......A...
  Corvus_corax  C.......A......C............C.
  Pica_pica  CG.....GA.....GC..C..A........
  ;
END;
`;

// 测试人员提供的复现文件（mega_identical.meg），内联
const MEGA_IDENTICAL = `#mega
!Title test birds;
!Format DataType=Nucleotide
  NSeqs=8 NSites=60 Identical=. Missing=? Indel=-;

${BIRDS.map(([n, s], i) => `#${n}  ${i === 0 ? s : dotted(s)}`).join('\n')}
`;

// 测试人员提供的复现文件（sequential_wrapped.phy），内联：严格 10 字符名字，每条序列折成两行
const PHYLIP_SEQ_WRAPPED = `8 60
${BIRDS.map(([n, s]) => `${n.slice(0, 10).padEnd(10)}${s.slice(0, 40)}\n${s.slice(40)}`).join('\n')}
`;

test('NEXUS：MATCHCHAR=. 按第一条序列同一列还原（交错格式）', () => {
  const r = parseSequenceFile(NEXUS_MATCHCHAR);
  assert.equal(r.format, 'NEXUS');
  assert.equal(r.type, 'dna');
  assert.equal(r.aligned, true);
  assert.deepEqual(r.sequences.map((s) => s.seq), EXPECTED);
  assert.deepEqual(r.warnings, []);
});

test('NEXUS：其他匹配字符、带引号的声明、非默认缺口符号', () => {
  const nex = `#NEXUS
begin data; dimensions ntax=3 nchar=10;
format datatype=dna matchchar='~' gap=* missing=?;
matrix
a ACGTACGTAC
b ~~~T~~**~C
c A~~~~~?~~~
;
end;`;
  const r = parseSequenceFile(nex);
  assert.deepEqual(r.sequences.map((s) => s.seq), ['ACGTACGTAC', 'ACGTAC--AC', 'ACGTAC?TAC']);
});

test('NEXUS：GAP=. 声明时“.”是缺口且不提示；未声明时按缺口处理但给出提示', () => {
  const gapDot = parseSequenceFile(`#NEXUS
begin data; dimensions ntax=2 nchar=8; format datatype=dna gap=.;
matrix
a ACGT..GT
b ACGTACGT
;
end;`);
  assert.equal(gapDot.sequences[0].seq, 'ACGT--GT');
  assert.deepEqual(gapDot.warnings, []);

  const plain = parseSequenceFile(`#NEXUS
begin data; dimensions ntax=2 nchar=8; format datatype=dna;
matrix
a ACGT..GT
b ACGTACGT
;
end;`);
  assert.equal(plain.sequences[0].seq, 'ACGT--GT');
  assert.equal(plain.warnings.length, 1);
  assert.match(plain.warnings[0], /“\.”已按缺口/);
  assert.match(plain.warnings[0], /MATCHCHAR/);
});

test('FASTA 中的“.”仍按缺口处理，并提示', () => {
  const r = parseSequenceFile('>a\nAC..GT\n>b\nACGTGT\n');
  assert.equal(r.sequences[0].seq, 'AC--GT');
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /1 条序列/);
});

test('匹配字符出现在第一条序列，或超出第一条序列长度时给出清楚的错误', () => {
  const bad = `#NEXUS
begin data; dimensions ntax=2 nchar=4; format matchchar=.;
matrix
a AC.T
b ..GT
;
end;`;
  assert.throws(() => parseSequenceFile(bad), (e: Error) => e instanceof UserError && e.message.includes('第一条序列“a”'));
  const longer = `#NEXUS
begin data; format matchchar=.;
matrix
a ACGT
b ACGT..
;
end;`;
  assert.throws(() => parseSequenceFile(longer), (e: Error) => e instanceof UserError && e.message.includes('“b”第 5 位'));
});

test('MEGA：Identical=. 按第一条序列还原', () => {
  const r = parseSequenceFile(MEGA_IDENTICAL);
  assert.equal(r.format, 'MEGA');
  assert.deepEqual(r.sequences.map((s) => s.name), BIRDS.map(([n]) => n.replace(/_/g, ' ')));
  assert.deepEqual(r.sequences.map((s) => s.seq), EXPECTED);
  assert.deepEqual(r.warnings, []);
});

test('MEGA：未声明时“.”按 MEGA 惯例表示相同；声明 Indel=. 时是缺口；交错块也能还原', () => {
  const noDecl = parseSequenceFile('#mega\n!Title t;\n#a ACGTACGT\n#b ...A....\n');
  assert.deepEqual(noDecl.sequences.map((s) => s.seq), ['ACGTACGT', 'ACGAACGT']);
  const indelDot = parseSequenceFile('#mega\n!Format DataType=DNA Indel=. ;\n#a ACGTACGT\n#b ACG..CGT\n');
  assert.deepEqual(indelDot.sequences.map((s) => s.seq), ['ACGTACGT', 'ACG--CGT']);
  assert.deepEqual(indelDot.warnings, []);
  const otherSym = parseSequenceFile('#mega\n!Format DataType=DNA Identical=: Indel=-;\n#a ACGT\n#b :T::\n\n#a ACGT\n#b ::-:\n');
  assert.deepEqual(otherSym.sequences.map((s) => s.seq), ['ACGTACGT', 'ATGTAC-T']);
  // #mega 之前有空行时不会把 #mega 当成序列
  const lead = parseSequenceFile('\n\n#mega\n#a ACGT\n#b ACGA\n');
  assert.deepEqual(lead.sequences.map((s) => s.name), ['a', 'b']);
});

test('MEGA 距离矩阵文件给出明确提示', () => {
  assert.throws(() => parseSequenceFile('#mega\n!Format DataType=Distance NTaxa=3;\n#a\n#b\n#c\n\n0.1\n0.2 0.3\n'), /距离矩阵/);
});

test('PHYLIP：顺序格式且每条序列折成多行（严格 10 字符名字）', () => {
  const r = parseSequenceFile(PHYLIP_SEQ_WRAPPED);
  assert.equal(r.format, 'PHYLIP');
  assert.deepEqual(r.sequences.map((s) => s.seq), EXPECTED);
  assert.deepEqual(r.sequences.map((s) => s.name), BIRDS.map(([n]) => n.slice(0, 10).trim()));
});

test('PHYLIP：顺序格式折行（宽松名字）；交错格式不受影响', () => {
  const relaxed = `3 12\nalpha ACGTAC\nGTAC\nGT\nbeta_long_name ACGTACGTACGA\ngamma AC\nGTACGTACGC\n`;
  const r = parseSequenceFile(relaxed);
  assert.deepEqual(r.sequences.map((s) => s.name), ['alpha', 'beta_long_name', 'gamma']);
  assert.deepEqual(r.sequences.map((s) => s.seq), ['ACGTACGTACGT', 'ACGTACGTACGA', 'ACGTACGTACGC']);

  const inter = parseSequenceFile('3 8\nalpha ACGT\nbeta  ACGA\ngamma ACGC\n\nACGT\nACGA\nACGC\n');
  assert.deepEqual(inter.sequences.map((s) => s.seq), ['ACGTACGT', 'ACGAACGA', 'ACGCACGC']);
  const strictInter = parseSequenceFile('2 12\nGallus_galACGTAC\nPica_pica ACGTAA\n\nGTACGT\nGTACGA\n');
  assert.deepEqual(strictInter.sequences.map((s) => s.name), ['Gallus_gal', 'Pica_pica']);
  assert.deepEqual(strictInter.sequences.map((s) => s.seq), ['ACGTACGTACGT', 'ACGTAAGTACGA']);
  assert.throws(() => parseSequenceFile('2 9\na ACGT\nb ACGT\n'), /对不上/);
});

test('类型判断：含大量 IUPAC 模糊碱基的 DNA 不会被当成蛋白质', () => {
  const r = parseSequenceFile('>A\nACGTRYNNACGTRYKMACGT\n>B\nACGTRYNNACGTRYKMACGA\n>C\nRYKMSWBDHVNACGTACGTA\n');
  assert.equal(r.type, 'dna');
  assert.deepEqual(r.warnings, []);
  assert.equal(r.sequences[2].seq, 'RYKMSWBDHVNACGTACGTA');
  // RNA 也是核酸
  assert.equal(parseSequenceFile('>a\nACGURYACGUNNACGU\n>b\nACGUACGUACGUACGU\n').type, 'dna');
  // 普通蛋白质仍然是蛋白质
  assert.equal(parseSequenceFile('>p1\nMKTLLVAGGWERTY\n>p2\nMKTLIVAGHWERSY\n').type, 'protein');
});

test('类型判断：DNA 和蛋白质混在一起时给出点名的提示或错误', () => {
  const mixed = parseSequenceFile('>dna1\nACGTACGTACGTACGTACGT\n>dna2\nACGTACGTACGTACGAACGT\n>prot1\nMKVLAAGIVGLLLAQWERTY\n');
  assert.equal(mixed.type, 'protein');
  assert.equal(mixed.warnings.length, 1);
  assert.match(mixed.warnings[0], /混有 DNA 和蛋白质/);
  assert.ok(mixed.warnings[0].includes('“dna1”、“dna2”看起来是 DNA'));
  assert.ok(mixed.warnings[0].includes('“prot1”看起来是蛋白质'));

  // 大多数是 DNA、混入一条蛋白质：按 DNA 无法读取，错误里点名那条序列
  const dna = 'ACGTACGTACGTACGTACGTACGTACGTACGTACGTACGT';
  const text = Array.from({ length: 8 }, (_, i) => `>d${i}\n${dna}`).join('\n') + '\n>prot1\nMKVLAAGIVGLLLAQWERTY\n';
  assert.throws(() => parseSequenceFile(text), (e: Error) => e instanceof UserError && e.message.includes('“prot1”看起来是蛋白质'));
});

test('类型：可以指定；文件声明的类型在内容相符时优先', () => {
  const short = '>a\nACGTACGTAC\n>b\nACGTACGTAA\n';
  assert.equal(parseSequenceFile(short).type, 'dna');
  assert.equal(parseSequenceFile(short, { type: 'protein' }).type, 'protein');
  assert.throws(() => parseSequenceFile('>p\nMKLV\n>q\nMKLA\n', { type: 'dna' }), /按DNA序列判断/);
  const nex = `#NEXUS
begin data; dimensions ntax=2 nchar=10; format datatype=protein;
matrix
a ACGTACGTAC
b ACGTACGTAA
;
end;`;
  assert.equal(parseSequenceFile(nex).type, 'protein');
  const wrongDecl = `#NEXUS
begin data; dimensions ntax=2 nchar=10; format datatype=dna;
matrix
a MKLVWERTYQ
b MKLVWERTYA
;
end;`;
  const w = parseSequenceFile(wrongDecl);
  assert.equal(w.type, 'protein');
  assert.match(w.warnings[0], /声明的数据类型是DNA/);
});

test('导入时可以指定数据类型', () => {
  const p = svc.createProject('指定类型');
  const r = svc.importSequences(p.id, '>a\nACGTACGTAC\n>b\nACGTACGTAA\n>c\nACGTACGAAA\n', 'x.fa', 'user', 'replace', false, 'protein');
  assert.equal(r.type, 'protein');
  assert.equal(svc.store.read(p.id).dataset!.type, 'protein');
  assert.throws(() => svc.importSequences(p.id, '>a\nACGT\n>b\nACGA\n', 'x.fa', 'user', 'replace', false, 'rna' as any), /数据类型只能是/);
});

test('修改数据类型：文件自带的比对保留，建好的树标记为过期，改回后恢复；记录在历史中', async () => {
  const p = svc.createProject('改类型');
  svc.importSequences(p.id, '>a\nACGTACGTACGU\n>b\nACGTACGTACGA\n>c\nACGAACGTACGA\n>d\nACGAACCTACGA\n', 'x.fa');
  assert.equal(svc.store.read(p.id).alignment!.method, 'input');
  const j = svc.startBuild(p.id, { method: 'nj', model: 'p', gaps: 'pairwise', replicates: 0, seed: 1 });
  assert.equal((await svc.jobs.wait(j.id, 30_000)).status, 'done');
  assert.equal(svc.summary(p.id).trees[0].stale, false);

  const r = svc.setDataType(p.id, 'protein');
  assert.equal(r.changed, true);
  assert.equal(r.realign, false);
  let s = svc.summary(p.id);
  assert.equal(s.dataset!.type, 'protein');
  assert.ok(s.alignment && !s.alignment.stale);
  assert.equal(s.trees[0].stale, true);
  assert.match(s.history[0].text, /数据类型从DNA改为蛋白质/);
  assert.match(svc.treeNotes(svc.store.read(p.id), svc.store.read(p.id).trees[0])[0], /不是用当前数据建的/);

  // 不变时不写入
  const rev = svc.store.rev(p.id);
  assert.equal(svc.setDataType(p.id, 'protein').changed, false);
  assert.equal(svc.store.rev(p.id), rev);

  svc.setDataType(p.id, 'dna', 'ai');
  s = svc.summary(p.id);
  assert.equal(s.dataset!.type, 'dna');
  assert.equal(s.trees[0].stale, false);
  assert.equal(s.history[0].source, 'ai');
});

test('修改数据类型：程序得到的比对被清除；内容不符时拒绝且不修改', async () => {
  const p = svc.createProject('改类型2');
  svc.importSequences(p.id, '>a\nACGTACGTACGT\n>b\nACGTACGTAC\n>c\nACGAACGTACGA\n>d\nACGAACCTACG\n', 'x.fa');
  const j = svc.startAlign(p.id, 'builtin');
  assert.equal((await svc.jobs.wait(j.id, 30_000)).status, 'done');
  assert.equal(svc.store.read(p.id).alignment!.method, 'builtin');
  const r = svc.setDataType(p.id, 'protein');
  assert.equal(r.realign, true);
  assert.equal(svc.store.read(p.id).alignment, null);
  assert.match(svc.summary(p.id).history[0].text, /需要重新比对/);

  const q = svc.createProject('蛋白');
  svc.importSequences(q.id, '>p1\nMKTLLVAGGW\n>p2\nMKTLIVAGHW\n>p3\nMKTLIVAGHE\n', 'p.fa');
  assert.throws(() => svc.setDataType(q.id, 'dna'), /不认识的字符/);
  assert.equal(svc.store.read(q.id).dataset!.type, 'protein');
  assert.throws(() => svc.setDataType(q.id, 'xyz' as any), /数据类型只能是/);
  const empty = svc.createProject('空');
  assert.throws(() => svc.setDataType(empty.id, 'dna'), /还没有导入序列/);
});

test('HTTP：修改数据类型、导入时指定类型', async () => {
  const s2 = makeServer(svc, 0);
  await new Promise<void>((r) => s2.listen(0, '127.0.0.1', () => r()));
  const port = (s2.address() as AddressInfo).port;
  s2.close();
  const s = makeServer(svc, port);
  await new Promise<void>((r) => s.listen(port, '127.0.0.1', () => r()));
  const post = (path: string, body: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const p = svc.createProject('HTTP 类型');
    const imp = await post(`/api/projects/${p.id}/import`, { text: '>a\nACGTACGTAC\n>b\nACGTACGTAA\n>c\nACGTACGAAA\n', fileName: 'x.fa', type: 'protein' });
    assert.equal(imp.status, 200);
    assert.equal(imp.body.type, 'protein');
    const r = await post(`/api/projects/${p.id}/data-type`, { type: 'dna' });
    assert.equal(r.status, 200);
    assert.equal(r.body.changed, true);
    assert.equal(svc.store.read(p.id).dataset!.type, 'dna');
    assert.equal((await post(`/api/projects/${p.id}/data-type`, { type: 'abc' })).status, 400);
  } finally {
    s.close();
  }
});

test('MCP：set_data_type 和 import_sequences 的 data_type 参数', async () => {
  const mdir = mkdtempSync(join(tmpdir(), 'phylo-r2-mcp-'));
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(ROOT, 'mcp', 'main.ts')],
      env: { ...process.env, PHYLO_DATA_DIR: mdir } as Record<string, string>,
      stderr: 'pipe',
    }),
  );
  const call = async (name: string, args: Record<string, unknown>) => {
    const r: any = await client.callTool({ name, arguments: args });
    const text = r.content?.[0]?.text ?? '';
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* 纯文本 */
    }
    return { isError: !!r.isError, data, text };
  };
  try {
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === 'set_data_type'));
    const id = (await call('create_project', { name: 'MCP 类型' })).data.id;
    const imp = await call('import_sequences', { project_id: id, content: '>a\nACGTACGTAC\n>b\nACGTACGTAA\n>c\nACGTACGAAA\n', data_type: 'protein' });
    assert.ok(!imp.isError, imp.text);
    assert.equal(imp.data.type, 'protein');
    const st = await call('set_data_type', { project_id: id, data_type: 'dna' });
    assert.ok(!st.isError, st.text);
    assert.equal(st.data.type, 'dna');
    assert.equal(st.data.changed, true);
    const proj = await call('get_project', { project_id: id });
    assert.match(proj.text, /数据类型从蛋白质改为DNA/);
  } finally {
    await client.close();
    rmSync(mdir, { recursive: true, force: true });
  }
});
