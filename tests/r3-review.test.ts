// 第 3 轮复查：撤销“恢复默认样式”时恢复用户选的根；MEGA 推断的匹配字符“.”出现在第一条序列时按缺口处理
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../app/store.ts';
import { Service } from '../app/service.ts';
import { parseSequenceFile } from '../core/seqio.ts';

let dir: string;
let svc: Service;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ps-r3-'));
  svc = new Service(new Store(dir));
});
after(() => rmSync(dir, { recursive: true, force: true }));

const NWK = '((A:1,B:1):1,(C:1,D:2):1,E:3);';

test('撤销“恢复默认样式”：恢复用户明确选择的定根方式（不被自动定根覆盖）', () => {
  const p = svc.createProject('undo-reset');
  svc.importTree(p.id, NWK, 't.nwk');
  assert.equal(svc.store.read(p.id).style.root.mode, 'asis'); // 导入的树默认按原样显示根
  svc.style(p.id, [{ op: 'setRoot', root: { mode: 'midpoint' } }]);
  svc.style(p.id, [{ op: 'setOption', key: 'fontSize', value: 20 }]);
  svc.style(p.id, [{ op: 'reset' }]);
  assert.equal(svc.store.read(p.id).style.root.mode, 'asis');
  svc.undo(p.id);
  const q = svc.store.read(p.id);
  assert.equal(q.style.root.mode, 'midpoint');
  assert.equal(q.style.fontSize, 20);
  // 重做“恢复默认样式”：回到自动定根
  svc.redo(p.id);
  assert.equal(svc.store.read(p.id).style.root.mode, 'asis');
  // 再撤销一次，仍然是用户选的中点定根
  svc.undo(p.id);
  assert.equal(svc.store.read(p.id).style.root.mode, 'midpoint');
});

test('撤销唯一一次定根操作后，根重新跟随当前树自动决定', () => {
  const p = svc.createProject('undo-setroot');
  svc.importTree(p.id, NWK, 't.nwk');
  svc.style(p.id, [{ op: 'setRoot', root: { mode: 'midpoint' } }]);
  svc.undo(p.id);
  assert.equal(svc.store.read(p.id).style.root.mode, 'asis');
  // 之后导入的树仍然按原样显示根
  svc.importTree(p.id, '((A:1,C:1):1,(B:1,D:2):1,E:3);', 't2.nwk');
  assert.equal(svc.store.read(p.id).style.root.mode, 'asis');
});

test('旧项目（没有 undoRoot 记录）撤销仍然可用', () => {
  const p = svc.createProject('legacy-undo');
  svc.importTree(p.id, NWK, 't.nwk');
  svc.style(p.id, [{ op: 'setOption', key: 'fontSize', value: 18 }]);
  svc.store.update(p.id, (q) => {
    delete q.undoRoot;
    delete q.redoRoot;
  });
  svc.undo(p.id);
  svc.redo(p.id);
  assert.equal(svc.store.read(p.id).style.fontSize, 18);
});

test('导出的项目文件不含撤销记录', () => {
  const p = svc.createProject('export-undo');
  svc.importTree(p.id, NWK, 't.nwk');
  svc.style(p.id, [{ op: 'setOption', key: 'fontSize', value: 18 }]);
  const out = JSON.parse(svc.exportProject(p.id)).project;
  assert.equal(out.undo, undefined);
  assert.equal(out.undoRoot, undefined);
  assert.equal(out.redoRoot, undefined);
});

test('MEGA：没有声明 Identical 时，第一条序列里的“.”按缺口处理（不报错）', () => {
  const r = parseSequenceFile('#mega\n!Title x;\n#a ACGT.ACGT\n#b ACGTTACGT\n#c ACGTAACGT\n');
  assert.deepEqual(r.sequences.map((s) => s.seq), ['ACGT-ACGT', 'ACGTTACGT', 'ACGTAACGT']);
  assert.ok(r.warnings.some((w) => w.includes('按缺口')));
});

test('MEGA：第一条序列没有“.”时，“.”仍按“与第一条序列相同”处理', () => {
  const r = parseSequenceFile('#mega\n!Title x;\n#a ACGTAACGT\n#b ....T....\n#c ..-......\n');
  assert.deepEqual(r.sequences.map((s) => s.seq), ['ACGTAACGT', 'ACGTTACGT', 'AC-TAACGT']);
});

test('MEGA：明确声明 Identical=. 而第一条序列含“.”时仍然报错', () => {
  assert.throws(() => parseSequenceFile('#mega\n!Format DataType=Nucleotide Identical=.;\n#a ACGT.ACGT\n#b ACGTTACGT\n'), /匹配字符/);
});
