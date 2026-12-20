import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAccessions, fetchNcbi, recordName, recordsToFasta } from '../core/ncbi.ts';
import { Store } from '../app/store.ts';
import { Service } from '../app/service.ts';
import { UserError } from '../core/util.ts';

const DB: Record<string, { org: string; title: string; seq: string }> = {
  'AB000263.1': { org: 'Homo sapiens', title: 'Homo sapiens mRNA for prepro cortistatin like peptide', seq: 'ACAAGATGCCATTGTCCCCCGGCCTCCTGCTGCTGCTGCTCTCCGGGGCCACGGCCACCGCTGCCCTGCCCCTGGAGGGTGGCCCCACCGGCCGAGACAGCGAGCATATGCAGGAAGCGGCAGGAATAAGGAAAAGCAGCCTCCTGACTTTCCTCGCTTGGTGGTTTGAGTGGACCTCCCAGGCCAGTGCCGGGCCCCTCATAGGAGAGGAAGCTCGGGAGGTGGCCAGGCGGCAGGAAGGCGCACCCCCCCAGCAATCCGCGCGCCGGGACAGAATGCCCTGCAGGAACTTCTTCTGGAAGACCTTCTCCTCCTGCAAATAAAACCTCACCCATGAATGCTCACGCAAGTTTAATTACAGACCTGAA' },
  'AF086833.2': { org: 'Ebola virus', title: 'Ebola virus - Mayinga, complete genome', seq: 'CGGACACACAAAAAGAAAGAAGAATTTTTAGGATCTTTTGTGTGCGAATAACTATGAGGAAGATTAATAATTTTCCTCTCATTGAAATTTATATCGGAATTTAAATTGAAATTGTTACTGTAATCACACCTGGTTTGTTTCAGAGCCACATCACAAAGATAGAGAACAACCTAGGTCTCCGAAGGGAGCAAGGGCATCAGTGTGCTCAGTTGAAAATCCCTTGTCAACACCTAGGTCTTATCACATCACAAGTTCCACCTCAGACTCTGAGGGTGATCCAAATAAAGGCA' },
};

function fakeFetch(opts: { fail500Times?: number; down?: boolean } = {}) {
  let fails = opts.fail500Times ?? 0;
  const calls: string[] = [];
  const f = async (url: string, init: { body: string }) => {
    calls.push(url);
    if (opts.down) throw new Error('getaddrinfo ENOTFOUND');
    if (fails > 0) {
      fails--;
      return { ok: false, status: 503, text: async () => '' };
    }
    const p = new URLSearchParams(init.body);
    assert.equal(p.get('tool'), 'phylo-studio');
    assert.equal(p.get('email'), null, '不发送个人信息');
    const ids = (p.get('id') ?? '').split(',');
    const hits = Object.keys(DB).filter((k) => ids.some((i) => k.startsWith(i.replace(/\.\d+$/, ''))));
    if (url.includes('esummary')) {
      const result: any = { uids: hits.map((_, i) => String(i)) };
      hits.forEach((k, i) => (result[String(i)] = { accessionversion: k, organism: DB[k].org, title: DB[k].title }));
      return { ok: true, status: 200, text: async () => JSON.stringify({ result }) };
    }
    return { ok: true, status: 200, text: async () => hits.map((k) => `>${k} ${DB[k].title}\n${DB[k].seq}`).join('\n') + '\n' };
  };
  return { f, calls };
}

test('解析登录号：去重、分隔符、无效输入', () => {
  const r = parseAccessions('ab000263, AB000263\nAF086833.2；NC_045512.2 hello >MN908947');
  assert.deepEqual(r.valid, ['AB000263', 'AF086833.2', 'NC_045512.2', 'MN908947']);
  assert.deepEqual(r.invalid, ['hello']);
});

test('下载：物种名、缺失登录号、服务器错误自动重试、网络不通', async () => {
  const { f } = fakeFetch({ fail500Times: 1 });
  const r = await fetchNcbi(['AB000263', 'AF086833.2', 'XX12345678'], 'nuccore', f as any);
  assert.deepEqual(r.records.map((x) => recordName(x, 'organism_accession')), ['Homo sapiens AB000263.1', 'Ebola virus AF086833.2']);
  assert.deepEqual(r.missing, ['XX12345678']);
  assert.equal(recordName(r.records[0], 'accession'), 'AB000263.1');
  assert.ok(recordsToFasta(r.records, 'title').startsWith('>AB000263.1 Homo sapiens mRNA'));
  await assert.rejects(fetchNcbi(['XX12345678'], 'nuccore', fakeFetch().f as any), /没有找到/);
  await assert.rejects(fetchNcbi(['AB000263'], 'nuccore', fakeFetch({ down: true }).f as any), /无法连接 NCBI/);
  await assert.rejects(fetchNcbi([], 'nuccore', fakeFetch().f as any), UserError);
});

let dir: string;
let svc: Service;
const realFetch = globalThis.fetch;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'phylo-ncbi-'));
  svc = new Service(new Store(dir));
  globalThis.fetch = fakeFetch().f as any;
});
after(() => {
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});

test('服务：下载为后台任务，导入序列并给出缺失提示；追加模式', async () => {
  const p = svc.createProject('NCBI');
  assert.throws(() => svc.startFetchNcbi(p.id, 'hello world', 'nuccore', 'organism_accession', 'replace'), /没有识别出登录号/);
  assert.throws(() => svc.startFetchNcbi(p.id, 'AB000263', 'nuccore', 'organism_accession', 'replace'), /至少需要 2 个/);
  const j = svc.startFetchNcbi(p.id, 'AB000263 AF086833.2 XX12345678', 'nuccore', 'organism_accession', 'replace');
  const done = await svc.jobs.wait(j.id, 10_000);
  assert.equal(done.status, 'done', done.error);
  assert.match(done.note ?? '', /XX12345678/);
  const names = svc.store.read(p.id).dataset!.sequences.map((x) => x.name);
  assert.deepEqual(names, ['Homo sapiens AB000263.1', 'Ebola virus AF086833.2']);
  const j2 = svc.startFetchNcbi(p.id, 'AB000263', 'nuccore', 'accession', 'append');
  assert.equal((await svc.jobs.wait(j2.id, 10_000)).status, 'done');
  assert.equal(svc.store.read(p.id).dataset!.sequences.length, 3);
});
