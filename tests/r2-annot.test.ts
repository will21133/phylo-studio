import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { Store } from '../app/store.ts';
import { Service } from '../app/service.ts';
import { renderTree } from '../core/render.ts';
import { buildMetaTable, matchMeta, columnScale, legendRange } from '../core/annotate.ts';
import { applyStyleCommand, defaultStyle, sanitizeStyle, type TreeStyle } from '../core/style.ts';
import { defaultPicks, hitFlags, type NcbiHit } from '../core/ncbi.ts';
import { crc32, setPngDpi, readPngDpi } from '../core/pngmeta.ts';
import { svgToPngBuffer } from '../app/png.ts';
import { formatCitation, methodsText } from '../core/methods.ts';
import { italicParts, italicSpan, italicizeNames, partsToHtml } from '../core/italic.ts';

let dir: string;
let svc: Service;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'phylo-r2a-'));
  svc = new Service(new Store(dir));
});
after(() => {
  svc.jobs.cancelAll();
  rmSync(dir, { recursive: true, force: true });
});
const wait = (id: string) => svc.jobs.wait(id, 60_000);

// 合成序列，只用普通植物物种名
const FASTA = [
  ['Rosa rugosa MN100001.1', 'ACGTACGTAAACGTTGCAAC'],
  ['Rosa multiflora MN100002.1', 'ACGTACGTACACGTTGCAAC'],
  ['Lathyrus oleraceus MN100003.1', 'ACGAACGTACACGATGCATC'],
  ['Ginkgo biloba MN100004.1', 'TCGAACGAACTCGATGGATC'],
  ['Pinus massoniana MN100005.1', 'TCGTACGAACTCGTTGGATG'],
]
  .map(([n, s]) => `>${n}\n${s}`)
  .join('\n');

test('注释表按显示名称匹配；未匹配列表显示显示名称', () => {
  const taxa = ['Rosa rugosa MN100001.1', 'Rosa multiflora MN100002.1', 'Ginkgo biloba MN100004.1'];
  const labels = { 'Rosa rugosa MN100001.1': 'Rosa rugosa', 'Rosa multiflora MN100002.1': 'Rosa multiflora', 'Ginkgo biloba MN100004.1': 'Ginkgo biloba' };
  const meta = buildMetaTable('species,habit\nRosa rugosa,shrub\nrosa_multiflora,shrub\n', 't.csv');
  assert.equal(matchMeta(meta, taxa).values.size, 0, '不传显示名称时对不上（旧行为）');
  const m = matchMeta(meta, taxa, labels);
  assert.equal(m.values.get('Rosa rugosa MN100001.1')?.habit, 'shrub');
  assert.equal(m.values.get('Rosa multiflora MN100002.1')?.habit, 'shrub');
  assert.deepEqual(m.unmatchedTaxa, ['Ginkgo biloba']);
  // 原名和登录号仍然能匹配
  const m2 = matchMeta(buildMetaTable('id,habit\nMN100004,tree\n', 'a.csv'), taxa, labels);
  assert.equal(m2.values.get('Ginkgo biloba MN100004.1')?.habit, 'tree');
});

test('改名后导入注释表：服务端匹配、树图色带都按显示名称', async () => {
  const p = svc.createProject('显示名称匹配');
  svc.importSequences(p.id, FASTA, 'x.fa');
  await wait(svc.startBuild(p.id, { method: 'nj', model: 'p', gaps: 'pairwise', replicates: 0, seed: 1 }).id);
  const names = svc.store.read(p.id).dataset!.sequences.map((s) => s.name);
  svc.style(p.id, names.map((n) => ({ op: 'setLabel' as const, name: n, label: n.replace(/ MN\d+\.\d+$/, '') })));
  const csv = 'Species,Elevation_m\nRosa rugosa,15.3\nRosa multiflora,420\nLathyrus oleraceus,880\nGinkgo biloba,1500\n';
  const r = svc.importMetadata(p.id, csv, 'elev.csv');
  assert.equal(r.matched, 4);
  assert.deepEqual(r.unmatchedTaxa, ['Pinus massoniana']);
  assert.equal(svc.summary(p.id).metadata!.matched, 4);
  svc.style(p.id, [{ op: 'setStrips', columns: ['Elevation_m'] }, { op: 'setColumnKind', column: 'Elevation_m', kind: 'numeric' }]);
  const out = svc.render(p.id).result;
  const rugosa = out.nodes.find((n) => n.name === 'Rosa rugosa MN100001.1')!;
  assert.equal(rugosa.meta?.Elevation_m, '15.3');
});

test('NCBI 默认勾选：排除全基因组、UNVERIFIED 和长度异常', () => {
  const hits: NcbiHit[] = [
    { accession: 'MN000001.1', organism: 'Rosa rugosa', title: 'Rosa rugosa chloroplast, complete genome', length: 155_000 },
    { accession: 'MN000002.1', organism: 'Rosa rugosa', title: 'Rosa rugosa maturase K (matK) gene, partial cds; chloroplast', length: 1420 },
    { accession: 'MN000003.1', organism: 'Rosa multiflora', title: 'UNVERIFIED: Rosa multiflora maturase K (matK) gene, partial cds', length: 1400 },
    { accession: 'MN000004.1', organism: 'Rosa chinensis', title: 'Rosa chinensis maturase K (matK) gene, partial cds; chloroplast', length: 1380 },
    { accession: 'MN000005.1', organism: 'Rosa banksiae', title: 'Rosa banksiae maturase K (matK) gene, partial cds; chloroplast', length: 210 },
    { accession: 'MN000006.1', organism: 'Rosa laevigata', title: 'Rosa laevigata maturase K (matK) gene, partial cds; chloroplast', length: 1450 },
  ];
  const f = hitFlags(hits);
  assert.equal(f.get('MN000001.1')!.genome, true);
  assert.equal(f.get('MN000001.1')!.outlier, true);
  assert.equal(f.get('MN000003.1')!.unverified, true);
  assert.equal(f.get('MN000005.1')!.outlier, true);
  assert.equal(f.get('MN000002.1')!.genome, false);
  const picks = defaultPicks(hits);
  assert.deepEqual(picks.sort(), ['MN000002.1', 'MN000004.1', 'MN000006.1']);
});

function tinyPng(): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const b = new Uint8Array(12 + data.length);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, data.length);
    b.set([...type].map((c) => c.charCodeAt(0)), 4);
    b.set(data, 8);
    dv.setUint32(8 + data.length, crc32(b, 4, 8 + data.length));
    return b;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, 1);
  new DataView(ihdr.buffer).setUint32(4, 1);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const idat = deflateSync(Buffer.from([0, 255, 255, 255]));
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', new Uint8Array(idat)), chunk('IEND', new Uint8Array())];
  return new Uint8Array(Buffer.concat(parts));
}

test('PNG：写入 pHYs（dpi），CRC 正确，替换旧值', () => {
  // 标准测试向量
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  const png = tinyPng();
  assert.equal(readPngDpi(png), null);
  const a = setPngDpi(png, 300);
  assert.equal(a.length, png.length + 21);
  assert.equal(readPngDpi(a), 300);
  // pHYs 在 IHDR 之后、IDAT 之前
  const s = Buffer.from(a).toString('latin1');
  assert.ok(s.indexOf('IHDR') < s.indexOf('pHYs') && s.indexOf('pHYs') < s.indexOf('IDAT'));
  // 每米像素：300 dpi → 11811
  const o = s.indexOf('pHYs');
  assert.equal(new DataView(a.buffer, a.byteOffset).getUint32(o + 4), 11811);
  const crc = new DataView(a.buffer, a.byteOffset).getUint32(o + 13);
  assert.equal(crc, crc32(a, o, o + 13));
  const b = setPngDpi(a, 600);
  assert.equal(b.length, a.length, '重复写入只保留一个 pHYs');
  assert.equal(readPngDpi(b), 600);
  // 不是 PNG 时原样返回
  const junk = new Uint8Array([1, 2, 3]);
  assert.equal(setPngDpi(junk, 300), junk);
});

test('服务端 PNG 带 dpi', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><rect width="100" height="50" fill="#123456"/></svg>';
  const buf = svgToPngBuffer(svg, 400, 300);
  assert.equal(readPngDpi(new Uint8Array(buf)), 300);
  assert.equal(readPngDpi(new Uint8Array(svgToPngBuffer(svg, 400))), null);
});

test('方法描述：合并引用编号、外类群句子、英文句首不用数字、MAFFT --auto 措辞', async () => {
  assert.equal(formatCitation([4, 3]), '[3,4]');
  assert.equal(formatCitation([5, 3, 4]), '[3–5]');
  assert.equal(formatCitation([1, 3, 4, 5, 7]), '[1,3–5,7]');
  const p = svc.createProject('方法措辞');
  svc.importSequences(p.id, FASTA, 'x.fa');
  await wait(svc.startBuild(p.id, { method: 'nj', model: 'jc69', gaps: 'pairwise', replicates: 0, seed: 1 }).id);
  svc.style(p.id, [{ op: 'setRoot', root: { mode: 'outgroup', taxa: ['Ginkgo biloba MN100004.1', 'Pinus massoniana MN100005.1'] } }]);
  const names = ['Ginkgo biloba MN100004.1', 'Pinus massoniana MN100005.1'];
  svc.style(p.id, names.map((n) => ({ op: 'setLabel' as const, name: n, label: n.replace(/ MN\d+\.\d+$/, '') })));
  const en = svc.methods(p.id, 'en');
  assert.match(en.text, /Jukes–Cantor \(JC69\) distances; [^.]*\[1,2\]\. Negative branch lengths were set to zero\./);
  assert.doesNotMatch(en.text, /[㐀-鿿]/, '英文描述里不能出现中文');
  assert.doesNotMatch(en.text, /\]\[/);
  assert.match(en.text, /rooted using Ginkgo biloba and Pinus massoniana as outgroups\./);
  assert.deepEqual(en.names, ['Ginkgo biloba', 'Pinus massoniana']);
  const zh = svc.methods(p.id, 'zh');
  assert.match(zh.text, /树以 Ginkgo biloba 和 Pinus massoniana 为外类群定根。/);
  assert.doesNotMatch(zh.text, /\]\[/);
  svc.style(p.id, [{ op: 'setRoot', root: { mode: 'outgroup', taxa: ['Ginkgo biloba MN100004.1'] } }]);
  assert.match(svc.methods(p.id, 'en').text, /rooted using Ginkgo biloba as the outgroup\./);

  // MAFFT：直接构造比对记录
  const proj = svc.store.read(p.id);
  const tree = proj.trees[0];
  proj.alignment = { ...proj.alignment!, method: 'mafft', strategy: 'auto', engineVersion: 'v7.526' };
  tree.alignmentHash = proj.alignment.hash;
  const m = methodsText(proj, tree, 'en');
  assert.match(m.text, /A total of 5 nucleotide sequences were aligned using MAFFT v7\.526 with the --auto option/);
  assert.doesNotMatch(m.text, /(^|\. )\d/);
  assert.doesNotMatch(m.text, /--auto strategy/);
  const mz = methodsText(proj, tree, 'zh');
  assert.match(mz.text, /--auto 选项，由程序按数据规模自动选择比对算法/);
  proj.alignment.strategy = 'linsi';
  assert.match(methodsText(proj, tree, 'en').text, /MAFFT v7\.526 \(L-INS-i strategy\)/);
});

test('富文本复制：正文里的学名用 <i>', () => {
  const text = 'The tree was rooted using Ginkgo biloba and Lathyrus oleraceus subsp. oleraceus as outgroups.';
  const html = partsToHtml(italicizeNames(text, ['Ginkgo biloba', 'Lathyrus oleraceus subsp. oleraceus', 'Taxon A']));
  assert.equal(html, 'The tree was rooted using <i>Ginkgo biloba</i> and <i>Lathyrus oleraceus</i> subsp. <i>oleraceus</i> as outgroups.');
  assert.equal(partsToHtml(italicizeNames('A & B <x>', ['Taxon A'])), 'A &amp; B &lt;x&gt;');
});

test('种下等级：加词斜体、等级缩写正体', () => {
  assert.deepEqual(italicParts('Lathyrus oleraceus subsp. oleraceus'), [
    { text: 'Lathyrus oleraceus', italic: true },
    { text: ' subsp. ', italic: false },
    { text: 'oleraceus', italic: true },
  ]);
  assert.deepEqual(
    italicParts('Brassica oleracea var. capitata f. alba MN100009.1').map((p) => p.italic),
    [true, false, true, false, true, false],
  );
  assert.deepEqual(italicSpan('Gorilla gorilla gorilla AB000263'), ['', 'Gorilla gorilla gorilla', ' AB000263']);
  assert.deepEqual(italicSpan('Rosa rugosa isolate R12'), ['', 'Rosa rugosa', ' isolate R12']);
  const r = renderTree("('Lathyrus oleraceus subsp. oleraceus','Pisum sativum','Vicia faba');", {}, { ...defaultStyle(), italic: true });
  assert.ok(r.svg.includes('<tspan font-style="italic">Lathyrus oleraceus</tspan> subsp. <tspan font-style="italic">oleraceus</tspan>'), r.svg);
});

test('渐变图例两端数字精度一致', () => {
  const sc = columnScale('e', ['15.3', '420', '880', '1500', '3500'], {}, 0, 'numeric');
  assert.deepEqual(legendRange(sc), ['15.3', '3500.0']);
  assert.deepEqual(legendRange(columnScale('n', ['1', '20', '300', '4000'], {}, 0, 'numeric')), ['1', '4000']);
  assert.deepEqual(legendRange(columnScale('n', ['0.000123', '0.0005', '0.0009'], {}, 0, 'numeric')), ['0.00012', '0.00090']);
  const meta = buildMetaTable('sp,e\nA,15.3\nB,420\nC,3500\nD,1200\n', 'e.csv');
  const s = { ...defaultStyle(), strips: ['e'], columnKinds: { e: 'numeric' as const } };
  const svg = renderTree('(A:1,B:1,(C:1,D:1):1);', {}, s, { meta }).svg;
  assert.ok(svg.includes('>15.3<') && svg.includes('>3500.0<'), svg);
});

test('列的显示标题：色带表头和图例使用；命令校验；保存后可恢复', () => {
  let s: TreeStyle = { ...defaultStyle(), strips: ['Elevation_m'], columnKinds: { Elevation_m: 'numeric' } };
  s = applyStyleCommand(s, { op: 'setColumnTitle', column: 'Elevation_m', title: '海拔 (m)' });
  assert.equal(s.columnTitles.Elevation_m, '海拔 (m)');
  const meta = buildMetaTable('sp,Elevation_m\nA,15.3\nB,420\nC,3500\nD,1200\n', 'e.csv');
  const svg = renderTree('(A:1,B:1,(C:1,D:1):1);', {}, s, { meta }).svg;
  assert.ok(svg.includes('海拔 (m)'));
  assert.ok(!svg.includes('Elevation_m'));
  assert.deepEqual(sanitizeStyle(JSON.parse(JSON.stringify(s))).columnTitles, { Elevation_m: '海拔 (m)' });
  assert.deepEqual(sanitizeStyle({}).columnTitles, {});
  assert.equal(applyStyleCommand(s, { op: 'reset' }).columnTitles.Elevation_m, '海拔 (m)');
  s = applyStyleCommand(s, { op: 'setColumnTitle', column: 'Elevation_m', title: null });
  assert.deepEqual(s.columnTitles, {});
  assert.throws(() => applyStyleCommand(s, { op: 'setColumnTitle', column: 'x', title: 'a'.repeat(300) }), /太长/);
});
