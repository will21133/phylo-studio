import { UserError, hashString, newId } from '../core/util.ts';
import { parseSequenceFile, toFasta, alignmentStats, normalizeForType, typeLabel, type Seq, type SeqType } from '../core/seqio.ts';
import { parseNewick, toNewick, leafNames, collectSplits, compareTrees } from '../core/tree.ts';
import { trimGappyColumns } from '../core/trim.ts';
import { parseTreeFile, extractSupports, supportChoiceNote, stripNodeAnnotations, matchTaxa, taxaMatchReport, renameLeaves, SUPPORT_NOTE_PREFIX } from '../core/treeimport.ts';
import { parseAccessions, fetchNcbi, searchNcbi, recordsToFasta, MAX_ACCESSIONS, type NcbiDb, type NameStyle, type NcbiRecord } from '../core/ncbi.ts';
import { buildMetaTable, matchMeta, columnScale } from '../core/annotate.ts';
import { encode, baseWeights, distanceMatrix, type DistModel, type GapMode } from '../core/distance.ts';
import { defaultStyle, applyStyleCommand, sanitizeStyle, type StyleCommand } from '../core/style.ts';
import { planRename, type RenameRule } from '../core/rename.ts';
import { applyRootStyle, renderTree, type RenderOptions, type RenderResult } from '../core/render.ts';
import { methodsText } from '../core/methods.ts';
import { exampleDataset } from '../core/simulate.ts';
import type { NjOutput } from '../core/njbuild.ts';
import { validateNjInput } from '../core/njbuild.ts';
import type { Project, TreeRecord, BuildParams, HistoryEntry, Alignment } from '../core/model.ts';
import { SCHEMA_VERSION } from '../core/model.ts';
import { Store } from './store.ts';
import { JobManager, workerRunner, type JobInfo } from './jobs.ts';
import { runMafft, runIqtree, runTrimal, detectEngines, validateIqtreeParams, type TrimalMode } from './engines.ts';

export type Actor = 'user' | 'ai';
const MAX_HISTORY = 500;
const MAX_UNDO = 100;
const MAX_TREES = 50;

function log(p: Project, source: Actor, text: string) {
  const e: HistoryEntry = { at: new Date().toISOString(), source, text };
  p.history.push(e);
  if (p.history.length > MAX_HISTORY) p.history.splice(0, p.history.length - MAX_HISTORY);
}

function checkName(name: unknown, what = '名称'): string {
  if (typeof name !== 'string') throw new UserError(`${what}不能为空。`);
  const n = name.replace(/[\r\n\t]/g, ' ').trim();
  if (!n) throw new UserError(`${what}不能为空。`);
  if (n.length > 120) throw new UserError(`${what}太长了（最多 120 个字符）。`);
  return n;
}

export class Service {
  readonly store: Store;
  readonly jobs = new JobManager();

  constructor(store: Store) {
    this.store = store;
  }

  // ---------- 项目 ----------

  createProject(name: string, source: Actor = 'user'): Project {
    const now = new Date().toISOString();
    const p: Project = {
      schema: SCHEMA_VERSION,
      id: newId('p'),
      name: checkName(name, '项目名称'),
      createdAt: now,
      updatedAt: now,
      rev: 0,
      dataset: null,
      alignment: null,
      trees: [],
      activeTreeId: null,
      style: defaultStyle(),
      undo: [],
      redo: [],
      history: [],
    };
    log(p, source, `创建项目“${p.name}”`);
    this.store.create(p);
    return p;
  }

  renameProject(id: string, name: string, source: Actor = 'user'): Project {
    const n = checkName(name, '项目名称');
    return this.store.update(id, (p) => {
      log(p, source, `项目改名为“${n}”`);
      p.name = n;
    }).project;
  }

  deleteProject(id: string): void {
    const running = this.jobs.running(id);
    if (running) this.jobs.cancel(running.id);
    this.store.moveToTrash(id);
  }

  // ---------- 数据 ----------

  importSequences(id: string, text: string, fileName: string, source: Actor = 'user', mode: 'replace' | 'append' = 'replace', fromJob = false, type?: SeqType) {
    if (!fromJob && this.jobs.running(id)) throw new UserError('有任务正在运行，请等它完成或取消后再导入。');
    if (type !== undefined) checkSeqType(type);
    if (mode === 'append') return this.appendSequences(id, text, fileName, source, type);
    const parsed = parseSequenceFile(text, { type });
    if (parsed.sequences.length < 2) {
      throw new UserError('文件里只有 1 条序列。建树至少需要 3 条序列，请导入包含多条序列的文件；如果是要加到现有数据里，请选择“追加”。');
    }
    const src = checkName(fileName || '导入的序列', '文件名');
    const now = new Date().toISOString();
    const { project } = this.store.update(id, (p) => {
      const seqText = parsed.sequences.map((s) => s.name + '\n' + s.seq).join('\n');
      p.dataset = {
        sourceName: src,
        format: parsed.format,
        type: parsed.type,
        importedAt: now,
        sequences: parsed.sequences,
        hash: hashString(seqText),
      };
      if (parsed.aligned) {
        p.alignment = {
          method: 'input',
          createdAt: now,
          sequences: parsed.sequences.map((s) => ({ ...s })),
          datasetHash: p.dataset.hash,
          hash: hashString(seqText),
        };
      } else p.alignment = null;
      log(p, source, `导入 ${parsed.sequences.length} 条${parsed.type === 'dna' ? 'DNA' : '蛋白质'}序列（${src}，${parsed.format} 格式）${parsed.aligned ? '，已是比对好的数据' : ''}`);
    });
    return { project, warnings: parsed.warnings, aligned: parsed.aligned, type: parsed.type, count: parsed.sequences.length };
  }

  private appendSequences(id: string, text: string, fileName: string, source: Actor, type?: SeqType) {
    const parsed = parseSequenceFile(text, { type });
    const src = checkName(fileName || '追加的序列', '文件名');
    const warnings = [...parsed.warnings];
    let added = 0;
    const { project } = this.store.update(id, (p) => {
      if (!p.dataset) throw new UserError('还没有序列，不能追加。请直接导入。');
      if (p.dataset.type !== parsed.type) {
        throw new UserError(`现有数据是${p.dataset.type === 'dna' ? 'DNA' : '蛋白质'}序列，新文件是${parsed.type === 'dna' ? 'DNA' : '蛋白质'}序列，不能混在一起。`);
      }
      const names = new Set(p.dataset.sequences.map((x) => x.name));
      const seqs = [...p.dataset.sequences];
      for (const q of parsed.sequences) {
        let name = q.name;
        if (names.has(name)) {
          let k = 2;
          while (names.has(`${q.name} (${k})`)) k++;
          name = `${q.name} (${k})`;
          warnings.push(`新序列“${q.name}”和已有序列重名，已改名为“${name}”。`);
        }
        names.add(name);
        // 追加的序列一律去掉缺口：合并后需要重新比对
        seqs.push({ name, seq: q.seq.replace(/[-?]/g, '') || q.seq });
        added++;
      }
      if (seqs.length > 5000) throw new UserError('合并后序列超过 5000 条，目前不支持。');
      // 原来的序列也要去掉缺口，保证重新比对时一致
      p.dataset.sequences = seqs.map((x) => ({ name: x.name, seq: x.seq.replace(/[-?]/g, '') }));
      p.dataset.hash = hashString(p.dataset.sequences.map((x) => x.name + '\n' + x.seq).join('\n'));
      p.dataset.sourceName = `${p.dataset.sourceName} + ${src}`;
      p.alignment = null;
      log(p, source, `追加 ${added} 条序列（${src}），需要重新比对`);
    });
    return { project, warnings, aligned: false, type: parsed.type, count: project.dataset!.sequences.length, added };
  }

  /**
   * 修改数据类型（自动判断有误时使用）。
   * 程序比对（MAFFT / 内置）的打分方式依赖类型，需要重新比对；文件自带的比对保留。
   * 按原类型建的树标记为过期；改回原类型时恢复。
   */
  setDataType(id: string, type: SeqType, source: Actor = 'user') {
    checkSeqType(type);
    if (this.jobs.running(id)) throw new UserError('有任务正在运行，请等它完成或取消后再修改数据类型。');
    const cur = this.store.read(id);
    if (!cur.dataset) throw new UserError('还没有导入序列。');
    if (cur.dataset.type === type) return { project: cur, type, changed: false, realign: false };
    let changed = false;
    let realign = false;
    const { project } = this.store.update(id, (p) => {
      if (!p.dataset) throw new UserError('还没有导入序列。');
      const old = p.dataset.type;
      if (old === type) return;
      const seqs = normalizeForType(p.dataset.sequences, type);
      const hashOf = (xs: Seq[]) => hashString(xs.map((x) => x.name + '\n' + x.seq).join('\n'));
      const oldHash = p.dataset.hash;
      p.dataset.sequences = seqs;
      p.dataset.type = type;
      p.dataset.hash = hashOf(seqs);
      if (p.alignment?.method === 'input' && p.alignment.datasetHash === oldHash) {
        const a = p.alignment;
        a.sequences = normalizeForType(a.sequences, type);
        if (a.untrimmed) a.untrimmed = normalizeForType(a.untrimmed, type);
        a.datasetHash = p.dataset.hash;
        a.hash = hashOf(a.sequences);
      } else if (p.alignment) {
        p.alignment = null;
        realign = true;
      }
      for (const t of p.trees) {
        if (!t.alignmentHash) continue;
        if (t.alignmentHash.endsWith(`@${type}`)) t.alignmentHash = t.alignmentHash.slice(0, -type.length - 1);
        else if (!t.alignmentHash.includes('@')) t.alignmentHash = `${t.alignmentHash}@${old}`;
      }
      changed = true;
      log(p, source, `数据类型从${typeLabel(old)}改为${typeLabel(type)}${realign ? '，需要重新比对' : ''}`);
    });
    return { project, type, changed, realign };
  }

  /** 批量改显示名称：preview=true 只返回将要发生的变化 */
  renameTaxa(id: string, rule: RenameRule, preview: boolean, source: Actor = 'user') {
    const p = this.store.read(id);
    const names = p.dataset?.sequences.map((x) => x.name) ?? (p.trees.length ? leafNames(parseNewick(this.activeTree(p).newick)) : []);
    if (!names.length) throw new UserError('还没有序列或树。');
    const plan = planRename(names, p.style.labels, rule);
    const changes = [...plan].map(([name, label]) => ({ name, from: p.style.labels[name] ?? name, to: label ?? name }));
    if (!preview && changes.length) this.style(id, [...plan].map(([name, label]) => ({ op: 'setLabel' as const, name, label })), source);
    return { changed: changes.length, total: names.length, changes };
  }

  /** 在 NCBI 中按关键词搜索（不修改项目） */
  async searchNcbi(term: string, db: NcbiDb, retmax?: number) {
    return searchNcbi(term, db, fetch as any, retmax);
  }

  /** 按登录号从 NCBI 下载序列（后台任务） */
  startFetchNcbi(id: string, text: string, db: NcbiDb, style: NameStyle, mode: 'replace' | 'append', source: Actor = 'user'): JobInfo {
    const p = this.store.read(id);
    const { valid, invalid } = parseAccessions(text);
    if (invalid.length && !valid.length)
      throw new UserError(`没有识别出登录号（如 NC_012920.1、AB000263）。“${invalid.slice(0, 5).join(' ')}”不像登录号；要按物种名或基因名查找，请用“搜索”。`);
    if (!valid.length) throw new UserError('请输入至少一个登录号。');
    if (valid.length > MAX_ACCESSIONS) throw new UserError(`一次最多下载 ${MAX_ACCESSIONS} 个登录号。`);
    if (!['organism_accession', 'accession', 'title'].includes(style)) throw new UserError('命名方式不正确。');
    if (mode === 'append' && !p.dataset) mode = 'replace';
    if (mode === 'replace' && valid.length < 2) throw new UserError('至少需要 2 个登录号；如果要加到现有序列里，请选择“追加”。');
    return this.jobs.start<{ records: NcbiRecord[]; missing: string[] }>(
      id,
      'fetch',
      '从 NCBI 下载',
      (progress) => {
        const ac = new AbortController();
        return { promise: fetchNcbi(valid, db, fetch as any, progress, ac.signal), cancel: () => ac.abort() };
      },
      (res) => {
        if (mode === 'replace' && res.records.length < 2)
          throw new UserError(`只下载到 ${res.records.length} 条序列，至少需要 2 条。没有找到：${res.missing.slice(0, 8).join('、') || '无'}。要加到现有序列里，请用追加（append）。`);
        const r = this.importSequences(id, recordsToFasta(res.records, style), `NCBI（${res.records.length} 条）`, source, mode, true);
        const notes = [...res.missing.length ? [`没有找到 ${res.missing.length} 个登录号：${res.missing.slice(0, 8).join('、')}${res.missing.length > 8 ? ' 等' : ''}`] : [], ...(invalid.length ? [`忽略了 ${invalid.length} 个不像登录号的输入：${invalid.slice(0, 8).join('、')}`] : []), ...r.warnings.slice(0, 3)];
        return notes.join('；');
      },
    );
  }

  trimAlignment(id: string, maxGapPercent: number, source: Actor = 'user'): Project {
    if (this.jobs.running(id)) throw new UserError('有任务正在运行，请等它完成或取消后再修改比对。');
    if (typeof maxGapPercent !== 'number' || !Number.isFinite(maxGapPercent)) throw new UserError('请输入缺口比例阈值。');
    return this.store.update(id, (p) => {
      if (!p.alignment) throw new UserError('还没有比对结果。');
      const base = p.alignment.untrimmed ?? p.alignment.sequences;
      const { sequences, removed } = trimGappyColumns(base, maxGapPercent / 100);
      if (removed === 0) {
        if (p.alignment.untrimmed) {
          p.alignment.sequences = base;
          delete p.alignment.untrimmed;
          delete p.alignment.trim;
          p.alignment.hash = hashString(base.map((x) => x.name + '\n' + x.seq).join('\n'));
        }
        log(p, source, `修剪比对：没有缺口比例超过 ${maxGapPercent}% 的列`);
        return;
      }
      p.alignment.untrimmed = base;
      p.alignment.sequences = sequences;
      p.alignment.trim = { method: 'gap', maxGap: maxGapPercent / 100, removed, originalLength: base[0].seq.length };
      p.alignment.hash = hashString(sequences.map((x) => x.name + '\n' + x.seq).join('\n'));
      log(p, source, `修剪比对：删除缺口比例超过 ${maxGapPercent}% 的 ${removed} 列，剩余 ${sequences[0].seq.length} 列`);
    }).project;
  }

  /** 用 trimAl 修剪比对（后台任务）。总是基于修剪前的原始比对。 */
  startTrimal(id: string, mode: TrimalMode, source: Actor = 'user'): JobInfo {
    const p = this.store.read(id);
    if (!p.alignment || (p.dataset && p.alignment.datasetHash !== p.dataset.hash)) throw new UserError('需要先完成比对。');
    const base = p.alignment.untrimmed ?? p.alignment.sequences;
    const baseHash = p.alignment.hash;
    return this.jobs.start<{ keep: number[]; version: string | null }>(
      id,
      'trim',
      `trimAl 修剪（${mode}）`,
      () => {
        const r = runTrimal(base, mode);
        return { promise: r.promise, cancel: r.handle.cancel };
      },
      (res) => {
        let note = '';
        this.store.update(id, (q) => {
          if (!q.alignment || q.alignment.hash !== baseHash) throw new UserError('修剪期间比对被修改了，结果已丢弃。');
          const L = base[0].seq.length;
          const keepSet = res.keep;
          const sequences = base.map((s) => ({ name: s.name, seq: keepSet.map((j) => s.seq[j]).join('') }));
          const empty = sequences.filter((s) => s.seq.replace(/[-?]/g, '') === '');
          if (empty.length) throw new UserError(`修剪后序列“${empty[0].name}”${empty.length > 1 ? `等 ${empty.length} 条` : ''}变成了全是缺口，结果未采用。可以换用 gappyout 模式，或先删除覆盖度很低的序列。`);
          q.alignment.untrimmed = base;
          q.alignment.sequences = sequences;
          q.alignment.trim = { method: 'trimal', mode, version: res.version ?? undefined, maxGap: 0, removed: L - keepSet.length, originalLength: L };
          q.alignment.hash = hashString(sequences.map((x) => x.name + '\n' + x.seq).join('\n'));
          log(q, source, `trimAl（${mode}）修剪比对：删除 ${L - keepSet.length} 列，剩余 ${keepSet.length} 列`);
          note = `删除 ${L - keepSet.length} 列，剩余 ${keepSet.length} 列`;
        });
        return note;
      },
    );
  }

  restoreAlignment(id: string, source: Actor = 'user'): Project {
    return this.store.update(id, (p) => {
      if (!p.alignment?.untrimmed) throw new UserError('比对没有被修剪过。');
      p.alignment.sequences = p.alignment.untrimmed;
      delete p.alignment.untrimmed;
      delete p.alignment.trim;
      p.alignment.hash = hashString(p.alignment.sequences.map((x) => x.name + '\n' + x.seq).join('\n'));
      log(p, source, '恢复修剪前的比对');
    }).project;
  }

  distances(id: string, model: DistModel, gaps: GapMode) {
    const p = this.store.read(id);
    if (!p.alignment || !p.dataset) throw new UserError('需要先完成比对，才能计算距离。');
    if (!['p', 'jc69', 'k2p', 'poisson'].includes(model)) throw new UserError('不认识的距离模型。');
    if (gaps !== 'pairwise' && gaps !== 'complete') throw new UserError('缺口处理方式不正确。');
    if (p.dataset.type === 'protein' && (model === 'jc69' || model === 'k2p')) throw new UserError('蛋白质序列请选择 p-距离 或 Poisson。');
    if (p.dataset.type === 'dna' && model === 'poisson') throw new UserError('DNA 序列请选择 p-距离、JC69 或 K2P。');
    const rows = p.alignment.sequences;
    if (rows.length > 3000) throw new UserError('序列超过 3000 条，距离矩阵太大，暂不支持。');
    const enc = encode(rows.map((r) => r.seq), p.dataset.type);
    const { D, failures } = distanceMatrix(enc, baseWeights(enc, gaps), model);
    const n = rows.length;
    const matrix: (number | null)[][] = [];
    for (let i = 0; i < n; i++) {
      const row: (number | null)[] = [];
      for (let j = 0; j < n; j++) {
        const v = i === j ? 0 : D[i * n + j];
        row.push(Number.isFinite(v) ? v : null);
      }
      matrix.push(row);
    }
    return { names: rows.map((r) => r.name), matrix, model, gaps, failures: failures.length };
  }

  distancesCsv(id: string, model: DistModel, gaps: GapMode): string {
    const d = this.distances(id, model, gaps);
    const q = (x: string) => (/[",\n]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x);
    const lines = ['' + ',' + d.names.map(q).join(',')];
    d.matrix.forEach((row, i) => lines.push(q(d.names[i]) + ',' + row.map((v) => (v === null ? 'NA' : v.toFixed(6))).join(',')));
    return '\uFEFF' + lines.join('\n') + '\n';
  }

  compare(id: string, treeA: string, treeB: string) {
    const p = this.store.read(id);
    const a = p.trees.find((t) => t.id === treeA);
    const b = p.trees.find((t) => t.id === treeB);
    if (!a || !b) throw new UserError('找不到要比较的树。');
    const r = compareTrees(parseNewick(a.newick), parseNewick(b.newick));
    return { a: a.name, b: b.name, ...r };
  }

  // ---------- 项目文件 ----------

  exportProject(id: string): string {
    const p = this.store.read(id);
    const { undo: _u, redo: _r, undoRoot: _ur, redoRoot: _rr, ...rest } = p;
    return JSON.stringify({ format: 'phylo-studio-project', version: 1, project: rest });
  }

  importProject(text: string, source: Actor = 'user'): Project {
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      throw new UserError('这个文件不是 Phylo Studio 项目文件。');
    }
    const q = data?.format === 'phylo-studio-project' ? data.project : null;
    if (!q || typeof q !== 'object') throw new UserError('这个文件不是 Phylo Studio 项目文件。');
    const warnings: string[] = [];
    // 只有和已有项目重名时才加“（导入）”，避免名称无谓变长
    const base = typeof q.name === 'string' && q.name.trim() ? q.name.trim().slice(0, 100) : '导入的项目';
    const taken = new Set(this.store.list().map((x) => x.name));
    const p = this.createProject(taken.has(base) ? base + '（导入）' : base, source);
    const isSeqs = (x: any) => Array.isArray(x) && x.every((s: any) => s && typeof s.name === 'string' && typeof s.seq === 'string' && /^[A-Za-z\-?*.]*$/.test(s.seq));
    return this.store.update(p.id, (t) => {
      if (q.dataset && isSeqs(q.dataset.sequences) && (q.dataset.type === 'dna' || q.dataset.type === 'protein')) {
        const seqs = q.dataset.sequences.map((s: Seq) => ({ name: s.name.slice(0, 500), seq: s.seq.toUpperCase() }));
        t.dataset = {
          sourceName: String(q.dataset.sourceName ?? '导入的项目').slice(0, 200),
          format: String(q.dataset.format ?? 'FASTA').slice(0, 20),
          type: q.dataset.type,
          importedAt: String(q.dataset.importedAt ?? new Date().toISOString()),
          sequences: seqs,
          hash: hashString(seqs.map((x: Seq) => x.name + '\n' + x.seq).join('\n')),
        };
        if (q.alignment && isSeqs(q.alignment.sequences) && q.alignment.sequences.length && new Set(q.alignment.sequences.map((s: Seq) => s.seq.length)).size === 1) {
          const al = q.alignment.sequences.map((s: Seq) => ({ name: s.name, seq: s.seq.toUpperCase() }));
          t.alignment = {
            method: ['mafft', 'builtin', 'input'].includes(q.alignment.method) ? q.alignment.method : 'input',
            engineVersion: typeof q.alignment.engineVersion === 'string' ? q.alignment.engineVersion.slice(0, 40) : undefined,
            createdAt: String(q.alignment.createdAt ?? new Date().toISOString()),
            sequences: al,
            datasetHash: t.dataset.hash,
            hash: typeof q.alignment.hash === 'string' ? q.alignment.hash : hashString(al.map((x: Seq) => x.name + '\n' + x.seq).join('\n')),
          };
        }
      }
      for (const tr of Array.isArray(q.trees) ? q.trees.slice(0, MAX_TREES) : []) {
        try {
          const parsed = parseNewick(String(tr.newick ?? ''));
          const supports: Record<string, number> = {};
          if (tr.supports && typeof tr.supports === 'object') for (const [k, v] of Object.entries(tr.supports)) if (typeof v === 'number' && v >= 0 && v <= 100) supports[k] = v;
          const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
          const str = (v: unknown, n = 80) => (typeof v === 'string' ? v.slice(0, n) : undefined);
          const pr = tr.params;
          let params: BuildParams | undefined;
          if (pr?.method === 'iqtree' && typeof pr.model === 'string') {
            params = { method: 'iqtree', model: pr.model.slice(0, 80), bootstrap: ['ufboot', 'standard', 'none'].includes(pr.bootstrap) ? pr.bootstrap : 'none', replicates: num(pr.replicates) ?? 0, seed: num(pr.seed) ?? 0 };
          } else if (pr?.method === 'nj' && ['p', 'jc69', 'k2p', 'poisson'].includes(pr.model)) {
            params = { method: 'nj', model: pr.model, gaps: pr.gaps === 'complete' ? 'complete' : 'pairwise', replicates: num(pr.replicates) ?? 0, seed: num(pr.seed) ?? 0 };
          }
          t.trees.push({
            createdAt: str(tr.createdAt, 40) ?? new Date().toISOString(),
            source: tr.source === 'built' ? 'built' : 'imported',
            params,
            alignmentHash: str(tr.alignmentHash, 40),
            nSites: num(tr.nSites),
            sitesUsed: num(tr.sitesUsed),
            bestModel: str(tr.bestModel),
            logLikelihood: num(tr.logLikelihood),
            engineVersion: str(tr.engineVersion, 40),
            durationMs: num(tr.durationMs),
            id: newId('t'),
            name: String(tr.name ?? '树').slice(0, 120),
            newick: toNewick(parsed),
            supports,
            nTaxa: leafNames(parsed).length,
            warnings: Array.isArray(tr.warnings) ? tr.warnings.filter((w: unknown) => typeof w === 'string') : [],
            ...importSupportSets(tr),
          });
        } catch {
          warnings.push('有一棵树的数据损坏，已跳过。');
        }
      }
      t.activeTreeId = t.trees.at(-1)?.id ?? null;
      t.style = sanitizeStyle(q.style);
      if (typeof q.rootChosen === 'boolean') t.rootChosen = q.rootChosen;
      const md = q.metadata;
      if (md && Array.isArray(md.columns) && Array.isArray(md.rows) && md.columns.every((c: unknown) => typeof c === 'string') && md.rows.every((r: unknown) => Array.isArray(r) && r.every((x) => typeof x === 'string'))) {
        t.metadata = {
          sourceName: String(md.sourceName ?? '注释表').slice(0, 200),
          keyColumn: String(md.keyColumn ?? '物种').slice(0, 200),
          columns: md.columns.slice(0, 60).map((c: string) => c.slice(0, 200)),
          rows: md.rows.slice(0, 100_000).map((r: string[]) => r.slice(0, 61).map((x) => x.slice(0, 1000))),
          importedAt: String(md.importedAt ?? new Date().toISOString()).slice(0, 40),
        };
      }
      log(t, source, `从项目文件导入${warnings.length ? `（${warnings.join('；')}）` : ''}`);
    }).project;
  }

  duplicateProject(id: string, source: Actor = 'user'): Project {
    const p = this.importProject(this.exportProject(id), source);
    const name = this.store.read(id).name;
    return this.renameProject(p.id, `${name}（副本）`.slice(0, 120), source);
  }

  /** 所有出现过的物种名（序列 + 各棵树） */
  private allTaxa(p: Project): string[] {
    const set = new Set<string>(p.dataset?.sequences.map((x) => x.name) ?? []);
    for (const t of p.trees) for (const n of leafNames(parseNewick(t.newick))) set.add(n);
    return [...set];
  }

  importMetadata(id: string, text: string, fileName: string, source: Actor = 'user') {
    if (typeof text !== 'string' || !text.trim()) throw new UserError('表格是空的。');
    if (text.length > 30_000_000) throw new UserError('表格太大了。');
    const meta = buildMetaTable(text, checkName(fileName || '注释表', '文件名'));
    let report = { matched: 0, total: 0, unmatchedTaxa: [] as string[], unusedRows: [] as string[] };
    const { project } = this.store.update(id, (p) => {
      const taxa = this.allTaxa(p);
      const m = matchMeta(meta, taxa, p.style.labels);
      report = { matched: m.values.size, total: taxa.length, unmatchedTaxa: m.unmatchedTaxa.slice(0, 50), unusedRows: m.unusedRows.slice(0, 50) };
      if (taxa.length && m.values.size === 0) {
        throw new UserError(`表格第一列的名字和项目里的物种名一个都对不上。表格中的例子：${meta.rows.slice(0, 3).map((r) => r[0]).join('、')}；项目中的例子：${taxa.slice(0, 3).map((t) => p.style.labels[t] ?? t).join('、')}。`);
      }
      p.metadata = meta;
      // 列已不存在的设置自动清除
      if (p.style.colorBy && !meta.columns.includes(p.style.colorBy.column)) p.style.colorBy = null;
      p.style.strips = p.style.strips.filter((c) => meta.columns.includes(c));
      p.style.columnTitles = Object.fromEntries(Object.entries(p.style.columnTitles ?? {}).filter(([c]) => meta.columns.includes(c)));
      log(p, source, `导入注释表“${meta.sourceName}”（${meta.columns.length} 列，匹配 ${report.matched}/${report.total} 个物种）`);
    });
    return { columns: meta.columns, rows: meta.rows.length, ...report, project };
  }

  /** 某一列的分类和当前颜色（用于界面上编辑颜色）；数值列返回空 */
  metadataCategories(id: string, column: string) {
    const p = this.store.read(id);
    if (!p.metadata || !p.metadata.columns.includes(column)) return [];
    const taxa = this.allTaxa(p);
    const m = matchMeta(p.metadata, taxa, p.style.labels);
    const sc = columnScale(column, taxa.map((t) => m.values.get(t)?.[column] ?? ''), p.style.valueColors[column] ?? {}, p.metadata.columns.indexOf(column), p.style.columnKinds?.[column] ?? 'auto');
    return sc.kind === 'numeric' ? [] : sc.categories.map((c) => ({ value: c.value, color: c.color }));
  }

  removeMetadata(id: string, source: Actor = 'user'): Project {
    return this.store.update(id, (p) => {
      if (!p.metadata) throw new UserError('没有注释表。');
      p.metadata = null;
      p.style.colorBy = null;
      p.style.strips = [];
      log(p, source, '移除注释表');
    }).project;
  }

  loadExample(id: string, source: Actor = 'user') {
    return this.importSequences(id, toFasta(exampleDataset()), '示例数据（模拟序列）', source);
  }

  removeSequences(id: string, names: string[], source: Actor = 'user'): Project {
    if (!Array.isArray(names) || names.length === 0) throw new UserError('请先选择要删除的序列。');
    if (this.jobs.running(id)) throw new UserError('有任务正在运行，请等它完成或取消后再修改数据。');
    return this.store.update(id, (p) => {
      if (!p.dataset) throw new UserError('还没有导入序列。');
      const drop = new Set(names);
      const keep = p.dataset.sequences.filter((s) => !drop.has(s.name));
      const removed = p.dataset.sequences.length - keep.length;
      if (removed === 0) throw new UserError('没有找到要删除的序列。');
      if (keep.length < 2) throw new UserError('删除后剩下的序列太少了，至少要保留 2 条。');
      p.dataset.sequences = keep;
      p.dataset.hash = hashString(keep.map((s) => s.name + '\n' + s.seq).join('\n'));
      if (p.alignment) {
        const rows = p.alignment.sequences.filter((s) => !drop.has(s.name));
        // 删除全是缺口的列
        const L = rows[0]?.seq.length ?? 0;
        const keepCol: boolean[] = [];
        for (let j = 0; j < L; j++) keepCol.push(rows.some((r) => r.seq[j] !== '-'));
        const trimmed = rows.map((r) => ({ name: r.name, seq: [...r.seq].filter((_, j) => keepCol[j]).join('') }));
        p.alignment = {
          ...p.alignment,
          sequences: trimmed,
          datasetHash: p.dataset.hash,
          hash: hashString(trimmed.map((s) => s.name + '\n' + s.seq).join('\n')),
        };
      }
      log(p, source, `删除了 ${removed} 条序列`);
    }).project;
  }

  importTree(id: string, text: string, fileName: string, source: Actor = 'user'): Project {
    return this.importTreeReport(id, text, fileName, source).project;
  }

  /**
   * 导入树并返回说明（物种名对应情况、支持度读取方式等）。
   * opts.support：有多组支持度时选择显示第几组（从 1 开始），默认显示标签的最后一个值。
   */
  importTreeReport(id: string, text: string, fileName: string, source: Actor = 'user', opts: { support?: number } = {}) {
    const parsed = parseTreeFile(String(text ?? ''));
    const t = parsed.tree;
    const name = checkName(fileName || '导入的树', '文件名');
    const warnings: string[] = [...parsed.notes];
    let rec!: TreeRecord;
    const { project } = this.store.update(id, (p) => {
      const seqNames = p.dataset?.sequences.map((x) => x.name) ?? [];
      const leaves = leafNames(t);
      let renamed = 0;
      if (seqNames.length) {
        const m = matchTaxa(leaves, seqNames);
        renamed = m.renames.size;
        if (renamed) renameLeaves(t, m.renames);
        warnings.push(...taxaMatchReport(m, leaves.length, seqNames.length));
      }
      const sup = extractSupports(t);
      stripNodeAnnotations(t);
      let choice = sup.defaultId;
      if (opts.support !== undefined) {
        const k = opts.support;
        if (!Number.isInteger(k) || k < 1 || k > sup.sets.length)
          throw new UserError(sup.sets.length > 1 ? `support 应为 1 到 ${sup.sets.length} 之间的整数（${sup.sets.map((x, j) => `${j + 1}=${x.name}`).join('，')}）。` : '这棵树只有一组支持度（或没有支持度），不需要选择 support。');
        choice = sup.sets[k - 1].id;
      }
      const chosen = sup.sets.find((x) => x.id === choice);
      const note = supportChoiceNote(sup.sets, choice);
      const treeWarnings = [...sup.notes.map((x) => SUPPORT_NOTE_PREFIX + x)];
      if (note) treeWarnings.push(note);
      if (renamed) treeWarnings.push(`导入时有 ${renamed} 个物种名按序列名做了对应（下划线/空格或大小写不同）。`);
      warnings.push(...treeWarnings.filter((x) => !x.startsWith('导入时')));
      rec = {
        id: newId('t'),
        name: `导入：${name}`,
        createdAt: new Date().toISOString(),
        source: 'imported',
        newick: toNewick(t),
        supports: chosen ? { ...chosen.values } : {},
        nTaxa: leaves.length,
        warnings: treeWarnings,
      };
      if (sup.sets.length > 1) {
        rec.supportSets = sup.sets;
        rec.supportChoice = choice;
      }
      addTree(p, rec);
      autoRoot(p);
      log(p, source, `导入树“${name}”（${rec.nTaxa} 个物种${renamed ? `，${renamed} 个物种名已按序列名对应` : ''}）`);
    });
    return { project, tree: rec, warnings, supportSets: (rec.supportSets ?? []).map((x) => ({ id: x.id, name: x.name })), supportChoice: rec.supportChoice ?? null };
  }

  /** 有多组支持度时选择显示哪一组 */
  setTreeSupport(id: string, treeId: string, setId: string, source: Actor = 'user'): Project {
    return this.store.update(id, (p) => {
      const t = p.trees.find((x) => x.id === treeId);
      if (!t) throw new UserError('找不到这棵树。');
      const set = t.supportSets?.find((x) => x.id === setId);
      if (!set) throw new UserError(t.supportSets?.length ? `没有这组支持度。可选：${t.supportSets.map((x) => x.name).join('、')}。` : '这棵树只有一组支持度，不需要选择。');
      if (t.supportChoice === set.id) return;
      t.supportChoice = set.id;
      t.supports = { ...set.values };
      const note = supportChoiceNote(t.supportSets!, set.id);
      const k = t.warnings.findIndex((w) => w.startsWith(SUPPORT_NOTE_PREFIX) && w.includes('当前显示'));
      if (note) {
        if (k >= 0) t.warnings[k] = note;
        else t.warnings.push(note);
      }
      log(p, source, `“${t.name}”的支持度改为显示${set.name}`);
    }).project;
  }

  // ---------- 比对 ----------

  startAlign(id: string, method: 'mafft' | 'builtin', source: Actor = 'user', strategy: 'auto' | 'linsi' | 'fftns2' = 'auto'): JobInfo {
    if (method !== 'mafft' && method !== 'builtin') throw new UserError('比对方法只能是 mafft 或 builtin。');
    if (!['auto', 'linsi', 'fftns2'].includes(strategy)) throw new UserError('不认识的比对策略。');
    const p = this.store.read(id);
    if (!p.dataset) throw new UserError('还没有导入序列。');
    const ds = p.dataset;
    if (ds.sequences.length < 2) throw new UserError('至少需要 2 条序列才能比对。');
    const title = method === 'mafft' ? `MAFFT 比对${strategy === 'linsi' ? '（L-INS-i）' : strategy === 'fftns2' ? '（FFT-NS-2）' : ''}` : '内置比对';
    return this.jobs.start<{ seqs: Seq[]; version: string | null }>(
      id,
      'align',
      title,
      (progress) => {
        if (method === 'mafft') {
          const r = runMafft(ds.sequences, ds.type, progress, strategy);
          return { promise: r.promise.then((x) => ({ seqs: x.sequences, version: x.version })), cancel: r.handle.cancel };
        }
        const r = workerRunner<Seq[]>('align', { seqs: ds.sequences, type: ds.type }, progress);
        return { promise: r.promise.then((seqs) => ({ seqs, version: null })), cancel: r.cancel };
      },
      (res) => {
        this.store.update(id, (q) => {
          if (!q.dataset || q.dataset.hash !== ds.hash) {
            throw new UserError('比对期间数据被修改了，结果已丢弃。请重新比对。');
          }
          const aln: Alignment = {
            method,
            strategy: method === 'mafft' ? strategy : undefined,
            engineVersion: res.version ?? undefined,
            createdAt: new Date().toISOString(),
            sequences: res.seqs,
            datasetHash: ds.hash,
            hash: hashString(res.seqs.map((s) => s.name + '\n' + s.seq).join('\n')),
          };
          q.alignment = aln;
          log(q, source, `完成${title}，比对长度 ${res.seqs[0]?.seq.length ?? 0}`);
        });
      },
    );
  }

  // ---------- 建树 ----------

  startBuild(id: string, params: BuildParams, source: Actor = 'user'): JobInfo {
    const p = this.store.read(id);
    if (!p.dataset) throw new UserError('还没有导入序列。');
    if (!p.alignment) throw new UserError('序列还没有比对，请先完成“比对”这一步。');
    const aln = p.alignment;
    const type = p.dataset.type;
    if (aln.sequences.length < 3) throw new UserError('建树至少需要 3 条序列。');
    const names = aln.sequences.map((s) => s.name);
    const rows = aln.sequences.map((s) => s.seq);
    const nSites = rows[0].length;
    const started = Date.now();
    if (!params || (params.method !== 'iqtree' && params.method !== 'nj')) throw new UserError('建树方法只能是 iqtree 或 nj。');
    const seed = Number.isInteger(params.seed) ? params.seed : Math.floor(Math.random() * 1e6);
    const P = { ...params, seed } as BuildParams;

    const save = (r: { newick: string; supports: Record<string, number>; warnings: string[]; sitesUsed?: number; bestModel?: string; logLikelihood?: number; engineVersion?: string | null }) => {
      this.store.update(id, (q) => {
        // 在结果写回时按现有的同类树编号（取消或失败的任务不占编号；NJ 和 ML 各自编号）
        const prefix = P.method === 'iqtree' ? '最大似然树' : 'NJ 树';
        const label = `${prefix} #${nextTreeNumber(q.trees, prefix)}`;
        const rec: TreeRecord = {
          id: newId('t'),
          name: label,
          createdAt: new Date().toISOString(),
          source: 'built',
          params: P,
          newick: r.newick,
          supports: r.supports,
          alignmentHash: aln.hash,
          nTaxa: names.length,
          nSites,
          sitesUsed: r.sitesUsed,
          bestModel: r.bestModel,
          logLikelihood: r.logLikelihood,
          engineVersion: r.engineVersion ?? undefined,
          durationMs: Date.now() - started,
          warnings: r.warnings,
        };
        addTree(q, rec);
        autoRoot(q);
        log(q, source, `完成建树：${label}${r.bestModel ? `（模型 ${r.bestModel}）` : ''}`);
      });
    };

    if (P.method === 'iqtree') {
      validateIqtreeParams(P, names.length);
      const title = 'IQ-TREE 最大似然建树';
      return this.jobs.start(
        id,
        'build',
        title,
        (progress) => {
          const r = runIqtree(aln.sequences, type, P, progress);
          return { promise: r.promise, cancel: r.handle.cancel };
        },
        (r) => save({ ...r, engineVersion: r.version }),
      );
    }
    const inp = { names, rows, type, model: P.model, gaps: P.gaps, bootstrap: P.replicates, seed };
    validateNjInput(inp);
    return this.jobs.start<NjOutput>(
      id,
      'build',
      '邻接法（NJ）建树',
      (progress) => workerRunner<NjOutput>('nj', inp, progress),
      (r) => save(r),
    );
  }

  setActiveTree(id: string, treeId: string): Project {
    return this.store.update(id, (p) => {
      if (!p.trees.some((t) => t.id === treeId)) throw new UserError('找不到这棵树。');
      p.activeTreeId = treeId;
      autoRoot(p);
    }).project;
  }

  renameTree(id: string, treeId: string, name: string, source: Actor = 'user'): Project {
    const n = checkName(name, '树的名称');
    return this.store.update(id, (p) => {
      const t = p.trees.find((x) => x.id === treeId);
      if (!t) throw new UserError('找不到这棵树。');
      t.name = n;
      log(p, source, `树改名为“${n}”`);
    }).project;
  }

  deleteTree(id: string, treeId: string, source: Actor = 'user'): Project {
    return this.store.update(id, (p) => {
      const t = p.trees.find((x) => x.id === treeId);
      if (!t) throw new UserError('找不到这棵树。');
      p.trees = p.trees.filter((x) => x.id !== treeId);
      if (p.activeTreeId === treeId) p.activeTreeId = p.trees.at(-1)?.id ?? null;
      autoRoot(p);
      log(p, source, `删除了“${t.name}”`);
    }).project;
  }

  // ---------- 树图样式 ----------

  style(id: string, cmds: StyleCommand[], source: Actor = 'user', description?: string): Project {
    if (!Array.isArray(cmds) || cmds.length === 0) throw new UserError('没有要执行的操作。');
    if (cmds.length > 500) throw new UserError('一次的操作太多了。');
    return this.store.update(id, (p) => {
      let s = p.style;
      for (const c of cmds) s = applyStyleCommand(s, c);
      const chosenBefore = rootIsExplicit(p);
      if (cmds.some((c) => c.op === 'setRoot')) p.rootChosen = true;
      if (JSON.stringify(s) === JSON.stringify(p.style)) return;
      p.undoRoot = [...rootFlags(p.undoRoot, p.undo.length), chosenBefore];
      p.undo.push(p.style);
      if (p.undo.length > MAX_UNDO) {
        p.undo.shift();
        p.undoRoot.shift();
      }
      p.redo = [];
      p.redoRoot = [];
      p.style = s;
      if (!cmds.some((c) => c.op === 'setRoot') && cmds.some((c) => c.op === 'reset')) {
        p.rootChosen = false;
        autoRoot(p);
      }
      log(p, source, description ?? describe(cmds));
    }).project;
  }

  undo(id: string, source: Actor = 'user'): Project {
    return this.store.update(id, (p) => {
      const flags = rootFlags(p.undoRoot, p.undo.length);
      const prev = p.undo.pop();
      if (!prev) throw new UserError('没有可以撤销的操作。');
      const flag = flags.pop();
      p.undoRoot = flags;
      p.redoRoot = [...rootFlags(p.redoRoot, p.redo.length), rootIsExplicit(p)];
      p.redo.push(p.style);
      p.style = prev;
      // 定根方式是否“明确选择过”随样式一起恢复（否则撤销“恢复默认样式”时，自动定根会覆盖原来选的根）
      if (typeof flag === 'boolean') p.rootChosen = flag;
      autoRoot(p);
      log(p, source, '撤销');
    }).project;
  }

  redo(id: string, source: Actor = 'user'): Project {
    return this.store.update(id, (p) => {
      const flags = rootFlags(p.redoRoot, p.redo.length);
      const next = p.redo.pop();
      if (!next) throw new UserError('没有可以重做的操作。');
      const flag = flags.pop();
      p.redoRoot = flags;
      p.undoRoot = [...rootFlags(p.undoRoot, p.undo.length), rootIsExplicit(p)];
      p.undo.push(p.style);
      p.style = next;
      if (typeof flag === 'boolean') p.rootChosen = flag;
      autoRoot(p);
      log(p, source, '重做');
    }).project;
  }

  // ---------- 输出 ----------

  activeTree(p: Project, treeId?: string): TreeRecord {
    const t = treeId ? p.trees.find((x) => x.id === treeId) : p.trees.find((x) => x.id === p.activeTreeId);
    if (!t) throw new UserError(p.trees.length ? `找不到这棵树（${treeId}）。现有的树：${p.trees.map((x) => `${x.id}（${x.name}）`).join('、')}` : '还没有树。请先建树或导入一棵树。');
    return t;
  }

  /** 树与当前数据是否一致、是否有任务会替换它（给 AI 的提示） */
  treeNotes(p: Project, tree: TreeRecord): string[] {
    const notes: string[] = [];
    if (tree.alignmentHash && (!p.alignment || p.alignment.hash !== tree.alignmentHash))
      notes.push('这棵树建好之后序列或比对又被修改过（追加、重新比对或修剪），树不是用当前数据建的。如需一致，请重新建树。');
    const job = this.jobs.running(p.id);
    if (job) notes.push(`有任务正在运行（${job.title ?? job.kind}），完成后可能会改变数据或替换当前的树。`);
    return notes;
  }

  render(id: string, opts: RenderOptions & { treeId?: string } = {}): { result: RenderResult; tree: TreeRecord; project: Project } {
    const p = this.store.read(id);
    const tree = this.activeTree(p, opts.treeId);
    const result = renderTree(tree.newick, tree.supports, p.style, { ...opts, title: tree.name, meta: p.metadata ?? null });
    return { result, tree, project: p };
  }

  exportNewick(id: string, opts: { treeId?: string; displayNames?: boolean; supports?: boolean } = {}): string {
    const p = this.store.read(id);
    const tree = this.activeTree(p, opts.treeId);
    // 与树图一致：按当前定根方式和排序输出
    const t = applyRootStyle(parseNewick(tree.newick), p.style).tree;
    const all = leafNames(t).sort();
    if (opts.supports !== false && Object.keys(tree.supports).length) {
      // 把支持度写回内部节点
      const rec = (n: typeof t): Set<string> => {
        if (!n.children.length) return new Set([n.name!]);
        const s = new Set<string>();
        for (const c of n.children) for (const x of rec(c)) s.add(x);
        if (s.size > 1 && s.size < all.length - 1) {
          const ref = all[0];
          const key = s.has(ref) ? all.filter((x) => !s.has(x)).join('\n') : [...s].sort().join('\n');
          const v = tree.supports[key];
          n.label = v !== undefined ? String(v) : undefined;
        } else if (n !== t) n.label = undefined;
        return s;
      };
      rec(t);
    }
    if (opts.displayNames) {
      const st = [t];
      while (st.length) {
        const n = st.pop()!;
        if (!n.children.length && n.name && p.style.labels[n.name]) n.name = p.style.labels[n.name];
        st.push(...n.children);
      }
    }
    return toNewick(t) + '\n';
  }

  exportAlignment(id: string): string {
    const p = this.store.read(id);
    if (!p.alignment) throw new UserError('还没有比对结果。');
    return toFasta(p.alignment.sequences);
  }

  methods(id: string, lang: 'zh' | 'en', treeId?: string) {
    const p = this.store.read(id);
    const tree = this.activeTree(p, treeId);
    return methodsText(p, tree, lang === 'en' ? 'en' : 'zh');
  }

  /** 给界面和 AI 用的项目概览（不含大块序列数据） */
  summary(id: string) {
    const p = this.store.read(id);
    const aln = p.alignment;
    const stats = aln && p.dataset ? alignmentStats(aln.sequences, p.dataset.type) : null;
    const job = this.jobs.running(id);
    return {
      id: p.id,
      name: p.name,
      rev: p.rev,
      updatedAt: p.updatedAt,
      dataset: p.dataset
        ? {
            sourceName: p.dataset.sourceName,
            format: p.dataset.format,
            type: p.dataset.type,
            count: p.dataset.sequences.length,
            minLength: Math.min(...p.dataset.sequences.map((s) => s.seq.replace(/-/g, '').length)),
            maxLength: Math.max(...p.dataset.sequences.map((s) => s.seq.replace(/-/g, '').length)),
            names: p.dataset.sequences.map((s) => s.name),
          }
        : null,
      alignment: aln
        ? {
            method: aln.method,
            strategy: aln.strategy,
            engineVersion: aln.engineVersion,
            stale: !!p.dataset && aln.datasetHash !== p.dataset.hash,
            trim: aln.trim ?? null,
            ...stats,
          }
        : null,
      trees: p.trees.map((t) => ({
        id: t.id,
        name: t.name,
        createdAt: t.createdAt,
        source: t.source,
        params: t.params,
        nTaxa: t.nTaxa,
        nSites: t.nSites,
        bestModel: t.bestModel,
        logLikelihood: t.logLikelihood,
        engineVersion: t.engineVersion,
        durationMs: t.durationMs,
        warnings: t.warnings,
        stale: !!t.alignmentHash && (!aln || t.alignmentHash !== aln.hash),
        hasSupport: Object.keys(t.supports).length > 0,
        supportSets: t.supportSets?.map((x) => ({ id: x.id, name: x.name })) ?? [],
        supportChoice: t.supportChoice ?? null,
      })),
      activeTreeId: p.activeTreeId,
      metadata: p.metadata
        ? (() => {
            const t = p.trees.find((x) => x.id === p.activeTreeId);
            const taxa = t ? leafNames(parseNewick(t.newick)) : (p.dataset?.sequences.map((x) => x.name) ?? []);
            const m = matchMeta(p.metadata!, taxa, p.style.labels);
            return { sourceName: p.metadata!.sourceName, columns: p.metadata!.columns, rows: p.metadata!.rows.length, matched: m.values.size, total: taxa.length, unmatchedTaxa: m.unmatchedTaxa.slice(0, 30) };
          })()
        : null,
      style: p.style,
      canUndo: p.undo.length > 0,
      canRedo: p.redo.length > 0,
      history: p.history.slice(-100).reverse(),
      runningJob: job ?? null,
    };
  }

  async engines() {
    return detectEngines();
  }
}

function checkSeqType(type: unknown): asserts type is SeqType {
  if (type !== 'dna' && type !== 'protein') throw new UserError('数据类型只能是 dna（DNA）或 protein（蛋白质）。');
}

/** 同类树的下一个编号：现有“前缀 #n”中最大的 n 加 1 */
export function nextTreeNumber(trees: { name: string }[], prefix: string): number {
  let max = 0;
  for (const t of trees) {
    if (!t.name.startsWith(prefix + ' #')) continue;
    const n = Number(t.name.slice(prefix.length + 2));
    if (Number.isInteger(n) && n > max) max = n;
  }
  return max + 1;
}

function addTree(p: Project, rec: TreeRecord) {
  p.trees.push(rec);
  if (p.trees.length > MAX_TREES) {
    const removable = p.trees.findIndex((t) => t.id !== p.activeTreeId);
    if (removable >= 0) p.trees.splice(removable, 1);
  }
  p.activeTreeId = rec.id;
}

/** 撤销 / 重做栈对应的 rootChosen 记录，按栈长度对齐（缺失的补 null） */
function rootFlags(arr: unknown, len: number): (boolean | null)[] {
  const a = Array.isArray(arr) && len > 0 ? arr.slice(-len).map((x) => (typeof x === 'boolean' ? x : null)) : [];
  while (a.length < len) a.unshift(null);
  return a;
}

/** 用户是否明确选择过定根方式（旧项目：外类群定根，或历史记录里有定根操作，也算） */
function rootIsExplicit(p: Project): boolean {
  if (p.style.root.mode === 'outgroup') return true;
  if (p.rootChosen !== undefined) return p.rootChosen;
  return p.history.some((h) => /定根$|^按原样显示根$/.test(h.text));
}

/**
 * 用户没有明确选择定根方式时，根随当前树而定：导入的树保留文件中的根（原样），
 * 建出的树（IQ-TREE / NJ 输出是无根树）用中点定根。
 */
function autoRoot(p: Project) {
  if (rootIsExplicit(p)) return;
  const t = p.trees.find((x) => x.id === p.activeTreeId);
  if (!t) return;
  const mode = t.source === 'imported' ? 'asis' : 'midpoint';
  if (p.style.root.mode !== mode) p.style = { ...p.style, root: { mode } };
}

/** 从项目文件中读取多组支持度（校验后） */
function importSupportSets(tr: any): Pick<TreeRecord, 'supportSets' | 'supportChoice'> {
  if (!Array.isArray(tr?.supportSets)) return {};
  const sets: NonNullable<TreeRecord['supportSets']> = [];
  for (const x of tr.supportSets.slice(0, 10)) {
    if (!x || typeof x.id !== 'string' || typeof x.name !== 'string' || !x.values || typeof x.values !== 'object') continue;
    const values: Record<string, number> = {};
    for (const [k, v] of Object.entries(x.values)) if (typeof v === 'number' && v >= 0 && v <= 100) values[k] = v;
    sets.push({ id: x.id.slice(0, 40), name: x.name.slice(0, 80), values });
  }
  if (sets.length < 2) return {};
  const choice = sets.some((x) => x.id === tr.supportChoice) ? tr.supportChoice : sets.at(-1)!.id;
  return { supportSets: sets, supportChoice: choice };
}

function short(key: string): string {
  const names = key.split('\n');
  return names.length === 1 ? `“${names[0]}”` : `${names.length} 个物种的分支`;
}

function describe(cmds: StyleCommand[]): string {
  if (cmds.length > 1 && cmds.every((c) => c.op === 'setLabel')) return `批量改名（${cmds.length} 个）`;
  if (cmds.length > 1) return `修改树图（${cmds.length} 项）`;
  const c = cmds[0];
  switch (c.op) {
    case 'setColor':
      return c.color ? `给${short(c.key)}上色` : `清除${short(c.key)}的颜色`;
    case 'setLabel':
      return c.label ? `把“${c.name}”显示为“${c.label}”` : `恢复“${c.name}”的原名`;
    case 'setCladeLabel':
      return c.text ? `给${short(c.key)}加标签“${c.text}”` : `去掉${short(c.key)}的标签`;
    case 'setCollapsed':
      return `${c.value ? '折叠' : '展开'}${short(c.key)}`;
    case 'flip':
      return `翻转${short(c.key)}`;
    case 'setRoot':
      return c.root.mode === 'outgroup' ? `以 ${c.root.taxa.length === 1 ? '“' + c.root.taxa[0] + '”' : c.root.taxa.length + ' 个物种'} 为外类群定根` : c.root.mode === 'midpoint' ? '改为中点定根' : '按原样显示根';
    case 'setOption':
      return `修改显示设置（${c.key}）`;
    case 'clearColors':
      return '清除所有颜色';
    case 'setColorBy':
      return c.column ? `按“${c.column}”上色` : '取消按表格上色';
    case 'setStrips':
      return c.columns.length ? `显示色带：${c.columns.join('、')}` : '隐藏色带';
    case 'setValueColor':
      return `修改“${c.column}=${c.value}”的颜色`;
    case 'setColumnKind':
      return `“${c.column}”改为${c.kind === 'numeric' ? '渐变色' : c.kind === 'categorical' ? '分类配色' : '自动配色'}`;
    case 'setColumnTitle':
      return c.title ? `“${c.column}”的显示标题改为“${c.title}”` : `恢复“${c.column}”的原列名`;
    case 'reset':
      return '恢复默认样式';
  }
}
