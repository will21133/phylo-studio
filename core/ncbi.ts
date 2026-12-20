import { UserError } from './util.ts';
import { parseSequenceFile } from './seqio.ts';

/** 从 NCBI 搜索和下载序列（E-utilities）。只发送检索词和登录号，不附带任何个人信息。 */

export type NcbiDb = 'nuccore' | 'protein';
export type NameStyle = 'organism_accession' | 'accession' | 'title';

const EUTILS = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';
const ACC_RE = /^[A-Za-z]{1,6}_?\d{4,}(\.\d+)?$/;
export const MAX_ACCESSIONS = 500;
const BATCH = 200;

export function parseAccessions(text: string): { valid: string[]; invalid: string[] } {
  const tokens = String(text ?? '')
    .split(/[\s,;，；、]+/)
    .map((t) => t.trim().replace(/^>/, ''))
    .filter(Boolean);
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const t of tokens) {
    if (!ACC_RE.test(t)) {
      invalid.push(t);
      continue;
    }
    const k = t.toUpperCase();
    if (seen.has(k)) continue;
    seen.add(k);
    valid.push(k);
  }
  return { valid, invalid };
}

const base = (acc: string) => acc.toUpperCase().replace(/\.\d+$/, '');

export interface NcbiRecord {
  accession: string; // 带版本号，如 MN908947.3
  organism: string;
  title: string;
  seq: string;
}

type Fetcher = (url: string, init: { method: string; body: string; headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

async function post(fetcher: Fetcher, path: string, params: Record<string, string>, signal?: AbortSignal): Promise<string> {
  const body = new URLSearchParams({ ...params, tool: 'phylo-studio' }).toString();
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetcher(`${EUTILS}/${path}`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal });
      if (r.ok) return await r.text();
      if (r.status === 429 || r.status >= 500) {
        await new Promise((res) => setTimeout(res, 800 * (attempt + 1)));
        lastErr = new Error(`HTTP ${r.status}`);
        continue;
      }
      throw new UserError(`NCBI 返回错误（HTTP ${r.status}）。请检查登录号是否正确。`);
    } catch (e: any) {
      if (e instanceof UserError) throw e;
      if (e?.name === 'AbortError') throw new UserError('已取消。');
      lastErr = e;
      await new Promise((res) => setTimeout(res, 800 * (attempt + 1)));
    }
  }
  throw new UserError(`无法连接 NCBI，请检查网络后重试。${lastErr ? `（${String((lastErr as Error).message ?? lastErr).slice(0, 80)}）` : ''}`);
}

export async function fetchNcbi(
  accessions: string[],
  db: NcbiDb,
  fetcher: Fetcher,
  onProgress?: (f: number, msg: string) => void,
  signal?: AbortSignal,
): Promise<{ records: NcbiRecord[]; missing: string[] }> {
  if (!accessions.length) throw new UserError('请输入至少一个登录号。');
  if (accessions.length > MAX_ACCESSIONS) throw new UserError(`一次最多下载 ${MAX_ACCESSIONS} 个登录号。`);
  if (db !== 'nuccore' && db !== 'protein') throw new UserError('数据库只能是核酸或蛋白质。');
  const meta = new Map<string, { accession: string; organism: string; title: string }>();
  const seqs = new Map<string, { accession: string; title: string; seq: string }>();
  const batches: string[][] = [];
  for (let i = 0; i < accessions.length; i += BATCH) batches.push(accessions.slice(i, i + BATCH));
  let done = 0;
  for (const b of batches) {
    // 物种名
    const js = await post(fetcher, 'esummary.fcgi', { db, id: b.join(','), retmode: 'json' }, signal);
    try {
      const j = JSON.parse(js);
      for (const uid of j?.result?.uids ?? []) {
        const it = j.result[uid];
        const acc = String(it?.accessionversion ?? it?.caption ?? '');
        if (!acc) continue;
        meta.set(base(acc), { accession: acc, organism: String(it?.organism ?? '').trim(), title: String(it?.title ?? '').trim() });
      }
    } catch {
      /* 摘要失败时仍然可以用 FASTA 标题 */
    }
    onProgress?.((done + 0.5) / batches.length, `正在下载序列（${Math.min(accessions.length, done * BATCH + b.length)}/${accessions.length}）`);
    // 序列
    const fasta = await post(fetcher, 'efetch.fcgi', { db, id: b.join(','), rettype: 'fasta', retmode: 'text' }, signal);
    if (fasta.trim().startsWith('>')) {
      const parsed = parseSequenceFile(fasta);
      for (const s of parsed.sequences) {
        const acc = s.name.split(/\s+/)[0];
        seqs.set(base(acc), { accession: acc, title: s.name.slice(acc.length).trim(), seq: s.seq });
      }
    }
    done++;
    onProgress?.(done / batches.length, `正在下载序列（${Math.min(accessions.length, done * BATCH)}/${accessions.length}）`);
  }
  const records: NcbiRecord[] = [];
  const missing: string[] = [];
  for (const a of accessions) {
    const s = seqs.get(base(a));
    if (!s) {
      missing.push(a);
      continue;
    }
    const m = meta.get(base(a));
    records.push({ accession: m?.accession || s.accession, organism: m?.organism || '', title: m?.title || s.title, seq: s.seq });
  }
  if (!records.length) throw new UserError(`NCBI 中没有找到这些登录号：${missing.slice(0, 10).join('、')}${missing.length > 10 ? ' 等' : ''}。请确认数据库（核酸 / 蛋白质）选得对。`);
  return { records, missing };
}

export function recordName(r: NcbiRecord, style: NameStyle): string {
  if (style === 'accession') return r.accession;
  if (style === 'title') return `${r.accession} ${r.title}`.trim();
  return r.organism ? `${r.organism} ${r.accession}` : r.accession;
}

export function recordsToFasta(records: NcbiRecord[], style: NameStyle): string {
  return records.map((r) => `>${recordName(r, style).replace(/[\r\n>]/g, ' ')}\n${r.seq}`).join('\n') + '\n';
}

export interface NcbiHit {
  accession: string;
  organism: string;
  title: string;
  length: number;
}

/** 按关键词搜索（如“Passer montanus COI”），返回前 retmax 条摘要。 */
export async function searchNcbi(
  term: string,
  db: NcbiDb,
  fetcher: Fetcher,
  retmax = 100,
  signal?: AbortSignal,
): Promise<{ total: number; hits: NcbiHit[] }> {
  const q = String(term ?? '').trim();
  if (!q) throw new UserError('请输入检索词，例如“Passer montanus COI”。');
  if (q.length > 500) throw new UserError('检索词太长。');
  if (db !== 'nuccore' && db !== 'protein') throw new UserError('数据库只能是核酸或蛋白质。');
  const n = Math.max(1, Math.min(200, Math.floor(Number(retmax) || 100)));
  const js = await post(fetcher, 'esearch.fcgi', { db, term: q, retmax: String(n), retmode: 'json', sort: 'relevance' }, signal);
  let ids: string[] = [];
  let total = 0;
  try {
    const j = JSON.parse(js);
    ids = (j?.esearchresult?.idlist ?? []).map(String);
    total = Number(j?.esearchresult?.count ?? ids.length) || 0;
  } catch {
    throw new UserError('NCBI 返回的搜索结果无法识别，请稍后重试。');
  }
  if (!ids.length) return { total: 0, hits: [] };
  const sj = await post(fetcher, 'esummary.fcgi', { db, id: ids.join(','), retmode: 'json' }, signal);
  const hits: NcbiHit[] = [];
  try {
    const j = JSON.parse(sj);
    for (const uid of ids) {
      const it = j?.result?.[uid];
      const acc = String(it?.accessionversion ?? it?.caption ?? '');
      if (!acc) continue;
      hits.push({ accession: acc, organism: String(it?.organism ?? '').trim(), title: String(it?.title ?? '').trim(), length: Number(it?.slen) || 0 });
    }
  } catch {
    throw new UserError('NCBI 返回的摘要无法识别，请稍后重试。');
  }
  return { total, hits };
}

export interface HitFlags {
  /** 标题含 UNVERIFIED（GenBank 未核实记录） */
  unverified: boolean;
  /** 全基因组 / 细胞器全基因组 */
  genome: boolean;
  /** 长度明显偏离中位数（> 3 倍或 < 1/3） */
  outlier: boolean;
}

const GENOME_RE = /\b(?:complete|whole)\s+(?:[a-z]+\s+)?genome\b|\bplastome\b|\bgenome\s+assembly\b/i;

/** 每条搜索结果的提示标记（界面显示，并用于默认勾选）。 */
export function hitFlags(hits: NcbiHit[]): Map<string, HitFlags> {
  const lens = hits.map((h) => h.length).filter((x) => x > 0).sort((a, b) => a - b);
  const med = lens.length ? lens[Math.floor(lens.length / 2)] : 0;
  const out = new Map<string, HitFlags>();
  for (const h of hits) {
    out.set(h.accession, {
      unverified: /\bUNVERIFIED\b/i.test(h.title),
      genome: GENOME_RE.test(h.title),
      outlier: med > 0 && h.length > 0 && (h.length > med * 3 || h.length < med / 3),
    });
  }
  return out;
}

/**
 * 默认勾选：每个物种一条长度最接近中位数的记录；不选 UNVERIFIED、全基因组和长度异常的记录
 * （某个物种只有这类记录时就不选它，用户可以手动勾上）。
 */
export function defaultPicks(hits: NcbiHit[], max = 30): string[] {
  const flags = hitFlags(hits);
  const ok = hits.filter((h) => {
    const f = flags.get(h.accession)!;
    return !f.unverified && !f.genome && !f.outlier;
  });
  const lens = ok.map((h) => h.length).sort((a, b) => a - b);
  const med = lens[Math.floor(lens.length / 2)] ?? 0;
  const best = new Map<string, NcbiHit>();
  for (const h of ok) {
    const k = h.organism.toLowerCase() || h.accession;
    const cur = best.get(k);
    if (!cur || Math.abs(h.length - med) < Math.abs(cur.length - med)) best.set(k, h);
  }
  return [...best.values()].slice(0, max).map((h) => h.accession);
}
