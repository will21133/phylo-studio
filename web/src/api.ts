import type { TreeStyle, StyleCommand } from '../../core/style.ts';

export type { TreeStyle, StyleCommand };
import type { RenameRule } from '../../core/rename.ts';
import { setPngDpi } from '../../core/pngmeta.ts';
export type { RenameRule };

export class ApiError extends Error {}

async function req<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(path, {
      method,
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
  } catch {
    throw new ApiError('连不上 Phylo Studio 服务。请确认软件还在运行。');
  }
  const ct = r.headers.get('content-type') ?? '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) throw new ApiError((data as any)?.error ?? '请求失败，请重试。');
  return data as T;
}

export interface EngineInfo {
  name: 'mafft' | 'iqtree' | 'trimal';
  path: string | null;
  version: string | null;
}

export function engineLabel(name: string): string {
  return name === 'mafft' ? 'MAFFT' : name === 'iqtree' ? 'IQ-TREE' : name === 'trimal' ? 'trimAl' : name;
}

export interface Info {
  version: string;
  dataDir: string;
  exportDir: string;
  desktop: boolean;
  engines: EngineInfo[];
  mcp: { command: string; args: string[]; env: Record<string, string> };
}

export interface ProjectSummaryItem {
  id: string;
  name: string;
  updatedAt: string;
  nSeq: number;
  nTrees: number;
  type?: 'dna' | 'protein';
}

export interface Job {
  id: string;
  projectId: string;
  kind: 'align' | 'build' | 'fetch' | 'trim';
  title: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  progress: number;
  message: string;
  error?: string;
  startedAt?: string;
  note?: string;
}

export interface TreeInfo {
  id: string;
  name: string;
  createdAt: string;
  source: 'built' | 'imported';
  params?: any;
  nTaxa: number;
  nSites?: number;
  bestModel?: string;
  logLikelihood?: number;
  engineVersion?: string;
  durationMs?: number;
  warnings: string[];
  stale: boolean;
  hasSupport: boolean;
  /** 有多组支持度（如 SH-aLRT/UFBoot）时可选的组 */
  supportSets: { id: string; name: string }[];
  supportChoice: string | null;
}

export interface Summary {
  id: string;
  name: string;
  rev: number;
  updatedAt: string;
  dataset: null | {
    sourceName: string;
    format: string;
    type: 'dna' | 'protein';
    count: number;
    minLength: number;
    maxLength: number;
    names: string[];
  };
  alignment: null | {
    method: 'mafft' | 'builtin' | 'input';
    strategy?: 'auto' | 'linsi' | 'fftns2';
    engineVersion?: string;
    stale: boolean;
    trim: null | { method?: 'gap' | 'trimal'; maxGap: number; mode?: string; version?: string; removed: number; originalLength: number };
    length?: number;
    gapColumns?: number;
    variableSites?: number;
  };
  trees: TreeInfo[];
  activeTreeId: string | null;
  metadata: null | { sourceName: string; columns: string[]; rows: number; matched: number; total: number; unmatchedTaxa: string[] };
  style: TreeStyle;
  canUndo: boolean;
  canRedo: boolean;
  history: { at: string; source: 'user' | 'ai'; text: string }[];
  runningJob: Job | null;
}

export interface RenderNode {
  id: number;
  isLeaf: boolean;
  isRoot: boolean;
  name?: string;
  label: string;
  start: number;
  end: number;
  support?: number;
  collapsed: boolean;
  color?: string;
  length?: number;
  key?: string;
  meta?: Record<string, string>;
}

export interface Rendered {
  svg: string;
  width: number;
  height: number;
  warnings: string[];
  rootNote: string;
  leafOrder: string[];
  nodes: RenderNode[];
}

export const api = {
  info: () => req<Info>('GET', '/api/info'),
  list: () => req<ProjectSummaryItem[]>('GET', '/api/projects'),
  create: (name: string) => req<Summary>('POST', '/api/projects', { name }),
  get: (id: string) => req<Summary>('GET', `/api/projects/${id}`),
  rev: (id: string) => req<{ rev: number; job: Job | null }>('GET', `/api/projects/${id}/rev`),
  rename: (id: string, name: string) => req('PATCH', `/api/projects/${id}`, { name }),
  remove: (id: string) => req('DELETE', `/api/projects/${id}`),
  sequences: (id: string) =>
    req<{ dataset: { name: string; seq: string }[]; alignment: { name: string; seq: string }[] | null; type: 'dna' | 'protein' | null }>('GET', `/api/projects/${id}/sequences`),
  importSeqs: (id: string, text: string, fileName: string, mode: 'replace' | 'append' = 'replace') =>
    req<{ warnings: string[]; aligned: boolean; type: string; count: number; added?: number }>('POST', `/api/projects/${id}/import`, { text, fileName, mode }),
  renameTaxa: (id: string, rule: RenameRule, preview: boolean) =>
    req<{ changed: number; total: number; changes: { name: string; from: string; to: string }[] }>('POST', `/api/projects/${id}/rename`, { rule, preview }),
  ncbiSearch: (term: string, db: 'nuccore' | 'protein', retmax = 100) =>
    req<{ total: number; hits: { accession: string; organism: string; title: string; length: number }[] }>('POST', '/api/ncbi/search', { term, db, retmax }),
  ncbi: (id: string, accessions: string, db: 'nuccore' | 'protein', style: string, mode: 'replace' | 'append') =>
    req<Job>('POST', `/api/projects/${id}/ncbi`, { accessions, db, style, mode }),
  importMetadata: (id: string, text: string, fileName: string) =>
    req<{ columns: string[]; rows: number; matched: number; total: number; unmatchedTaxa: string[]; unusedRows: string[] }>('POST', `/api/projects/${id}/metadata`, { text, fileName }),
  removeMetadata: (id: string) => req('DELETE', `/api/projects/${id}/metadata`),
  trim: (id: string, maxGap: number) => req('POST', `/api/projects/${id}/trim`, { maxGap }),
  trimal: (id: string, mode: string) => req<Job>('POST', `/api/projects/${id}/trimal`, { mode }),
  untrim: (id: string) => req('POST', `/api/projects/${id}/untrim`),
  distances: (id: string, model: string, gaps: string) =>
    req<{ names: string[]; matrix: (number | null)[][] | null; failures: number; tooLarge?: boolean }>('GET', `/api/projects/${id}/distances?model=${model}&gaps=${gaps}`),
  distancesCsv: (id: string, model: string, gaps: string) => req<string>('GET', `/api/projects/${id}/distances.csv?model=${model}&gaps=${gaps}`),
  compare: (id: string, a: string, b: string) =>
    req<{ a: string; b: string; commonTaxa: number; onlyInA: string[]; onlyInB: string[]; rf: number; maxRf: number; same: boolean; cladesOnlyInA: string[][]; cladesOnlyInB: string[][] }>(
      'GET',
      `/api/projects/${id}/compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`,
    ),
  exportProject: (id: string) => req<string>('GET', `/api/projects/${id}/export/project`),
  importProject: (text: string) => req<Summary>('POST', '/api/projects-import', { text }),
  duplicate: (id: string) => req<Summary>('POST', `/api/projects/${id}/duplicate`),
  trash: () => req<{ file: string; id: string; name: string; deletedAt: string; nSeq: number; nTrees: number }[]>('GET', '/api/trash'),
  restore: (file: string) => req<{ id: string }>('POST', '/api/trash/restore', { file }),
  reveal: (path: string) => req('POST', '/api/reveal', { path }),
  openDataFolder: () => req('POST', '/api/open-data-folder'),
  importTree: (id: string, text: string, fileName: string) => req<{ treeId: string; taxa: number; warnings: string[] }>('POST', `/api/projects/${id}/import-tree`, { text, fileName }),
  setTreeSupport: (id: string, treeId: string, setId: string) => req('POST', `/api/projects/${id}/trees/${treeId}/support`, { setId }),
  example: (id: string) => req<{ warnings: string[]; aligned: boolean; count: number }>('POST', `/api/projects/${id}/example`),
  setDataType: (id: string, type: 'dna' | 'protein') => req<{ type: string; changed: boolean; realign: boolean }>('POST', `/api/projects/${id}/data-type`, { type }),
  removeSeqs: (id: string, names: string[]) => req('POST', `/api/projects/${id}/remove-sequences`, { names }),
  align: (id: string, method: 'mafft' | 'builtin', strategy: 'auto' | 'linsi' | 'fftns2' = 'auto') => req<Job>('POST', `/api/projects/${id}/align`, { method, strategy }),
  build: (id: string, params: unknown) => req<Job>('POST', `/api/projects/${id}/build`, { params }),
  job: (jobId: string) => req<Job>('GET', `/api/jobs/${jobId}`),
  cancel: (jobId: string) => req<Job>('POST', `/api/jobs/${jobId}/cancel`),
  setActiveTree: (id: string, treeId: string) => req('POST', `/api/projects/${id}/active-tree`, { treeId }),
  renameTree: (id: string, treeId: string, name: string) => req('PATCH', `/api/projects/${id}/trees/${treeId}`, { name }),
  deleteTree: (id: string, treeId: string) => req('DELETE', `/api/projects/${id}/trees/${treeId}`),
  style: (id: string, commands: StyleCommand[]) => req('POST', `/api/projects/${id}/style`, { commands }),
  undo: (id: string) => req('POST', `/api/projects/${id}/undo`),
  redo: (id: string) => req('POST', `/api/projects/${id}/redo`),
  render: (id: string, selected: number | null, interactive = true, treeId?: string) =>
    req<Rendered>('GET', `/api/projects/${id}/render?interactive=${interactive ? 1 : 0}${selected !== null ? `&selected=${selected}` : ''}${treeId ? `&tree=${encodeURIComponent(treeId)}` : ''}`),
  newick: (id: string, display: boolean) => req<string>('GET', `/api/projects/${id}/export/newick?display=${display ? 1 : 0}`),
  alignmentFasta: (id: string) => req<string>('GET', `/api/projects/${id}/export/alignment`),
  methods: (id: string, lang: 'zh' | 'en') => req<{ text: string; refs: string[]; names: string[] }>('GET', `/api/projects/${id}/methods?lang=${lang}`),
};

let desktopMode = false;
export function setDesktopMode(v: boolean) {
  desktopMode = v;
}

function blobToBase64(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(new ApiError('文件生成失败。'));
    r.readAsDataURL(b);
  });
}

/**
 * 保存文件。浏览器里走普通下载；桌面版里保存到“下载”文件夹并返回路径（可以在访达中显示）。
 */
export async function saveFile(name: string, content: string | Blob, type = 'text/plain;charset=utf-8'): Promise<{ path?: string; name: string }> {
  if (desktopMode) {
    const r =
      typeof content === 'string'
        ? await req<{ path: string; name: string }>('POST', '/api/save', { name, content })
        : await req<{ path: string; name: string }>('POST', '/api/save', { name, content: await blobToBase64(content), encoding: 'base64' });
    return r;
  }
  download(name, content, type);
  return { name };
}

export function download(name: string, content: string | Blob, type = 'text/plain;charset=utf-8') {
  const blob = typeof content === 'string' ? new Blob([content], { type }) : content;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function safeFileName(s: string): string {
  return s.replace(/[\\/:*?"<>|#%\n\r\t]+/g, '_').replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 80) || '未命名';
}

/** dpi：写入 PNG 的分辨率信息（pHYs），排版软件据此识别打印尺寸 */
export async function svgToPng(svg: string, width: number, height: number, scale: number, dpi?: number): Promise<Blob> {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('图片生成失败'));
      img.src = url;
    });
    const maxSide = 16000;
    const s = Math.min(scale, maxSide / width, maxSide / height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * s));
    canvas.height = Math.max(1, Math.round(height * s));
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('图片生成失败'))), 'image/png'));
    if (!dpi) return blob;
    // 超过最大尺寸被缩小时，按实际像素数换算 dpi，保证打印尺寸不变
    const bytes = setPngDpi(new Uint8Array(await blob.arrayBuffer()), scale > 0 ? (dpi * s) / scale : dpi);
    return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'image/png' });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function readFileText(file: File, maxBytes = 80 * 1024 * 1024): Promise<string> {
  if (file.size > maxBytes) return Promise.reject(new ApiError('文件太大了（超过 80 MB）。'));
  return file.text();
}
