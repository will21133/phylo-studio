import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { XMLValidator } from 'fast-xml-parser';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let dir: string;
let client: Client;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'phylo-mcp-'));
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(ROOT, 'mcp', 'main.ts')],
      env: { ...process.env, PHYLO_DATA_DIR: dir, PHYLO_EXPORT_DIR: join(dir, 'exports') } as Record<string, string>,
      stderr: 'pipe',
    }),
  );
});
after(async () => {
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>) {
  const r: any = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? '';
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* 纯文本 */
  }
  return { isError: !!r.isError, data, text };
}

test('MCP：工具列表完整，每个工具都有中文说明', async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  for (const n of ['list_projects', 'create_project', 'import_sequences', 'align', 'build_tree', 'color_clade', 'set_root', 'export_figure', 'get_methods', 'undo']) {
    assert.ok(names.includes(n), n);
  }
  for (const t of tools) assert.ok((t.description ?? '').length > 5, t.name);
});

test('MCP：AI 完成一整套分析并修改树图', async () => {
  const c = await call('create_project', { name: 'AI 测试' });
  assert.ok(!c.isError, c.text);
  const id = c.data.id;
  assert.ok(!(await call('load_example', { project_id: id })).isError);
  const a = await call('align', { project_id: id, method: 'builtin' });
  assert.equal(a.data.status, 'done', a.text);
  const b = await call('build_tree', { project_id: id, method: 'nj', replicates: 50, seed: 3 });
  assert.equal(b.data.status, 'done', b.text);

  const t = await call('get_tree', { project_id: id });
  assert.equal(t.data.taxa_in_display_order.length, 10);
  assert.match(t.data.newick, /Taxon/);

  const col = await call('color_clade', { project_id: id, taxa: ['Taxon H', 'Taxon I'], color: '#D55E00' });
  assert.ok(!col.isError, col.text);
  const root = await call('set_root', { project_id: id, outgroup: ['Taxon J'] });
  assert.ok(!root.isError, root.text);
  const lab = await call('label_clade', { project_id: id, taxa: ['Taxon A', 'Taxon D'], text: '类群一' });
  assert.ok(!lab.isError, lab.text);
  const ren = await call('rename_taxon', { project_id: id, name: 'Taxon A', new_label: '物种甲' });
  assert.ok(!ren.isError);
  const disp = await call('set_display', { project_id: id, options: { layout: 'circular', fontSize: 14 } });
  assert.ok(!disp.isError, disp.text);

  const out = join(dir, 'fig.svg');
  const e = await call('export_figure', { project_id: id, output_path: out });
  assert.ok(!e.isError, e.text);
  const svg = readFileSync(out, 'utf8');
  assert.equal(XMLValidator.validate(svg), true);
  assert.ok(svg.includes('#D55E00') && svg.includes('物种甲') && svg.includes('类群一'));
  // 不覆盖已有文件
  assert.ok((await call('export_figure', { project_id: id, output_path: out })).isError);
  assert.ok((await call('export_figure', { project_id: id, output_path: join(dir, 'x.exe') })).isError);

  const m = await call('get_methods', { project_id: id, lang: 'zh' });
  assert.match(m.data.text, /邻接法/);
  assert.match(m.data.text, /Taxon J/);

  const u = await call('undo', { project_id: id });
  assert.ok(!u.isError);
  const p = await call('get_project', { project_id: id });
  assert.equal(p.data.style.layout, 'rectangular');
  assert.ok(p.data.history.some((h: any) => h.source === 'ai'));
});

test('MCP：错误信息清楚，不会崩溃', async () => {
  const c = await call('create_project', { name: '错误' });
  const id = c.data.id;
  const r1 = await call('build_tree', { project_id: id });
  assert.ok(r1.isError);
  assert.match(r1.text, /还没有导入序列/);
  const r2 = await call('import_sequences', { project_id: id, file_path: '/no/such/file.fa' });
  assert.ok(r2.isError && r2.text.includes('找不到文件'));
  await call('import_sequences', { project_id: id, content: '>a\nACGTACGT\n>b\nACGTACGA\n>c\nACGAACGA\n>d\nTCGAACGA\n' });
  await call('build_tree', { project_id: id, method: 'nj', replicates: 0 });
  const r3 = await call('color_clade', { project_id: id, taxa: ['不存在'], color: '#000000' });
  assert.ok(r3.isError && r3.text.includes('不存在'));
  const r4 = await call('color_clade', { project_id: id, taxa: ['a'], color: 'red' });
  assert.ok(r4.isError && r4.text.includes('#RRGGBB'));
  const r5 = await call('get_project', { project_id: '../../x' });
  assert.ok(r5.isError);
  // 服务仍然正常
  assert.ok(!(await call('list_projects', {})).isError);
  assert.ok(existsSync(join(dir, 'projects')));
});

test('MCP：追加、修剪、距离矩阵、比较两棵树', async () => {
  const id = (await call('create_project', { name: '新工具' })).data.id;
  await call('import_sequences', { project_id: id, content: '>a\nACGTACGTAC\n>b\nACGTACGTAA\n>c\nACGAACGTAC\n' });
  const ap = await call('import_sequences', { project_id: id, content: '>d\nTCGAACGTAC\n>e\nTCGAACCTAC\n', mode: 'append' });
  assert.equal(ap.data.total_sequences, 5, ap.text);
  assert.equal((await call('align', { project_id: id, method: 'builtin' })).data.status, 'done');
  const tr = await call('trim_alignment', { project_id: id, max_gap_percent: 40 });
  assert.ok(!tr.isError, tr.text);
  const dm = await call('get_distance_matrix', { project_id: id, model: 'p' });
  assert.ok(!dm.isError, dm.text);
  assert.equal(dm.text.trim().split('\n').length, 6);
  await call('build_tree', { project_id: id, method: 'nj', replicates: 0 });
  await call('build_tree', { project_id: id, method: 'nj', model: 'p', replicates: 0 });
  const p = await call('get_project', { project_id: id });
  const [t1, t2] = p.data.trees;
  const cmp = await call('compare_trees', { project_id: id, tree_a: t1.id, tree_b: t2.id });
  assert.ok(!cmp.isError, cmp.text);
  assert.equal(typeof cmp.data.same, 'boolean');
  assert.ok((await call('get_distance_matrix', { project_id: id, output_path: '/tmp/x.txt' })).isError);
});

test('MCP：导入注释表、按列上色、色带', async () => {
  const id = (await call('create_project', { name: '注释' })).data.id;
  await call('load_example', { project_id: id });
  await call('align', { project_id: id, method: 'builtin' });
  await call('build_tree', { project_id: id, method: 'nj', replicates: 0 });
  const im = await call('import_metadata', { project_id: id, content: 'name,region,host\nTaxon_A,Asia,bat\nTaxon B,Asia,bat\nTaxon C,Europe,pangolin\n' });
  assert.ok(!im.isError, im.text);
  assert.equal(im.data.matched, '3/10');
  assert.ok((await call('color_by_column', { project_id: id, column: 'nope' })).isError);
  assert.ok(!(await call('color_by_column', { project_id: id, column: 'region' })).isError);
  assert.ok(!(await call('set_strips', { project_id: id, columns: ['host'] })).isError);
  assert.ok((await call('set_strips', { project_id: id, columns: ['zzz'] })).isError);
  const ex = await call('export_figure', { project_id: id, output_path: 'sub/annot.svg' });
  assert.ok(!ex.isError, ex.text);
  // 相对路径保存在导出文件夹里，并自动创建子文件夹
  const svg = readFileSync(join(dir, 'exports', 'sub', 'annot.svg'), 'utf8');
  assert.ok(svg.includes('region') && svg.includes('host'));
});

test('MCP：PNG 导出与预览图片、批量改名、导入树、参数校验', async () => {
  const id = (await call('create_project', { name: 'PNG' })).data.id;
  await call('import_sequences', { project_id: id, content: '>Homo sapiens NC_012920.1\nACGTACGTAA\n>Pan troglodytes NC_001643.1\nACGTACGTAC\n>Gorilla gorilla NC_011120.1\nACGAACGTAC\n>Pongo abelii NC_002083.1\nTCGAACGAAC\n' });
  await call('build_tree', { project_id: id, method: 'nj', replicates: 0 });
  // 预览：不给路径时返回图片，不返回整段 SVG
  const r: any = await client.callTool({ name: 'export_figure', arguments: { project_id: id } });
  assert.ok(!r.isError, JSON.stringify(r).slice(0, 300));
  const img = r.content.find((c: any) => c.type === 'image');
  assert.equal(img?.mimeType, 'image/png');
  assert.ok(Buffer.from(img.data, 'base64').subarray(1, 4).toString() === 'PNG');
  // PNG 文件：84 mm × 300 dpi ≈ 992 像素宽
  const png = await call('export_figure', { project_id: id, output_path: 'fig.png', width_mm: 84, dpi: 300, preview: false });
  assert.ok(!png.isError, png.text);
  const buf = readFileSync(join(dir, 'exports', 'fig.png'));
  assert.equal(buf.readUInt32BE(16), 992);
  // 邻接法不接受 GTR+G；IQ-TREE 不认识的模型给出清楚提示
  const nj = await call('build_tree', { project_id: id, method: 'nj', model: 'GTR+G' });
  assert.ok(nj.isError && /邻接法/.test(nj.text), nj.text);
  const iq = await call('build_tree', { project_id: id, method: 'iqtree', model: 'FOO+G' });
  assert.ok(iq.isError && /不认识模型/.test(iq.text), iq.text);
  // 未知的显示设置会列出可用项
  const bad = await call('set_display', { project_id: id, options: { font_size: 12 } });
  assert.ok(bad.isError && /fontSize/.test(bad.text), bad.text);
  // 批量改名：预览不修改；去掉登录号
  const pv = await call('rename_taxa', { project_id: id, rule: 'strip_accession', preview: true });
  assert.equal(pv.data.changed, 4);
  assert.equal(pv.data.applied, false);
  const rn = await call('rename_taxa', { project_id: id, rule: 'strip_accession' });
  assert.equal(rn.data.applied, true);
  assert.ok(rn.data.changes.some((c: any) => c.to === 'Homo sapiens'));
  // 显示名称也能用来指定物种
  const col = await call('color_clade', { project_id: id, taxa: ['Homo sapiens'], color: '#D55E00' });
  assert.ok(!col.isError, col.text);
  // 导出的 Newick 用当前的根
  await call('set_root', { project_id: id, outgroup: ['Pongo abelii'] });
  const nwk = (await call('get_tree', { project_id: id })).data.newick as string;
  assert.ok(/^\(+'?Pongo abelii NC_002083\.1'?:/.test(nwk) || /,'?Pongo abelii NC_002083\.1'?:[\d.e-]+\);$/.test(nwk), nwk);
  // 导入树
  const it = await call('import_tree', { project_id: id, content: '((A:1,B:1):1,(C:1,D:1):1);', name: 'test' });
  assert.ok(!it.isError, it.text);
  assert.equal(it.data.taxa, 4);
});
