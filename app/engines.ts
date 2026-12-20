import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, accessSync, constants } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UserError } from '../core/util.ts';
import type { Seq, SeqType } from '../core/seqio.ts';
import { parseSequenceFile, toFasta } from '../core/seqio.ts';
import { parseNewick, toNewick, collectSplits, leafNames, type TNode } from '../core/tree.ts';

const APP_ROOT = process.env.PHYLO_APP_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');

export interface EngineInfo {
  name: 'mafft' | 'iqtree' | 'trimal';
  path: string | null;
  version: string | null;
}

function isExec(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const IS_WIN = process.platform === 'win32';

function findOnPath(names: string[]): string | null {
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      for (const e of exts) {
        const p = join(dir, n + e);
        if (existsSync(p) && (IS_WIN || isExec(p))) return p;
      }
    }
  }
  return null;
}

function enginesDir(): string {
  return process.env.PHYLO_ENGINES_DIR || join(APP_ROOT, 'engines');
}

/** 一个可执行的外部工具：程序路径 + 固定前置参数 + 额外环境变量 */
export interface Tool {
  bin: string;
  pre: string[];
  env: Record<string, string>;
}

/** 合并环境变量（Windows 上 PATH 不区分大小写，要避免出现两个 PATH） */
function mergeEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(extra)) {
    if (IS_WIN) for (const key of Object.keys(env)) if (key.toLowerCase() === k.toLowerCase()) delete env[key];
    env[k] = v;
  }
  return env;
}

export function locateMafft(): Tool | null {
  const dir = enginesDir();
  if (IS_WIN) {
    // 官方 Windows 整合包（mafft-win）：用自带的 bash 运行 mafft 脚本
    const bash = join(dir, 'mafft-win', 'usr', 'bin', 'bash.exe');
    if (existsSync(bash)) {
      return { bin: bash, pre: ['/usr/bin/mafft'], env: { PATH: `/usr/bin/:${process.env.PATH ?? process.env.Path ?? ''}`, MAFFT_BINARIES: '/usr/lib/mafft' } };
    }
    const p = findOnPath(['mafft']);
    return p ? { bin: p, pre: [], env: {} } : null;
  }
  const bundled = join(dir, 'mafft', 'bin', 'mafft');
  if (existsSync(bundled) && isExec(bundled)) return { bin: bundled, pre: [], env: { MAFFT_BINARIES: join(dir, 'mafft', 'libexec', 'mafft') } };
  const p = findOnPath(['mafft']);
  return p ? { bin: p, pre: [], env: {} } : null;
}

export function locateTrimal(): string | null {
  const p = join(enginesDir(), IS_WIN ? 'trimal.exe' : 'trimal');
  if (existsSync(p) && (IS_WIN || isExec(p))) return p;
  return findOnPath(['trimal']);
}

export function locateIqtree(): string | null {
  const dir = enginesDir();
  for (const n of ['iqtree3', 'iqtree2', 'iqtree']) {
    const p = join(dir, IS_WIN ? n + '.exe' : n);
    if (existsSync(p) && (IS_WIN || isExec(p))) return p;
  }
  return findOnPath(['iqtree3', 'iqtree2', 'iqtree']);
}

function runCapture(bin: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs = 15000): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const child = spawn(bin, args, { env: mergeEnv((env ?? {}) as Record<string, string>), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const t = setTimeout(() => {
      if (!done) child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', () => {
      done = true;
      clearTimeout(t);
      resolve('');
    });
    child.on('close', () => {
      done = true;
      clearTimeout(t);
      resolve(out);
    });
  });
}

let cache: { at: number; info: EngineInfo[] } | null = null;

export async function detectEngines(force = false): Promise<EngineInfo[]> {
  if (cache && !force && Date.now() - cache.at < 60_000) return cache.info;
  const m = locateMafft();
  const iq = locateIqtree();
  let mv: string | null = null;
  let iv: string | null = null;
  if (m) {
    const o = await runCapture(m.bin, [...m.pre, '--version'], m.env);
    mv = /v?(\d+\.\d+)/.exec(o)?.[0] ?? null;
    if (mv && !mv.startsWith('v')) mv = 'v' + mv;
  }
  if (iq) {
    const o = await runCapture(iq, ['--version']);
    const mm = /version\s+(\d+\.\d+(\.\d+)?)/i.exec(o);
    iv = mm ? 'v' + mm[1] : null;
  }
  const tr = locateTrimal();
  let tv: string | null = null;
  if (tr) {
    const o = await runCapture(tr, ['--version']);
    const mm = /v(\d+\.\d+)/.exec(o);
    tv = mm ? 'v' + mm[1] : null;
  }
  const info: EngineInfo[] = [
    { name: 'mafft', path: m?.bin ?? null, version: mv },
    { name: 'iqtree', path: iq, version: iv },
    { name: 'trimal', path: tr, version: tv },
  ];
  cache = { at: Date.now(), info };
  return info;
}

export interface RunHandle {
  cancel: () => void;
}

export type Progress = (fraction: number, message: string) => void;

const safeId = (i: number) => 'S' + String(i + 1).padStart(5, '0');

function threads(): number {
  return Math.max(1, Math.min(8, (cpus()?.length ?? 2) - 1));
}

interface Proc {
  promise: Promise<{ code: number | null; stdout: string; stderr: string }>;
  child: ChildProcess;
}

function runProc(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, onLine?: (l: string) => void): Proc {
  const child = spawn(bin, args, { cwd, env: mergeEnv(env as Record<string, string>), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '';
  let stderr = '';
  let buf = '';
  const MAX = 64 * 1024 * 1024;
  const promise = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.stdout!.on('data', (d: Buffer) => {
      const s = d.toString();
      if (stdout.length < MAX) stdout += s;
      if (onLine) {
        buf += s;
        let k: number;
        while ((k = buf.indexOf('\n')) >= 0) {
          onLine(buf.slice(0, k));
          buf = buf.slice(k + 1);
        }
      }
    });
    child.stderr!.on('data', (d: Buffer) => {
      if (stderr.length < 1024 * 1024) stderr += d.toString();
    });
    child.on('error', (e) => reject(new UserError(`无法启动分析程序：${e.message}`)));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { promise, child };
}

// ---------------- MAFFT ----------------

export type MafftStrategy = 'auto' | 'linsi' | 'fftns2';
export const MAFFT_STRATEGY_ARGS: Record<MafftStrategy, string[]> = { auto: ['--auto'], linsi: ['--localpair', '--maxiterate', '1000'], fftns2: ['--retree', '2'] };

export function runMafft(seqs: Seq[], type: SeqType, onProgress: Progress, strategy: MafftStrategy = 'auto'): { promise: Promise<{ sequences: Seq[]; version: string | null }>; handle: RunHandle } {
  const m = locateMafft();
  if (!m) throw new UserError('没有找到 MAFFT。请改用“内置比对”，或安装 MAFFT 后重试。');
  const dir = mkdtempSync(join(tmpdir(), 'phylo-mafft-'));
  let cancelled = false;
  let proc: Proc | null = null;
  const promise = (async () => {
    try {
      const raw = seqs.map((s) => s.seq.replace(/[-?]/g, ''));
      writeFileSync(join(dir, 'in.fa'), toFasta(raw.map((seq, i) => ({ name: safeId(i), seq }))));
      onProgress(0.05, '正在用 MAFFT 比对');
      if (!MAFFT_STRATEGY_ARGS[strategy]) throw new UserError('不认识的比对策略。');
      const args = [...MAFFT_STRATEGY_ARGS[strategy], '--anysymbol', type === 'dna' ? '--nuc' : '--amino', '--thread', String(threads()), '--quiet', 'in.fa'];
      proc = runProc(m.bin, [...m.pre, ...args], dir, { ...m.env, TMPDIR: dir, MAFFT_TMPDIR: dir });
      const { code, stdout, stderr } = await proc.promise;
      if (cancelled) throw new UserError('已取消。');
      if (code !== 0 || !stdout.trim()) {
        throw new UserError(`MAFFT 运行失败。${stderr.split('\n').filter(Boolean).slice(-3).join(' ')}`.trim());
      }
      const parsed = parseSequenceFile(stdout).sequences;
      const byId = new Map(parsed.map((s) => [s.name, s.seq]));
      const out: Seq[] = seqs.map((s, i) => {
        const gapped = byId.get(safeId(i));
        if (!gapped) throw new UserError('MAFFT 的输出缺少序列，比对结果无法使用。');
        // 用 MAFFT 的缺口位置 + 原始字符重建，保证序列内容一个字符都不会变
        let k = 0;
        let res = '';
        for (const c of gapped) {
          if (c === '-') res += '-';
          else res += raw[i][k++] ?? '';
        }
        if (k !== raw[i].length) throw new UserError(`比对结果校验失败：序列“${s.name}”的长度在比对前后不一致。`);
        return { name: s.name, seq: res };
      });
      const L = out[0].seq.length;
      if (!out.every((s) => s.seq.length === L)) throw new UserError('比对结果校验失败：序列长度不一致。');
      const info = await detectEngines();
      onProgress(1, '比对完成');
      return { sequences: out, version: info.find((e) => e.name === 'mafft')?.version ?? null };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  return {
    promise,
    handle: {
      cancel: () => {
        cancelled = true;
        (proc as Proc | null)?.child.kill('SIGTERM');
      },
    },
  };
}

// ---------------- IQ-TREE ----------------

export interface IqtreeParams {
  model: string;
  bootstrap: 'ufboot' | 'standard' | 'none';
  replicates: number;
  seed: number;
}

export interface IqtreeResult {
  newick: string;
  supports: Record<string, number>;
  bestModel?: string;
  logLikelihood?: number;
  version: string | null;
  warnings: string[];
}

const MODEL_RE = /^[A-Za-z0-9+_.{}\-,\/]{1,80}$/;

export function validateIqtreeParams(p: IqtreeParams, nTaxa: number): string[] {
  const warnings: string[] = [];
  if (!MODEL_RE.test(p.model)) throw new UserError('模型名称不合法。请使用“自动选择”或类似 GTR+G 的模型名。');
  if (!Number.isInteger(p.seed) || p.seed < 0 || p.seed > 2_147_483_647) throw new UserError('随机数种子应为 0 到 2147483647 之间的整数。');
  if (nTaxa < 3) throw new UserError('最大似然建树至少需要 3 条序列。');
  if (p.bootstrap === 'ufboot' && (p.replicates < 1000 || p.replicates > 100000)) {
    throw new UserError('超快自展（UFBoot）的次数需要在 1000 到 100000 之间。');
  }
  if (p.bootstrap === 'standard' && (p.replicates < 10 || p.replicates > 10000)) {
    throw new UserError('标准自展的次数需要在 10 到 10000 之间。');
  }
  if (p.bootstrap !== 'none' && nTaxa < 4) warnings.push('序列少于 4 条，无法计算自展支持度，已跳过。');
  return warnings;
}

export function runIqtree(
  seqs: Seq[],
  type: SeqType,
  params: IqtreeParams,
  onProgress: Progress,
): { promise: Promise<IqtreeResult>; handle: RunHandle } {
  const bin = locateIqtree();
  if (!bin) throw new UserError('没有找到 IQ-TREE。请改用“邻接法（NJ）”，或安装 IQ-TREE 后重试。');
  const warnings = validateIqtreeParams(params, seqs.length);
  const dir = mkdtempSync(join(tmpdir(), 'phylo-iqtree-'));
  let cancelled = false;
  let proc: Proc | null = null;
  const promise = (async () => {
    try {
      writeFileSync(join(dir, 'aln.fa'), toFasta(seqs.map((s, i) => ({ name: safeId(i), seq: s.seq }))));
      const args = ['-s', 'aln.fa', '-st', type === 'dna' ? 'DNA' : 'AA', '-m', params.model, '--prefix', 'run', '-T', String(threads()), '--seed', String(params.seed), '-redo'];
      const doBoot = params.bootstrap !== 'none' && seqs.length >= 4;
      if (doBoot && params.bootstrap === 'ufboot') args.push('-B', String(params.replicates));
      if (doBoot && params.bootstrap === 'standard') args.push('-b', String(params.replicates));
      let phase = 0.02;
      onProgress(phase, '准备数据');
      proc = runProc(bin, args, dir, {}, (line) => {
        const l = line.trim();
        if (!l) return;
        if (/ModelFinder/i.test(l) || /^\s*\d+\s+\S+\s+[-\d.]+\s+\d+/.test(l)) {
          phase = Math.max(phase, 0.1);
          onProgress(phase, '正在选择最佳模型（ModelFinder）');
        } else if (/Best-fit model/i.test(l)) {
          phase = Math.max(phase, 0.3);
          onProgress(phase, '模型已选好：' + (l.split(':').pop()?.trim() ?? ''));
        } else if (/INITIALIZING CANDIDATE TREE SET|Generating \d+ parsimony trees/i.test(l)) {
          phase = Math.max(phase, 0.35);
          onProgress(phase, '生成初始树');
        } else {
          const it = /^Iteration (\d+)/i.exec(l);
          if (it) {
            const n = parseInt(it[1], 10);
            phase = Math.max(phase, Math.min(0.9, 0.4 + n / 250));
            onProgress(phase, `搜索最优树（第 ${n} 轮）`);
          } else if (/Bootstrap|UFBoot/i.test(l) && /tree/i.test(l)) {
            onProgress(Math.max(phase, 0.4), l.length < 80 ? l : '自展检验中');
          } else if (/^Analysis results written/i.test(l)) {
            onProgress(0.98, '整理结果');
          }
        }
      });
      const { code, stdout, stderr } = await proc.promise;
      if (cancelled) throw new UserError('已取消。');
      const treeFile = join(dir, 'run.treefile');
      if (code !== 0 || !existsSync(treeFile)) {
        const errLine = (stdout + '\n' + stderr)
          .split('\n')
          .filter((l) => /ERROR/i.test(l))
          .slice(-2)
          .join(' ');
        throw new UserError(`IQ-TREE 运行失败。${errLine || '请查看数据是否正确。'}`);
      }
      const t: TNode = parseNewick(readFileSync(treeFile, 'utf8'));
      // 名字映射回来
      const names = new Map(seqs.map((s, i) => [safeId(i), s.name]));
      const stack = [t];
      while (stack.length) {
        const n = stack.pop()!;
        if (!n.children.length) {
          const real = names.get(n.name ?? '');
          if (real === undefined) throw new UserError('IQ-TREE 结果中出现了未知的序列名。');
          n.name = real;
        } else stack.push(...n.children);
      }
      if (leafNames(t).length !== seqs.length) throw new UserError('IQ-TREE 结果中的序列数量和输入不一致。');
      const supports: Record<string, number> = {};
      if (doBoot) {
        for (const [k, v] of collectSplits(t)) if (v !== undefined) supports[k] = Math.round(v);
      }
      // 去掉内部标签，支持度单独存
      const strip = [t];
      while (strip.length) {
        const n = strip.pop()!;
        delete n.label;
        strip.push(...n.children);
      }
      let bestModel: string | undefined;
      let logLikelihood: number | undefined;
      const reportPath = join(dir, 'run.iqtree');
      if (existsSync(reportPath)) {
        const rep = readFileSync(reportPath, 'utf8');
        bestModel = /Best-fit model according to \w+:\s*(\S+)/.exec(rep)?.[1] ?? /Model of substitution:\s*(\S+)/.exec(rep)?.[1];
        const ll = /Log-likelihood of the tree:\s*(-?[\d.]+)/.exec(rep)?.[1];
        if (ll) logLikelihood = parseFloat(ll);
      }
      const info = await detectEngines();
      onProgress(1, '建树完成');
      return {
        newick: toNewick(t),
        supports,
        bestModel,
        logLikelihood,
        version: info.find((e) => e.name === 'iqtree')?.version ?? null,
        warnings,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  return {
    promise,
    handle: {
      cancel: () => {
        cancelled = true;
        (proc as Proc | null)?.child.kill('SIGTERM');
      },
    },
  };
}

// ---------------- trimAl ----------------

export type TrimalMode = 'automated1' | 'gappyout' | 'strict';

/** 运行 trimAl，只读取它保留的列号，再从原始比对中取出这些列（保证序列内容和名字不变） */
export function runTrimal(seqs: Seq[], mode: TrimalMode): { promise: Promise<{ keep: number[]; version: string | null }>; handle: RunHandle } {
  const bin = locateTrimal();
  if (!bin) throw new UserError('没有找到 trimAl。请改用“按缺口比例”修剪，或安装 trimAl 后重试。');
  if (!['automated1', 'gappyout', 'strict'].includes(mode)) throw new UserError('不认识的 trimAl 模式。');
  const dir = mkdtempSync(join(tmpdir(), 'phylo-trimal-'));
  let cancelled = false;
  let proc: Proc | null = null;
  const promise = (async () => {
    try {
      writeFileSync(join(dir, 'in.fa'), toFasta(seqs.map((s, i) => ({ name: safeId(i), seq: s.seq }))));
      proc = runProc(bin, ['-in', 'in.fa', '-out', 'out.fa', '-fasta', '-' + mode, '-colnumbering'], dir, {});
      const { code, stdout, stderr } = await proc.promise;
      if (cancelled) throw new UserError('已取消。');
      const m = /#ColumnsMap\s+([\d,\s]*)/.exec(stdout);
      if (code !== 0 || !m) throw new UserError(`trimAl 运行失败。${(stderr || stdout).split('\n').filter((l) => /error/i.test(l)).slice(0, 2).join(' ')}`.trim());
      const L = seqs[0]?.seq.length ?? 0;
      const keep = m[1].split(',').map((x) => parseInt(x.trim(), 10)).filter((x) => Number.isInteger(x) && x >= 0 && x < L);
      if (!keep.length) throw new UserError('trimAl 删除了所有列，请换一种模式。');
      const info = await detectEngines();
      return { keep, version: info.find((e) => e.name === 'trimal')?.version ?? null };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  return {
    promise,
    handle: {
      cancel: () => {
        cancelled = true;
        (proc as Proc | null)?.child.kill('SIGTERM');
      },
    },
  };
}
