import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../app/store.ts';
import { Service } from '../app/service.ts';
import { italicSpan, renderTree } from '../core/render.ts';
import { planRename } from '../core/rename.ts';
import { buildMetaTable, matchMeta, columnScale, isNumericColumn } from '../core/annotate.ts';
import { defaultStyle } from '../core/style.ts';
import { parseNewick, leafNames } from '../core/tree.ts';

let dir: string;
let svc: Service;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'phylo-r1-'));
  svc = new Service(new Store(dir));
});
after(() => {
  svc.jobs.cancelAll();
  rmSync(dir, { recursive: true, force: true });
});

test('斜体只用于学名部分', () => {
  assert.deepEqual(italicSpan('Gallus gallus MN123456.1'), ['', 'Gallus gallus', ' MN123456.1']);
  assert.deepEqual(italicSpan('黑雁 Branta bernicla'), ['黑雁 ', 'Branta bernicla', '']);
  assert.deepEqual(italicSpan('Passer sp. KX1234'), ['', 'Passer', ' sp. KX1234']);
  assert.deepEqual(italicSpan('麻雀'), ['麻雀', '', '']);
  const r = renderTree("(('Homo sapiens AB1234','Pan paniscus'):1,'Gorilla gorilla');", {}, { ...defaultStyle(), italic: true });
  assert.ok(r.svg.includes('<tspan font-style="italic">Homo sapiens</tspan> AB1234'));
});

test('批量改名规则', () => {
  const names = ['Homo sapiens NC_012920.1', 'Pan_troglodytes_NC_001643.1', 'Gorilla gorilla gorilla AB000263'];
  const strip = planRename(names, {}, { kind: 'stripAccession' });
  assert.equal(strip.get(names[0]), 'Homo sapiens');
  assert.equal(strip.get(names[1]), 'Pan_troglodytes');
  assert.equal(strip.get(names[2]), 'Gorilla gorilla gorilla');
  const sp = planRename(names, {}, { kind: 'speciesOnly' });
  assert.equal(sp.get(names[1]), 'Pan troglodytes');
  const tb = planRename(names, {}, { kind: 'table', text: 'old,new\nHomo sapiens NC_012920.1,人\n' });
  assert.equal(tb.get(names[0]), '人');
  assert.equal(tb.size, 1);
  const re = planRename(names, { [names[0]]: 'Human' }, { kind: 'replace', find: 'Hu', replace: 'Wo' });
  assert.equal(re.get(names[0]), 'Woman');
  assert.throws(() => planRename(names, {}, { kind: 'replace', find: '(', replace: '', regex: true }), /正则/);
  const reset = planRename(names, { [names[0]]: 'Human' }, { kind: 'reset' });
  assert.equal(reset.get(names[0]), null);
});

test('注释表：登录号在名字任意位置都能匹配；小数列自动用渐变色', () => {
  const meta = buildMetaTable('acc,habitat,mass\nNC_012920.1,savanna,62.5\nnc_001643,forest,45.1\n', 't.csv');
  const m = matchMeta(meta, ['Homo sapiens NC_012920.1', 'Pan_troglodytes_NC_001643.1', 'Taxon A']);
  assert.equal(m.values.get('Homo sapiens NC_012920.1')?.habitat, 'savanna');
  assert.equal(m.values.get('Pan_troglodytes_NC_001643.1')?.habitat, 'forest');
  assert.deepEqual(m.unmatchedTaxa, ['Taxon A']);
  assert.equal(isNumericColumn(['62.5', '45.1', '170.2', '8.3', '']), true);
  assert.equal(isNumericColumn(['2019', '2020', '2021', '2022']), false);
  assert.equal(columnScale('y', ['2019', '2020', '2021'], {}, 0, 'numeric').kind, 'numeric');
  assert.equal(columnScale('m', ['1.5', '2.5', '3.5', '4.5'], {}, 0, 'categorical').kind, 'categorical');
});

test('导出的 Newick 与树图的定根一致；方法描述带引用编号', async () => {
  const p = svc.createProject('定根');
  svc.importSequences(p.id, '>A\nACGTACGTAAACGT\n>B\nACGTACGTACACGT\n>C\nACGAACGTACACGA\n>D\nTCGAACGAACTCGA\n>E\nTCGTACGAACTCGT\n', 'x.fa');
  const j = svc.startBuild(p.id, { method: 'nj', model: 'p', gaps: 'pairwise', replicates: 50, seed: 1 });
  await svc.jobs.wait(j.id, 60_000);
  svc.style(p.id, [{ op: 'setRoot', root: { mode: 'outgroup', taxa: ['D'] } }]);
  const nwk = svc.exportNewick(p.id);
  const t = parseNewick(nwk);
  // 根的一个孩子就是外类群 D
  assert.ok(t.children.some((c) => !c.children.length && c.name === 'D'), nwk);
  assert.equal(leafNames(t).length, 5);
  const m = svc.methods(p.id, 'zh');
  assert.match(m.text, /\[1\]/);
  assert.ok(m.refs.length >= 1 && !m.refs.some((r) => r.includes('官网')));
});
