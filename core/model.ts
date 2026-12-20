import type { Seq, SeqType } from './seqio.ts';
import type { TreeStyle } from './style.ts';
import type { DistModel, GapMode } from './distance.ts';
import type { MetaTable } from './annotate.ts';

export const APP_NAME = 'Phylo Studio';
export const APP_VERSION = '0.1.0';
export const SCHEMA_VERSION = 1;

export interface Dataset {
  sourceName: string;
  format: string;
  type: SeqType;
  importedAt: string;
  sequences: Seq[];
  hash: string;
}

export interface Alignment {
  method: 'mafft' | 'builtin' | 'input';
  engineVersion?: string;
  /** MAFFT 策略：auto / linsi / fftns2 */
  strategy?: 'auto' | 'linsi' | 'fftns2';
  createdAt: string;
  sequences: Seq[];
  datasetHash: string;
  hash: string;
  /** 修剪信息：删掉了缺口比例过高的列 */
  trim?: { method?: 'gap' | 'trimal'; maxGap: number; mode?: string; version?: string; removed: number; originalLength: number };
  /** 修剪前的比对，用于恢复 */
  untrimmed?: Seq[];
}

export type BuildParams =
  | {
      method: 'iqtree';
      model: string; // 'MFP' 表示自动选择
      bootstrap: 'ufboot' | 'standard' | 'none';
      replicates: number;
      seed: number;
    }
  | {
      method: 'nj';
      model: DistModel;
      gaps: GapMode;
      replicates: number; // 0 表示不做自展
      seed: number;
    };

export interface TreeRecord {
  id: string;
  name: string;
  createdAt: string;
  source: 'built' | 'imported';
  params?: BuildParams;
  newick: string;
  supports: Record<string, number>;
  alignmentHash?: string;
  nTaxa: number;
  nSites?: number;
  sitesUsed?: number;
  bestModel?: string;
  logLikelihood?: number;
  engineVersion?: string;
  durationMs?: number;
  warnings: string[];
  /** 导入的树有多组支持度（如 IQ-TREE 的 SH-aLRT/UFBoot）时的全部数据；supports 是当前显示的那一组 */
  supportSets?: { id: string; name: string; values: Record<string, number> }[];
  supportChoice?: string;
}

export interface HistoryEntry {
  at: string;
  source: 'user' | 'ai';
  text: string;
}

export interface Project {
  schema: number;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  rev: number;
  dataset: Dataset | null;
  alignment: Alignment | null;
  trees: TreeRecord[];
  activeTreeId: string | null;
  style: TreeStyle;
  /** 用户是否明确选择过定根方式；没有时导入的树按原样显示根，建出的树用中点定根 */
  rootChosen?: boolean;
  /** 物种注释表（地区、宿主、年份等），用于按列上色、色带和图例 */
  metadata?: MetaTable | null;
  undo: TreeStyle[];
  redo: TreeStyle[];
  /** 与 undo / redo 一一对应：保存该样式时 rootChosen 的值（撤销“恢复默认样式”时一并恢复；旧数据缺失时为 null） */
  undoRoot?: (boolean | null)[];
  redoRoot?: (boolean | null)[];
  history: HistoryEntry[];
}

export interface ProjectSummary {
  id: string;
  name: string;
  updatedAt: string;
  nSeq: number;
  nTrees: number;
  type?: SeqType;
}
