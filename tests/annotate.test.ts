import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { XMLValidator } from 'fast-xml-parser';
import { parseTable, buildMetaTable, matchMeta, columnScale, MISSING_COLOR } from '../core/annotate.ts';
import { renderTree } from '../core/render.ts';
import { defaultStyle, applyStyleCommand } from '../core/style.ts';
import { Store } from '../app/store.ts';
import { Service } from '../app/service.ts';
import { UserError } from '../core/util.ts';

test('解析表格：逗号、引号内逗号与换行、制表符、分号、BOM、空行', () => {
  assert.deepEqual(parseTable('﻿name,region\r\n"A, x",Asia\n\nB,"Eu\nrope"\n'), [
    ['name', 'region'],
    ['A, x', 'Asia'],
    ['B', 'Eu\nrope'],
  ]);
  assert.deepEqual(parseTable('n\tv\na\t1\n'), [['n', 'v'], ['a', '1']]);
  assert.deepEqual(parseTable('n;v\na;"say ""hi"""\n'), [['n', 'v'], ['a', 'say "hi"']]);
});

test('构建注释表：重复列名改名、缺列补空、错误提示', () => {
  const m = buildMetaTable('id,host,host\nA,cat\n', 't.csv');
  assert.deepEqual(m.columns, ['host', 'host (2)']);
  assert.deepEqual(m.rows[0], ['A', 'cat', '']);
  assert.throws(() => buildMetaTable('only header\n', 'x'), UserError);
  assert.throws(() => buildMetaTable('a\nb\n', 'x'), /至少需要两列/);
});

test('匹配：大小写、下划线、GenBank 登录号', () => {
  const m = buildMetaTable('name,region\nhomo_sapiens,Africa\nMN908947,Asia\nunused,X\n', 't');
  const r = matchMeta(m, ['Homo sapiens', 'MN908947.3 Severe acute respiratory syndrome', 'Pan troglodytes']);
  assert.equal(r.values.get('Homo sapiens')?.region, 'Africa');
  assert.equal(r.values.get('MN908947.3 Severe acute respiratory syndrome')?.region, 'Asia');
  assert.deepEqual(r.unmatchedTaxa, ['Pan troglodytes']);
  assert.deepEqual(r.unusedRows, ['unused']);
  // 普通名字的第一个词不能被当成登录号（曾经的 bug：Taxon A…J 全部错配到同一行）
  const m2 = buildMetaTable('name,x\nTaxon_A,1\n', 't');
  assert.deepEqual([...matchMeta(m2, ['Taxon A', 'Taxon B', 'Taxon C']).values.keys()], ['Taxon A']);
  const m3 = buildMetaTable('name,x\nNC_045512,1\n', 't');
  assert.equal(matchMeta(m3, ['NC_045512.2 Severe acute']).values.size, 1);
});

test('配色：分类稳定排序、自定义颜色、缺失为灰色；多值数字为渐变', () => {
  const sc = columnScale('r', ['b', 'a', 'b', ''], { b: '#123456' });
  assert.equal(sc.kind, 'categorical');
  assert.deepEqual(sc.categories.map((c) => c.value), ['a', 'b']);
  assert.equal(sc.color('b'), '#123456');
  assert.equal(sc.color(''), MISSING_COLOR);
  const num = columnScale('y', ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
  assert.equal(num.kind, 'numeric');
  assert.equal(num.color('1'), '#440154');
  assert.equal(num.color('10'), '#FDE725');
  assert.equal(columnScale('y', ['2001', '2002', '2001']).kind, 'categorical', '取值很少的数字按分类处理');
  // 超过 12 类也有颜色，且互不相同
  const many = columnScale('m', Array.from({ length: 30 }, (_, i) => 'v' + i));
  assert.equal(new Set(many.categories.map((c) => c.color)).size, 30);
});

const NWK = '(((A:1,B:1):1,(C:1,D:1):1):1,(E:1,F:1):1);';
const META = buildMetaTable('taxon,region,year\nA,Asia,2001\nB,Asia,2003\nC,Europe,2005\nD,Europe,\nE,Africa,2010\n', 'm.csv');

test('渲染：按列上色（同组分支同色）、色带、图例，两种布局 SVG 合法', () => {
  let st = applyStyleCommand(defaultStyle(), { op: 'setColorBy', column: 'region', target: 'both' });
  st = applyStyleCommand(st, { op: 'setStrips', columns: ['region', 'year'] });
  for (const layout of ['rectangular', 'circular'] as const) {
    const s2 = applyStyleCommand(st, { op: 'setOption', key: 'layout', value: layout });
    const r = renderTree(NWK, {}, s2, { meta: META, interactive: true });
    assert.equal(XMLValidator.validate(r.svg), true, layout);
    assert.ok(r.svg.includes('#E69F00') || r.svg.includes('#56B4E9'), '有分类颜色');
    assert.ok(r.svg.includes('缺失'), '图例里有缺失项（F 没有匹配）');
    assert.ok(r.svg.includes('region') && r.svg.includes('year'));
  }
  // A、B 同属 Asia → 它们的父分支用 Asia 的颜色；C、D 不同组（D 有地区）仍同为 Europe
  const asia = columnScale('region', ['Asia', 'Asia', 'Europe', 'Europe', 'Africa', '']).color('Asia');
  const r = renderTree(NWK, {}, st, { meta: META });
  const vertical = r.svg.match(/<path d="M[\d.]+,[\d.]+V[\d.]+" stroke="(#[0-9A-F]{6})"/g) ?? [];
  assert.ok(vertical.some((p) => p.includes(asia)), '同组分支上色');
  // 手动颜色优先
  const manual = applyStyleCommand(st, { op: 'setColor', key: 'A', color: '#000001' });
  assert.ok(renderTree(NWK, {}, manual, { meta: META }).svg.includes('#000001'));
  // 关闭图例
  const noLegend = applyStyleCommand(st, { op: 'setOption', key: 'legend', value: false });
  assert.ok(!renderTree(NWK, {}, noLegend, { meta: META }).svg.includes('缺失'));
  // 列不存在 / 没有表格时给出提示而不是崩溃
  const bad = applyStyleCommand(defaultStyle(), { op: 'setColorBy', column: 'nope' });
  assert.ok(renderTree(NWK, {}, bad, { meta: META }).warnings.some((w) => w.includes('nope')));
  assert.ok(renderTree(NWK, {}, bad, {}).warnings.some((w) => w.includes('注释表')));
});

let dir: string;
let svc: Service;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'phylo-ann-'));
  svc = new Service(new Store(dir));
});
after(() => rmSync(dir, { recursive: true, force: true }));

test('服务：导入、匹配报告、完全不匹配时报错、分类颜色、移除、项目文件往返', () => {
  const p = svc.createProject('注释');
  svc.importTree(p.id, NWK, 't.nwk');
  assert.throws(() => svc.importMetadata(p.id, 'n,x\nzz,1\nyy,2\n', 'bad.csv'), /一个都对不上/);
  const r = svc.importMetadata(p.id, 'taxon,region,year\nA,Asia,2001\nB,Asia,2003\nC,Europe,2005\nD,Europe,\nE,Africa,2010\nX,None,1\n', 'm.csv');
  assert.equal(r.matched, 5);
  assert.equal(r.total, 6);
  assert.deepEqual(r.unmatchedTaxa, ['F']);
  assert.deepEqual(r.unusedRows, ['X']);
  svc.style(p.id, [{ op: 'setColorBy', column: 'region', target: 'both' }, { op: 'setStrips', columns: ['year'] }]);
  const cats = svc.metadataCategories(p.id, 'region');
  assert.deepEqual(cats.map((c) => c.value), ['Africa', 'Asia', 'Europe'], '表里多出来的行不参与配色');
  assert.equal(svc.summary(p.id).metadata?.matched, 5);
  // 项目文件往返
  const q = svc.importProject(svc.exportProject(p.id));
  assert.equal(svc.store.read(q.id).metadata?.rows.length, 6);
  assert.equal(svc.store.read(q.id).style.colorBy?.column, 'region');
  // 替换成没有 region 列的表格 → 相关设置自动清除
  svc.importMetadata(p.id, 'taxon,host\nA,cat\n', 'h.csv');
  const s1 = svc.store.read(p.id).style;
  assert.equal(s1.colorBy, null);
  assert.deepEqual(s1.strips, []);
  svc.removeMetadata(p.id);
  assert.equal(svc.store.read(p.id).metadata, null);
  assert.throws(() => svc.removeMetadata(p.id), /没有注释表/);
});
