import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, readFileText, safeFileName, type Info, type Job, type RenameRule, type Summary, type TreeInfo } from './api.ts';
import { engineLabel } from './api.ts';
import {
  Button,
  Modal,
  Notice,
  useDialog,
  useToast,
  useSaver,
  useContextMenu,
  PopupMenu,
  usePref,
  registerCommands,
  runCommand,
  formatDuration,
  formatTime,
  copyText,
  copyRich,
  shortcut,
  type MenuItem,
} from './ui.tsx';
import { Icon } from './icons.tsx';
import { defaultPicks, hitFlags } from '../../core/ncbi.ts';
import { italicizeNames, partsToHtml } from '../../core/italic.ts';
import { AlignmentView } from './AlignmentView.tsx';
import { TreeView } from './TreeView.tsx';
import { CompareView } from './CompareView.tsx';
import { createSerialQueue, estimateRemainingMs, formatRemaining, isNothingToUndo } from './uiLogic.ts';

export type View = 'sequences' | 'alignment' | 'distances' | 'tree' | 'compare' | 'methods' | 'history';

const MODEL_LABEL: Record<string, string> = { p: 'p-距离', jc69: 'JC69', k2p: 'K2P', poisson: 'Poisson' };

export function treeMethodLabel(t: TreeInfo): string {
  if (t.source === 'imported') return '导入';
  if (t.params?.method === 'iqtree') return `ML · ${t.bestModel ?? t.params.model}${t.params.bootstrap === 'ufboot' ? ` · UFBoot ${t.params.replicates}` : t.params.bootstrap === 'standard' ? ` · Bootstrap ${t.params.replicates}` : ''}`;
  return `NJ · ${MODEL_LABEL[t.params?.model] ?? t.params?.model}${t.params?.replicates ? ` · Bootstrap ${t.params.replicates}` : ''}`;
}

export function Workspace({ id, view, info, onView }: { id: string; view: View; info: Info | null; onView: (v: View) => void }) {
  const [s, setS] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [version, setVersion] = useState(0);
  const [dlg, setDlg] = useState<null | 'align' | 'build' | 'trim' | 'ncbi' | 'rename'>(null);
  const [dragging, setDragging] = useState(false);
  const lastRev = useRef(-1);
  const watchedJob = useRef<string | null>(null);
  const toast = useToast();
  const dialog = useDialog();
  const save = useSaver();
  const seqFile = useRef<HTMLInputElement>(null);
  const treeFile = useRef<HTMLInputElement>(null);
  const appendMode = useRef<'ask' | 'append'>('ask');

  const reload = useCallback(async () => {
    try {
      const x = await api.get(id);
      setS(x);
      setVersion((v) => v + 1);
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [id]);

  // 撤销 / 重做按顺序逐个发给服务器；快速连按不会丢失，也不依赖界面上一次刷新时的 canUndo / canRedo
  const history = useMemo(() => createSerialQueue(), []);
  const stepHistory = useCallback(
    (op: 'undo' | 'redo') =>
      history
        .run(() => (op === 'undo' ? api.undo(id) : api.redo(id)))
        .catch((e) => {
          if (!isNothingToUndo(e)) toast.error(e);
        })
        .then(() => {
          if (history.pending === 0) return reload();
        }),
    [history, id, reload],
  );

  // 轮询：文件有变化（包括 AI 通过 MCP 做的修改）就刷新；跟踪后台任务
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const r = await api.rev(id);
        if (!alive) return;
        if (r.rev !== lastRev.current) {
          lastRev.current = r.rev;
          await reload();
        }
        if (r.job) {
          watchedJob.current = r.job.id;
          setJob(r.job);
        } else if (watchedJob.current) {
          const done = await api.job(watchedJob.current).catch(() => null);
          watchedJob.current = null;
          setJob(null);
          if (done?.status === 'failed') toast.error(done.error ?? '任务失败');
          else if (done?.status === 'done') {
            toast.ok(`${done.title}完成`);
            if (done.note) toast.info(done.note);
            if (done.kind === 'fetch') onView('sequences');
            if (done.kind === 'trim') onView('alignment');
            if (done.kind === 'build') onView('tree');
            if (done.kind === 'align') onView('alignment');
          }
          await reload();
        }
      } catch {
        /* 暂时连不上，下次再试 */
      }
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [id, reload]);

  const onJob = (j: Job) => {
    watchedJob.current = j.id;
    setJob(j);
  };

  const importText = async (text: string, fileName: string, forceMode?: 'replace' | 'append') => {
    if (!s) return;
    if (/^\s*\{/.test(text) && /phylo-studio-project/.test(text.slice(0, 200))) {
      const p = await api.importProject(text);
      toast.ok(`已作为新项目打开“${p.name}”`);
      location.hash = `#/p/${p.id}/${p.trees.length ? 'tree' : 'sequences'}`;
      return;
    }
    if (/^\uFEFF?\s*(\[[^\]]*\]\s*)*\(/.test(text) || /begin\s+trees/i.test(text)) {
      const r = await api.importTree(s.id, text, fileName);
      if (r.warnings.length) toast.info(r.warnings.slice(0, 3).join(' ') + (r.warnings.length > 3 ? ` 另有 ${r.warnings.length - 3} 条提示。` : ''));
      toast.ok('已导入树');
      await reload();
      onView('tree');
      return;
    }
    let mode: 'replace' | 'append' = forceMode ?? 'replace';
    if (!forceMode && s.dataset) {
      const c = await dialog.ask({
        title: '导入序列',
        message: `当前项目已有 ${s.dataset.count} 条序列。`,
        choices: [
          { value: 'replace', label: '替换' },
          { value: 'append', label: '追加', primary: true },
        ],
      });
      if (!c) return;
      mode = c as 'replace' | 'append';
    }
    const r = await api.importSeqs(s.id, text, fileName, mode);
    if (r.warnings.length) toast.info(r.warnings.slice(0, 3).join('；') + (r.warnings.length > 3 ? `；另有 ${r.warnings.length - 3} 条提示` : ''));
    toast.ok(mode === 'append' ? `已追加 ${r.added ?? 0} 条序列，需要重新比对` : `已导入 ${r.count} 条序列${r.aligned ? '（已比对）' : ''}`);
    await reload();
    onView('sequences');
  };

  const importFile = async (f: File, forceMode?: 'replace' | 'append') => {
    try {
      await importText(await readFileText(f), f.name, forceMode);
    } catch (e) {
      toast.error(e);
    }
  };

  const busy = !!job;
  const hasAln = !!s?.alignment && !s.alignment.stale;
  const activeTree = s?.trees.find((t) => t.id === s.activeTreeId);

  // 命令
  useEffect(() => {
    if (!s) return;
    return registerCommands({
      import: () => {
        appendMode.current = 'ask';
        seqFile.current?.click();
      },
      append: s.dataset
        ? () => {
            appendMode.current = 'append';
            seqFile.current?.click();
          }
        : undefined,
      importTree: () => treeFile.current?.click(),
      ncbi: !busy ? () => setDlg('ncbi') : undefined,
      renameTaxa: s.dataset || s.trees.length ? () => setDlg('rename') : undefined,
      align: s.dataset && !busy ? () => setDlg('align') : undefined,
      trim: hasAln && !busy ? () => setDlg('trim') : undefined,
      build: hasAln && !busy ? () => setDlg('build') : undefined,
      exportNewick: activeTree ? () => api.newick(s.id, false).then((t) => save(`${safeFileName(s.name)}.nwk`, t)).catch(toast.error) : undefined,
      exportAlignment: s.alignment ? () => api.alignmentFasta(s.id).then((t) => save(`${safeFileName(s.name)}_比对.fasta`, t)).catch(toast.error) : undefined,
      exportProject: () => api.exportProject(s.id).then((t) => save(`${safeFileName(s.name)}.phylo`, t, 'application/json')).catch(toast.error),
      undo: () => void stepHistory('undo'),
      redo: () => void stepHistory('redo'),
      viewSequences: () => onView('sequences'),
      viewAlignment: () => onView('alignment'),
      viewDistances: hasAln ? () => onView('distances') : undefined,
      viewTree: () => onView('tree'),
      viewCompare: s.trees.length > 1 ? () => onView('compare') : undefined,
      viewMethods: () => onView('methods'),
      viewHistory: () => onView('history'),
      rename: async () => {
        const n = await dialog.ask({ title: '重命名项目', input: s.name, okText: '保存' });
        if (n && n.trim() !== s.name) await api.rename(s.id, n).then(reload, toast.error);
      },
      closeProject: () => (location.hash = '#/'),
    });
  }, [s, busy, hasAln, activeTree, onView, stepHistory]);

  if (error && !s) {
    return (
      <div className="workspace-error">
        <Notice kind="warn">{error}</Notice>
        <Button onClick={() => (location.hash = '#/')}>返回开始页</Button>
      </div>
    );
  }
  if (!s) return <div className="workspace-loading" />;

  return (
    <div
      className="workspace"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target || !(e.currentTarget as Node).contains(e.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const f = e.dataTransfer.files?.[0];
        if (f) {
          if (busy) toast.error('任务运行中');
          else importFile(f);
        }
      }}
    >
      <Header s={s} view={view} onView={onView} busy={busy} onRename={async () => {
        const n = await dialog.ask({ title: '重命名项目', input: s.name, okText: '保存' });
        if (n && n.trim() !== s.name) await api.rename(s.id, n).then(reload, toast.error);
      }} />
      <div className="workspace-body">
        <main className="center">
          {view === 'sequences' && <SequencesView s={s} reload={reload} busy={busy} />}
          {(view === 'alignment' || view === 'distances') && <AlignmentPage s={s} version={version} busy={busy} view={view} onView={onView} />}
          {view === 'tree' && <TreeView s={s} version={version} reload={reload} onCompare={() => onView('compare')} />}
          {view === 'compare' && <CompareView s={s} onBack={() => onView('tree')} />}
          {(view === 'methods' || view === 'history') && <ResultsPage s={s} view={view} onView={onView} />}
        </main>
      </div>
      <StatusBar s={s} job={job} info={info} />
      {dragging && (
        <div className="drop-overlay">
          <div>
            <Icon name="import" size={28} />
            <div>松开鼠标导入文件</div>
            <div className="small">序列（FASTA / PHYLIP / NEXUS / MEGA）、树（Newick / NEXUS）或项目文件</div>
          </div>
        </div>
      )}
      <input
        ref={seqFile}
        type="file"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) importFile(f, appendMode.current === 'append' ? 'append' : undefined);
        }}
      />
      <input
        ref={treeFile}
        type="file"
        hidden
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          try {
            const r = await api.importTree(s.id, await readFileText(f), f.name);
            if (r.warnings.length) toast.info(r.warnings.slice(0, 3).join(' ') + (r.warnings.length > 3 ? ` 另有 ${r.warnings.length - 3} 条提示。` : ''));
            toast.ok('已导入树');
            await reload();
            onView('tree');
          } catch (err) {
            toast.error(err);
          }
        }}
      />
      {dlg === 'align' && <AlignDialog s={s} info={info} onClose={() => setDlg(null)} onJob={onJob} />}
      {dlg === 'build' && <BuildDialog s={s} info={info} onClose={() => setDlg(null)} onJob={onJob} />}
      {dlg === 'trim' && <TrimDialog s={s} info={info} onClose={() => setDlg(null)} reload={reload} onJob={onJob} />}
      {dlg === 'ncbi' && <NcbiDialog s={s} onClose={() => setDlg(null)} onJob={onJob} />}
      {dlg === 'rename' && <RenameDialog s={s} onClose={() => setDlg(null)} reload={reload} />}
      {dialog.node}
    </div>
  );
}

// ---------------- 顶部栏 ----------------

function Header({ s, view, onView, busy, onRename }: { s: Summary; view: View; onView: (v: View) => void; busy: boolean; onRename: () => void }) {
  // 菜单项每次渲染都按当前状态重新计算（任务开始 / 结束时，打开着的菜单也会跟着更新）
  const [moreAt, setMoreAt] = useState<{ x: number; y: number } | null>(null);
  const a = s.alignment;
  const hasAln = !!a && !a.stale;
  const tab = view === 'sequences' ? 'seq' : view === 'alignment' || view === 'distances' ? 'aln' : view === 'tree' || view === 'compare' ? 'tree' : 'out';
  const tabs: { k: string; label: string; v: View; meta?: string; state: 'done' | 'todo' | 'warn' }[] = [
    { k: 'seq', label: '序列', v: 'sequences', meta: s.dataset ? String(s.dataset.count) : undefined, state: s.dataset ? 'done' : 'todo' },
    { k: 'aln', label: '比对', v: 'alignment', meta: hasAln ? `${a!.length}` : a?.stale ? '!' : undefined, state: hasAln ? 'done' : a?.stale ? 'warn' : 'todo' },
    { k: 'tree', label: '树', v: 'tree', meta: s.trees.length ? String(s.trees.length) : undefined, state: s.trees.length ? 'done' : 'todo' },
    { k: 'out', label: '结果', v: 'methods', state: 'todo' },
  ];
  let primary: { label: string; icon: string; cmd: string; disabled?: boolean } | null = null;
  if (tab === 'seq') primary = !s.dataset ? { label: '导入序列', icon: 'import', cmd: 'import' } : !hasAln ? { label: '比对', icon: 'align', cmd: 'align', disabled: busy } : { label: '建树', icon: 'tree', cmd: 'build', disabled: busy };
  else if (tab === 'aln') primary = !s.dataset ? { label: '导入序列', icon: 'import', cmd: 'import' } : !hasAln ? { label: '开始比对', icon: 'align', cmd: 'align', disabled: busy } : { label: '建树', icon: 'tree', cmd: 'build', disabled: busy };
  else if (tab === 'tree') primary = s.trees.length ? { label: '导出图片', icon: 'image', cmd: 'exportFigure' } : { label: '建树', icon: 'tree', cmd: 'build', disabled: !hasAln || busy };
  else primary = { label: '导出项目文件', icon: 'export', cmd: 'exportProject' };
  const more: MenuItem[] = [
    { label: '导入序列…', shortcut: 'mod+i', onClick: () => runCommand('import') },
    { label: '追加序列…', disabled: !s.dataset || busy, onClick: () => runCommand('append') },
    { label: '从 NCBI 下载…', disabled: busy, onClick: () => runCommand('ncbi') },
    { label: '导入树…', onClick: () => runCommand('importTree') },
    'sep',
    { label: '多序列比对…', shortcut: 'mod+shift+a', disabled: !s.dataset || busy, onClick: () => runCommand('align') },
    { label: '修剪比对…', disabled: !hasAln || busy, onClick: () => runCommand('trim') },
    { label: '建树…', shortcut: 'mod+b', disabled: !hasAln || busy, onClick: () => runCommand('build') },
    { label: '距离矩阵', disabled: !hasAln, onClick: () => onView('distances') },
    { label: '比较两棵树', disabled: s.trees.length < 2, onClick: () => onView('compare') },
    { label: '批量改名…', disabled: !s.dataset && !s.trees.length, onClick: () => runCommand('renameTaxa') },
    'sep',
    { label: '导出图片…', shortcut: 'mod+e', disabled: !s.trees.length, onClick: () => runCommand('exportFigure') },
    { label: '导出树（Newick）', disabled: !s.trees.length, onClick: () => runCommand('exportNewick') },
    { label: '导出比对（FASTA）', disabled: !s.alignment, onClick: () => runCommand('exportAlignment') },
    { label: '导出项目文件…', onClick: () => runCommand('exportProject') },
    'sep',
    { label: '重命名项目…', onClick: onRename },
    { label: '操作记录', onClick: () => onView('history') },
    'sep',
    { label: '设置…', onClick: () => runCommand('settings') },
    { label: '连接 AI…', onClick: () => runCommand('connectAI') },
    { label: '使用说明', onClick: () => runCommand('help') },
  ];
  return (
    <header className="ws-head">
      <div className="ws-left">
        <button className="icon-btn" title="所有项目" aria-label="所有项目" onClick={() => (location.hash = '#/')}>
          <Icon name="back" />
        </button>
        <button className="ws-name" title={`${s.name}（点击重命名）`} aria-label="重命名项目" onClick={onRename}>
          {s.name}
        </button>
      </div>
      <nav className="ws-tabs" aria-label="分析步骤">
        {tabs.map((t, i) => (
          <span key={t.k} className="ws-tab-wrap">
            <button className={`ws-tab${tab === t.k ? ' on' : ''} ${t.state}`} onClick={() => onView(t.v)}>
              {t.label}
              {t.meta && <span className="ws-tab-meta">{t.meta}</span>}
            </button>
          </span>
        ))}
      </nav>
      <div className="ws-right">
        <button className="icon-btn" disabled={!s.canUndo} title={`撤销（${shortcut('mod+z')}）`} aria-label="撤销" onClick={() => runCommand('undo')}>
          <Icon name="undo" />
        </button>
        <button className="icon-btn" disabled={!s.canRedo} title={`重做（${shortcut('mod+shift+z')}）`} aria-label="重做" onClick={() => runCommand('redo')}>
          <Icon name="redo" />
        </button>
        {primary && (
          <button className="btn" disabled={primary.disabled} onClick={() => runCommand(primary!.cmd)}>
            <Icon name={primary.icon} />
            {primary.label}
          </button>
        )}
        <button
          className="icon-btn"
          title="更多"
          aria-label="更多"
          onMouseDown={(e) => moreAt && e.stopPropagation()}
          onClick={(e) => {
            if (moreAt) return setMoreAt(null);
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            setMoreAt({ x: r.right - 240, y: r.bottom + 4 });
          }}
        >
          <Icon name="more" />
        </button>
      </div>
      {moreAt && <PopupMenu x={moreAt.x} y={moreAt.y} items={more} onClose={() => setMoreAt(null)} />}
    </header>
  );
}

// ---------------- 状态栏 ----------------

function StatusBar({ s, job, info }: { s: Summary; job: Job | null; info: Info | null }) {
  const toast = useToast();
  const [, tick] = useState(0);
  useEffect(() => {
    if (!job) return;
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [job]);
  const elapsed = job?.startedAt ? Date.now() - new Date(job.startedAt).getTime() : null;
  const remain = job && elapsed !== null ? estimateRemainingMs(job.progress, elapsed) : null;
  return (
    <footer className="statusbar">
      {job ? (
        <span className="status-job">
          <span className="spinner" />
          <span className="status-text" title={`${job.title}：${job.message}`}>
            {job.title}：{job.message}
          </span>
          <span className="status-progress">
            <span style={{ width: `${Math.max(3, job.progress * 100)}%` }} />
          </span>
          <span>{Math.round(job.progress * 100)}%</span>
          {elapsed !== null && (
            <span className="muted">
              已用 {formatDuration(elapsed)}
              {remain !== null && `，${formatRemaining(remain)}`}
            </span>
          )}
          <button className="status-cancel" onClick={() => api.cancel(job.id).then(() => toast.info('已取消'), toast.error)}>
            取消
          </button>
        </span>
      ) : (
        <span className="muted">已保存 {formatTime(s.updatedAt)}</span>
      )}
      <span className="spacer" />
      {s.dataset && (
        <span>
          {s.dataset.count} 条{s.dataset.type === 'dna' ? 'DNA' : '蛋白质'}序列
        </span>
      )}
      {s.alignment && !s.alignment.stale && <span>比对 {s.alignment.length} 列</span>}
      {info?.engines.map((e) => (
        <span key={e.name} className={e.path ? 'muted' : 'warn'}>
          {engineLabel(e.name)} {e.path ? e.version : '未安装'}
        </span>
      ))}
    </footer>
  );
}

// ---------------- 序列 ----------------

type SeqRow = { idx: number; name: string; len: number; gc: number | null; missing: number; ambig: number };

function SequencesView({ s, reload, busy }: { s: Summary; reload: () => Promise<void>; busy: boolean }) {
  const toast = useToast();
  const dialog = useDialog();
  const ctx = useContextMenu();
  const [rows, setRows] = useState<SeqRow[]>([]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<number | null>(null);
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<{ key: keyof SeqRow; dir: 1 | -1 }>({ key: 'idx', dir: 1 });

  useEffect(() => {
    if (!s.dataset) {
      setRows([]);
      return;
    }
    api.sequences(s.id).then((r) => {
      const dna = r.type === 'dna';
      setRows(
        r.dataset.map((x, i) => {
          const raw = x.seq.replace(/-/g, '');
          let gc = 0;
          let acgt = 0;
          let miss = 0;
          let amb = 0;
          for (const c of raw) {
            if (dna) {
              if (c === 'G' || c === 'C') gc++;
              if ('ACGT'.includes(c)) acgt++;
              else if (c === 'N' || c === '?') miss++;
              else amb++;
            } else if (c === 'X' || c === '?') miss++;
          }
          return { idx: i + 1, name: x.name, len: raw.length, gc: dna && acgt ? (gc / acgt) * 100 : null, missing: raw.length ? (miss / raw.length) * 100 : 0, ambig: amb };
        }),
      );
    });
  }, [s.id, s.rev]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = q ? rows.filter((r) => r.name.toLowerCase().includes(q)) : rows.slice();
    list.sort((a, b) => {
      const x = a[sort.key] ?? -1;
      const y = b[sort.key] ?? -1;
      return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
    });
    return list;
  }, [rows, filter, sort]);
  const maxLen = useMemo(() => Math.max(0, ...rows.map((r) => r.len)), [rows]);

  const removeSelected = async () => {
    if (!sel.size || busy) return;
    if (!(await dialog.ask({ title: '删除序列', message: `删除 ${sel.size} 条序列？`, danger: true, okText: '删除' }))) return;
    try {
      await api.removeSeqs(s.id, [...sel]);
      setSel(new Set());
      toast.ok('已删除');
      await reload();
    } catch (e) {
      toast.error(e);
    }
  };

  const changeType = async (type: 'dna' | 'protein') => {
    if (!s.dataset || type === s.dataset.type || busy) return;
    const label = type === 'dna' ? 'DNA' : '蛋白质';
    const needRealign = !!s.alignment && s.alignment.method !== 'input';
    const hasTrees = s.trees.some((t) => t.source === 'built');
    if (needRealign || hasTrees) {
      const notes = [needRealign ? '当前比对将被清除，需要重新比对' : '', hasTrees ? '已建的树会标记为过期' : ''].filter(Boolean).join('；');
      if (!(await dialog.ask({ title: '修改数据类型', message: `改为${label}？${notes}。`, okText: '修改' }))) return;
    }
    try {
      await api.setDataType(s.id, type);
      toast.ok(`已改为${label}`);
      await reload();
    } catch (e) {
      toast.error(e);
    }
  };

  useEffect(() => registerCommands({ deleteSelected: sel.size && !busy ? removeSelected : undefined }), [sel, busy, s.id]);

  if (!s.dataset) {
    return (
      <div className="view-empty">
        <div className="dropbox">
        <Icon name="import" size={28} />
        <div className="muted">拖入序列文件</div>
        <div className="row gap">
          <Button icon="import" onClick={() => runCommand('import')}>
            选择文件…
          </Button>
          <Button onClick={() => runCommand('ncbi')}>NCBI 登录号…</Button>
          <Button
            onClick={async () => {
              await api.example(s.id);
              await reload();
            }}
          >
            示例数据
          </Button>
        </div>
        </div>
      </div>
    );
  }

  const click = (e: React.MouseEvent, r: SeqRow, i: number) => {
    const x = new Set(e.metaKey || e.ctrlKey ? sel : []);
    if (e.shiftKey && anchor !== null) {
      const [a, b] = [Math.min(anchor, i), Math.max(anchor, i)];
      for (let k = a; k <= b; k++) x.add(shown[k].name);
    } else if ((e.metaKey || e.ctrlKey) && sel.has(r.name)) x.delete(r.name);
    else x.add(r.name);
    setSel(x);
    if (!e.shiftKey) setAnchor(i);
  };
  const th = (key: keyof SeqRow, label: string, num = false) => (
    <th className={`${num ? 'num ' : ''}sortable`} onClick={() => setSort({ key, dir: sort.key === key ? (sort.dir === 1 ? -1 : 1) : 1 })}>
      {label}
      {sort.key === key && <span className="sort">{sort.dir === 1 ? '▲' : '▼'}</span>}
    </th>
  );
  return (
    <div className="view">
      <div className="view-head">
        <div className="view-title">序列</div>
        <div className="view-meta">
          {s.dataset.count} 条 · 长度 {s.dataset.minLength === s.dataset.maxLength ? s.dataset.minLength : `${s.dataset.minLength}–${s.dataset.maxLength}`} · {s.dataset.sourceName}
        </div>
        <select className="input input-small" value={s.dataset.type} disabled={busy} onChange={(e) => changeType(e.target.value as 'dna' | 'protein')} aria-label="数据类型" title="数据类型">
          <option value="dna">DNA</option>
          <option value="protein">蛋白质</option>
        </select>
        <span className="spacer" />
        <div className="input-icon">
          <Icon name="search" size={14} />
          <input className="input input-small" placeholder="筛选" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
        <Button small icon="import" onClick={() => runCommand('append')} disabled={busy}>
          追加序列
        </Button>
        <Button small onClick={() => runCommand('ncbi')} disabled={busy}>
          NCBI…
        </Button>
        <Button small icon="trash" disabled={!sel.size || busy} onClick={removeSelected} title={`删除所选（${shortcut('backspace')}）`}>
          删除
        </Button>
      </div>
      <div className="view-scroll">
        <table className="grid-table seq-table">
          <thead>
            <tr>
              {th('idx', '#', true)}
              {th('name', '名称')}
              {th('len', '长度', true)}
              {s.dataset.type === 'dna' && th('gc', 'GC %', true)}
              {th('missing', '缺失 %', true)}
              {s.dataset.type === 'dna' && th('ambig', '模糊碱基', true)}
            </tr>
          </thead>
          <tbody>
            {shown.slice(0, 5000).map((r, i) => {
              const short = maxLen > 0 && r.len < maxLen * 0.5;
              return (
                <tr
                  key={r.name}
                  className={sel.has(r.name) ? 'sel' : ''}
                  onMouseDown={(e) => e.button === 0 && click(e, r, i)}
                  onContextMenu={(e) => {
                    if (!sel.has(r.name)) setSel(new Set([r.name]));
                    const names = sel.has(r.name) ? [...sel] : [r.name];
                    ctx.open(e, [
                      { label: names.length > 1 ? `复制 ${names.length} 个名称` : '复制名称', onClick: () => copyText(names.join('\n')).then(() => toast.ok('已复制')) },
                      { label: '全选', onClick: () => setSel(new Set(shown.map((x) => x.name))) },
                      'sep',
                      { label: names.length > 1 ? `删除 ${names.length} 条序列…` : '删除序列…', danger: true, disabled: busy, onClick: () => removeSelected() },
                    ]);
                  }}
                >
                  <td className="num muted">{r.idx}</td>
                  <td className="name-cell">{r.name}</td>
                  <td className={`num${short ? ' warn' : ''}`} title={short ? '明显短于其他序列' : undefined}>
                    {r.len}
                  </td>
                  {s.dataset!.type === 'dna' && <td className="num">{r.gc === null ? '—' : r.gc.toFixed(1)}</td>}
                  <td className={`num${r.missing > 20 ? ' warn' : ''}`}>{r.missing === 0 ? '0' : r.missing < 0.1 ? '<0.1' : r.missing.toFixed(1)}</td>
                  {s.dataset!.type === 'dna' && <td className="num">{r.ambig || ''}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {sel.size > 0 && <div className="view-foot">已选 {sel.size} 条</div>}
      {ctx.node}
      {dialog.node}
    </div>
  );
}

// ---------------- 比对 ----------------

function AlignmentPage({ s, version, busy, view, onView }: { s: Summary; version: number; busy: boolean; view: View; onView: (v: View) => void }) {
  const [dots, setDots] = usePref('alnDots', false);
  const a = s.alignment;
  if (!s.dataset) {
    return (
      <div className="view-empty">
        <div className="view-empty-title">无序列</div>
        <Button kind="primary" icon="import" onClick={() => runCommand('import')}>
          导入序列…
        </Button>
      </div>
    );
  }
  if (!a || a.stale) {
    return (
      <div className="view-empty">
        <Icon name="align" size={32} />
        <div className="view-empty-title">{a?.stale ? '序列已更改' : '未比对'}</div>
        <Button disabled={busy} onClick={() => runCommand('align')}>
          比对…
        </Button>
      </div>
    );
  }
  if (view === 'distances') return <DistancesView s={s} onBack={() => onView('alignment')} />;
  return (
    <div className="view">
      <div className="view-head">
        <div className="seg">
          <button className="on">比对</button>
          <button onClick={() => onView('distances')}>距离矩阵</button>
        </div>
        <div className="view-meta">
          {a.method === 'mafft' ? `MAFFT ${a.engineVersion ?? ''}${a.strategy && a.strategy !== 'auto' ? ` (${a.strategy === 'linsi' ? 'L-INS-i' : 'FFT-NS-2'})` : ''}` : a.method === 'builtin' ? '内置比对' : '导入的比对'} · {a.length} 列 · 变异位点 {a.variableSites} · 含缺口列 {a.gapColumns}
          {a.trim && ` · 已修剪 ${a.trim.removed} 列`}
        </div>
        <span className="spacer" />
        <label className="check small" title="与第一条序列相同的位点显示为“.”">
          <input type="checkbox" checked={dots} onChange={(e) => setDots(e.target.checked)} /> 相同显示为 ·
        </label>
        <Button small icon="scissors" disabled={busy} onClick={() => runCommand('trim')}>
          修剪…
        </Button>
        <Button small icon="align" disabled={busy} onClick={() => runCommand('align')}>
          重新比对…
        </Button>
        <Button small icon="export" onClick={() => runCommand('exportAlignment')}>
          导出
        </Button>
      </div>
      <div className="view-fill">
        <AlignmentView projectId={s.id} version={version} dots={dots} />
      </div>
    </div>
  );
}

// ---------------- 距离矩阵 ----------------

function DistancesView({ s, onBack }: { s: Summary; onBack: () => void }) {
  const toast = useToast();
  const save = useSaver();
  const isProtein = s.dataset?.type === 'protein';
  const [model, setModel] = useState(isProtein ? 'poisson' : 'k2p');
  const [gaps, setGaps] = useState('pairwise');
  const [d, setD] = useState<Awaited<ReturnType<typeof api.distances>> | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!s.alignment || s.alignment.stale) return;
    api
      .distances(s.id, model, gaps)
      .then((x) => {
        setD(x);
        setErr(null);
      })
      .catch((e) => {
        setD(null);
        setErr(e.message);
      });
  }, [model, gaps, s.id, s.rev]);
  if (!s.alignment || s.alignment.stale) return <div className="view-empty">未比对</div>;
  return (
    <div className="view">
      <div className="view-head">
        <div className="seg">
          <button onClick={onBack}>比对</button>
          <button className="on">距离矩阵</button>
        </div>
        <select className="input input-small" value={model} onChange={(e) => setModel(e.target.value)} aria-label="距离模型">
          {!isProtein && <option value="k2p">Kimura 2-parameter</option>}
          {!isProtein && <option value="jc69">Jukes–Cantor</option>}
          {isProtein && <option value="poisson">Poisson</option>}
          <option value="p">p-距离</option>
        </select>
        <select className="input input-small" value={gaps} onChange={(e) => setGaps(e.target.value)} aria-label="缺口处理">
          <option value="pairwise">成对删除</option>
          <option value="complete">完全删除</option>
        </select>
        <span className="spacer" />
        <Button small icon="export" onClick={async () => save(`${safeFileName(s.name)}_距离_${model}.csv`, await api.distancesCsv(s.id, model, gaps), 'text/csv').catch(toast.error)}>
          导出 CSV
        </Button>
      </div>
      {err && <div className="view-banner warn">{err}</div>}
      {d?.failures ? <div className="view-banner warn">{d.failures} 对序列无法计算（NA）</div> : null}
      {d?.tooLarge && <div className="view-empty">{d.names.length} 条序列，请导出 CSV 查看</div>}
      {d?.matrix && (
        <div className="view-scroll">
          <table className="grid-table dist">
            <thead>
              <tr>
                <th className="corner" />
                {d.names.map((n, i) => (
                  <th key={i} className="num" title={n}>
                    {i + 1}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {d.matrix.map((row, i) => (
                <tr key={i}>
                  <th className="row-head" title={d.names[i]}>
                    <span className="muted">{i + 1}</span> {d.names[i]}
                  </th>
                  {row.map((v, j) => (
                    <td key={j} className="num">
                      {j >= i ? '' : v === null ? 'NA' : v.toFixed(4)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ---------------- 结果 ----------------

function ResultsPage({ s, view, onView }: { s: Summary; view: View; onView: (v: View) => void }) {
  const seg = (
    <div className="seg">
      <button className={view === 'methods' ? 'on' : ''} onClick={() => onView('methods')}>
        方法与导出
      </button>
      <button className={view === 'history' ? 'on' : ''} onClick={() => onView('history')}>
        操作记录
      </button>
    </div>
  );
  return view === 'history' ? <HistoryView s={s} seg={seg} /> : <MethodsView s={s} seg={seg} />;
}

// ---------------- 方法描述 ----------------

function MethodsView({ s, seg }: { s: Summary; seg: React.ReactNode }) {
  const toast = useToast();
  const [lang, setLang] = usePref<'zh' | 'en'>('methodsLang', 'zh');
  const [m, setM] = useState<{ text: string; refs: string[]; names: string[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const tree = s.trees.find((t) => t.id === s.activeTreeId);
  useEffect(() => {
    if (!tree) return;
    api
      .methods(s.id, lang)
      .then((x) => {
        setM(x);
        setErr(null);
      })
      .catch((e) => setErr(e.message));
  }, [s.id, lang, s.rev, tree?.id]);
  const save = useSaver();
  const exportsList = (
    <div className="export-list">
      <div className="section-label">导出</div>
      <button className="export-item" disabled={!tree} onClick={() => runCommand('exportFigure')}>
        <Icon name="image" /> <span>树图</span> <span className="muted">SVG / PNG</span>
      </button>
      <button className="export-item" disabled={!tree} onClick={async () => save(`${safeFileName(s.name)}.nwk`, await api.newick(s.id, false)).catch(toast.error)}>
        <Icon name="tree" /> <span>树文件</span> <span className="muted">Newick</span>
      </button>
      <button className="export-item" disabled={!tree} onClick={async () => save(`${safeFileName(s.name)}_显示名称.nwk`, await api.newick(s.id, true)).catch(toast.error)}>
        <Icon name="tree" /> <span>树文件（显示名称）</span> <span className="muted">Newick</span>
      </button>
      <button className="export-item" disabled={!s.alignment} onClick={() => runCommand('exportAlignment')}>
        <Icon name="align" /> <span>比对</span> <span className="muted">FASTA</span>
      </button>
      <button className="export-item" onClick={() => runCommand('exportProject')}>
        <Icon name="file" /> <span>整个项目</span> <span className="muted">.phylo</span>
      </button>
    </div>
  );
  if (!tree)
    return (
      <div className="view">
        <div className="view-head">{seg}</div>
        <div className="results">
          <div className="results-main">
            <div className="empty-line">无树</div>
          </div>
          {exportsList}
        </div>
      </div>
    );
  const refTitle = lang === 'zh' ? '参考文献' : 'References';
  const full = m ? `${m.text}\n\n${refTitle}\n${m.refs.map((r, i) => `${i + 1}. ${r}`).join('\n')}` : '';
  const textParts = m ? italicizeNames(m.text, m.names ?? []) : [];
  const fullHtml = m
    ? `<p>${partsToHtml(textParts)}</p><p><b>${refTitle}</b></p><ol>${m.refs.map((r) => `<li>${partsToHtml([{ text: r, italic: false }])}</li>`).join('')}</ol>`
    : '';
  return (
    <div className="view">
      <div className="view-head">
        {seg}
        <div className="view-meta">{tree.name}</div>
        <span className="spacer" />
        <div className="seg">
          <button className={lang === 'zh' ? 'on' : ''} onClick={() => setLang('zh')}>
            中文
          </button>
          <button className={lang === 'en' ? 'on' : ''} onClick={() => setLang('en')}>
            English
          </button>
        </div>
        <Button small icon="copy" onClick={async () => (await copyRich(fullHtml, full), toast.ok('已复制'))}>
          复制全部
        </Button>
      </div>
      <div className="results">
      <div className="results-main doc">
        {err && <Notice kind="warn">{err}</Notice>}
        {m && (
          <>
            <p className="methods">{textParts.map((p, i) => (p.italic ? <i key={i}>{p.text}</i> : p.text))}</p>
            {m.refs.length > 0 && (
              <>
                <div className="section-label">{lang === 'zh' ? '参考文献' : 'References'}</div>
                <ol className="refs">
                  {m.refs.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ol>
              </>
            )}
          </>
        )}
      </div>
      {exportsList}
      </div>
    </div>
  );
}

// ---------------- 操作记录 ----------------

function HistoryView({ s, seg }: { s: Summary; seg: React.ReactNode }) {
  return (
    <div className="view">
      <div className="view-head">
        {seg}
        <div className="view-meta">最近 {s.history.length} 条</div>
      </div>
      <div className="view-scroll">
        <table className="grid-table">
          <thead>
            <tr>
              <th style={{ width: 120 }}>时间</th>
              <th style={{ width: 60 }}>来源</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {s.history.map((h, i) => (
              <tr key={i}>
                <td className="muted">{formatTime(h.at)}</td>
                <td>{h.source === 'ai' ? <span className="tag tag-ai">AI</span> : <span className="tag">用户</span>}</td>
                <td>{h.text}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---------------- 对话框：比对 / 建树 / 修剪 ----------------

function Radio({ checked, onChange, disabled, title, desc }: { checked: boolean; onChange: () => void; disabled?: boolean; title: string; desc?: string }) {
  return (
    <label className={`radio-row${checked ? ' on' : ''}${disabled ? ' disabled' : ''}`}>
      <input type="radio" checked={checked} disabled={disabled} onChange={onChange} />
      <div>
        <div>{title}</div>
        {desc && <div className="muted small">{desc}</div>}
      </div>
    </label>
  );
}

function AlignDialog({ s, info, onClose, onJob }: { s: Summary; info: Info | null; onClose: () => void; onJob: (j: Job) => void }) {
  const hasMafft = !!info?.engines.find((e) => e.name === 'mafft')?.path;
  const n = s.dataset?.count ?? 0;
  const [method, setMethod] = useState<'mafft' | 'builtin'>(hasMafft ? 'mafft' : 'builtin');
  const [strategy, setStrategy] = useState<'auto' | 'linsi' | 'fftns2'>('auto');
  const toast = useToast();
  const start = async () => {
    try {
      onJob(await api.align(s.id, method, strategy));
      onClose();
    } catch (e) {
      toast.error(e);
    }
  };
  return (
    <Modal
      title="多序列比对"
      onClose={onClose}
      width={500}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" onClick={start}>
            开始比对
          </Button>
        </>
      }
    >
      <div className="form-section">
        <div className="form-section-title">方法</div>
        <Radio checked={method === 'mafft'} disabled={!hasMafft} onChange={() => setMethod('mafft')} title={`MAFFT ${info?.engines.find((e) => e.name === 'mafft')?.version ?? '（未安装）'}`} />
        <Radio checked={method === 'builtin'} onChange={() => setMethod('builtin')} title="内置（中心星）" />
      </div>
      {method === 'mafft' && (
        <div className="form-section">
          <div className="form-section-title">策略</div>
          <select className="input" value={strategy} onChange={(e) => setStrategy(e.target.value as any)}>
            <option value="auto">Auto</option>
            <option value="linsi">L-INS-i（精确）</option>
            <option value="fftns2">FFT-NS-2（快速）</option>
          </select>
          {strategy === 'linsi' && n > 300 && <div className="form-hint warn">{n} 条序列，L-INS-i 会很慢</div>}
        </div>
      )}
    </Modal>
  );
}

function BuildDialog({ s, info, onClose, onJob }: { s: Summary; info: Info | null; onClose: () => void; onJob: (j: Job) => void }) {
  const toast = useToast();
  const hasIq = !!info?.engines.find((e) => e.name === 'iqtree')?.path;
  const isProtein = s.dataset?.type === 'protein';
  const n = s.dataset?.count ?? 0;
  const [last, setLast] = usePref<any>('buildParams', null);
  const [method, setMethod] = useState<'iqtree' | 'nj'>(last?.method === 'nj' || !hasIq ? 'nj' : 'iqtree');
  const [iqModel, setIqModel] = useState<string>(last?.iqModel ?? 'MFP');
  const [boot, setBoot] = useState<'ufboot' | 'standard' | 'none'>(last?.boot ?? 'ufboot');
  const [reps, setReps] = useState<number>(last?.reps ?? 1000);
  const [njModel, setNjModel] = useState<string>(isProtein ? 'poisson' : last?.njModel && last.njModel !== 'poisson' ? last.njModel : 'k2p');
  const [gaps, setGaps] = useState<'pairwise' | 'complete'>(last?.gaps ?? 'pairwise');
  const [njReps, setNjReps] = useState<number>(last?.njReps ?? 500);
  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 900000) + 100000);
  const presets = isProtein ? ['MFP', 'LG+G', 'WAG+G', 'JTT+G', 'LG+I+G'] : ['MFP', 'GTR+G', 'GTR+I+G', 'HKY+G', 'K2P', 'JC'];
  const custom = !presets.includes(iqModel);
  useEffect(() => {
    if (boot === 'ufboot' && reps < 1000) setReps(1000);
    if (boot === 'standard' && reps > 1000) setReps(100);
  }, [boot]);
  const start = async () => {
    const params =
      method === 'iqtree'
        ? { method, model: iqModel.trim() || 'MFP', bootstrap: boot, replicates: boot === 'none' ? 0 : reps, seed }
        : { method, model: njModel, gaps, replicates: njReps, seed };
    try {
      const j = await api.build(s.id, params);
      setLast({ method, iqModel, boot, reps, njModel, gaps, njReps });
      onJob(j);
      onClose();
    } catch (e) {
      toast.error(e);
    }
  };
  return (
    <Modal
      title="建树"
      onClose={onClose}
      width={540}
      footer={
        <>
          <span className="muted small foot-left">
            {n} × {s.alignment?.length}
          </span>
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" onClick={start}>
            开始
          </Button>
        </>
      }
    >
      <div className="form-section">
        <div className="form-section-title">方法</div>
        <Radio checked={method === 'iqtree'} disabled={!hasIq} onChange={() => setMethod('iqtree')} title={`最大似然（IQ-TREE${hasIq ? '' : '，未安装'}）`} />
        <Radio checked={method === 'nj'} onChange={() => setMethod('nj')} title="邻接法（NJ）" />
      </div>
      {method === 'iqtree' ? (
        <div className="form-grid">
          <label title="描述序列如何随时间变化的数学模型。不确定时选自动">
            替代模型
            <select className="input" value={custom ? 'custom' : iqModel} onChange={(e) => setIqModel(e.target.value === 'custom' ? '' : e.target.value)}>
              {presets.map((m) => (
                <option key={m} value={m}>
                  {m === 'MFP' ? '自动选择（ModelFinder，推荐）' : m}
                </option>
              ))}
              <option value="custom">其他…</option>
            </select>
            {custom && <input className="input" placeholder="例如 TN93+F+R4" value={iqModel} onChange={(e) => setIqModel(e.target.value)} />}
          </label>
          <label title="自展（bootstrap）值表示每个分支的可信程度，图上显示为分支旁的数字">
            支持度（自展）
            <select className="input" value={boot} onChange={(e) => setBoot(e.target.value as any)}>
              <option value="ufboot">超快自展 UFBoot（推荐）</option>
              <option value="standard">标准自展 Bootstrap（慢）</option>
              <option value="none">无</option>
            </select>
          </label>
          {boot !== 'none' && (
            <label>
              重复次数
              <input className="input" type="number" min={boot === 'ufboot' ? 1000 : 10} max={boot === 'ufboot' ? 100000 : 10000} value={reps} onChange={(e) => setReps(Number(e.target.value))} />
            </label>
          )}
          <label>
            随机数种子
            <input className="input" type="number" min={0} value={seed} onChange={(e) => setSeed(Number(e.target.value))} />
          </label>
        </div>
      ) : (
        <div className="form-grid">
          <label>
            距离模型
            <select className="input" value={njModel} onChange={(e) => setNjModel(e.target.value)}>
              {!isProtein && <option value="k2p">Kimura 2-parameter</option>}
              {!isProtein && <option value="jc69">Jukes–Cantor</option>}
              {isProtein && <option value="poisson">Poisson</option>}
              <option value="p">p-距离</option>
            </select>
          </label>
          <label>
            缺口处理
            <select className="input" value={gaps} onChange={(e) => setGaps(e.target.value as any)}>
              <option value="pairwise">成对删除</option>
              <option value="complete">完全删除</option>
            </select>
          </label>
          <label title="自展（bootstrap）值表示每个分支的可信程度，0 表示不计算">
            自展次数
            <input className="input" type="number" min={0} max={10000} value={njReps} onChange={(e) => setNjReps(Number(e.target.value))} />
          </label>
          <label>
            随机数种子
            <input className="input" type="number" min={0} value={seed} onChange={(e) => setSeed(Number(e.target.value))} />
          </label>
        </div>
      )}
      {method === 'iqtree' && boot !== 'none' && n < 4 && <div className="form-hint warn">少于 4 条序列，不计算支持度</div>}
    </Modal>
  );
}

function TrimDialog({ s, info, onClose, reload, onJob }: { s: Summary; info: Info | null; onClose: () => void; reload: () => Promise<void>; onJob: (j: Job) => void }) {
  const a = s.alignment!;
  const hasTrimal = !!info?.engines.find((e) => e.name === 'trimal')?.path;
  const [method, setMethod] = useState<'trimal' | 'gap'>(a.trim?.method === 'gap' || !hasTrimal ? 'gap' : 'trimal');
  const [mode, setMode] = useState(a.trim?.mode ?? 'automated1');
  const [pct, setPct] = useState(a.trim?.method === 'gap' ? Math.round(a.trim.maxGap * 100) : 50);
  const toast = useToast();
  const apply = async () => {
    if (method === 'trimal') {
      onJob(await api.trimal(s.id, mode));
      onClose();
      return;
    }
    await api.trim(s.id, pct);
    toast.ok('已修剪比对');
    await reload();
    onClose();
  };
  return (
    <Modal
      title="修剪比对"
      onClose={onClose}
      width={460}
      footer={
        <>
          {a.trim && (
            <Button
              className="foot-left"
              onClick={async () => {
                await api.untrim(s.id);
                toast.ok('已恢复修剪前的比对');
                await reload();
                onClose();
              }}
            >
              恢复原比对
            </Button>
          )}
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" onClick={apply}>
            修剪
          </Button>
        </>
      }
    >
      <div className="form-section">
        <Radio checked={method === 'trimal'} disabled={!hasTrimal} onChange={() => setMethod('trimal')} title={`trimAl ${info?.engines.find((e) => e.name === 'trimal')?.version ?? '（未安装）'}`} />
        {method === 'trimal' && (
          <select className="input" style={{ margin: '2px 0 8px 24px', width: 'calc(100% - 24px)' }} value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="automated1">automated1（自动选择）</option>
            <option value="gappyout">gappyout（只看缺口）</option>
            <option value="strict">strict（严格）</option>
          </select>
        )}
        <Radio checked={method === 'gap'} onChange={() => setMethod('gap')} title="按缺口比例" />
        {method === 'gap' && (
          <label className="row gap" style={{ margin: '2px 0 0 24px' }}>
            删除缺口比例 {'>'}
            <input className="input input-small" type="number" min={0} max={99} value={pct} onChange={(e) => setPct(Math.max(0, Math.min(99, Number(e.target.value) || 0)))} style={{ width: 70 }} />% 的列
          </label>
        )}
      </div>
      {a.trim && (
        <div className="form-hint">
          当前：{a.trim.method === 'trimal' ? `trimAl ${a.trim.mode}` : `缺口 > ${Math.round(a.trim.maxGap * 100)}%`}，已删除 {a.trim.removed} / {a.trim.originalLength} 列
        </div>
      )}
    </Modal>
  );
}

type NcbiHit = { accession: string; organism: string; title: string; length: number };

function NcbiDialog({ s, onClose, onJob }: { s: Summary; onClose: () => void; onJob: (j: Job) => void }) {
  const toast = useToast();
  const [tab, setTab] = usePref<'search' | 'acc'>('ncbi:tab', 'search');
  const [text, setText] = useState('');
  const [term, setTerm] = useState('');
  const [hits, setHits] = useState<NcbiHit[] | null>(null);
  const [total, setTotal] = useState(0);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [searching, setSearching] = useState(false);
  const [db, setDb] = usePref<'nuccore' | 'protein'>('ncbi:db', 'nuccore');
  const [style, setStyle] = usePref('ncbi:style', 'organism_accession');
  const [mode, setMode] = useState<'replace' | 'append'>(s.dataset ? 'append' : 'replace');
  const accs = tab === 'acc' ? text.split(/[\s,;，；、]+/).filter(Boolean) : [...picked];
  const n = accs.length;
  const flags = useMemo(() => hitFlags(hits ?? []), [hits]);
  const search = async () => {
    if (!term.trim()) return;
    setSearching(true);
    try {
      const r = await api.ncbiSearch(term, db, 100);
      setHits(r.hits);
      setTotal(r.total);
      // 默认每个物种选一条长度接近中位数的；不选 UNVERIFIED、全基因组和长度异常的记录
      setPicked(new Set(defaultPicks(r.hits)));
    } catch (e) {
      toast.error(e);
    } finally {
      setSearching(false);
    }
  };
  const toggle = (a: string) =>
    setPicked((p) => {
      const q = new Set(p);
      if (q.has(a)) q.delete(a);
      else q.add(a);
      return q;
    });
  const start = async () => {
    try {
      onJob(await api.ncbi(s.id, accs.join('\n'), db, style, mode));
      onClose();
    } catch (e) {
      toast.error(e);
    }
  };
  return (
    <Modal
      title="从 NCBI 下载"
      onClose={onClose}
      width={tab === 'search' ? 720 : 480}
      footer={
        <>
          <span className="muted small foot-left">{n ? `已选 ${n} 条` : ''}</span>
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" disabled={!n} onClick={start}>
            下载
          </Button>
        </>
      }
    >
      <div className="seg" style={{ marginBottom: 12 }}>
        <button className={tab === 'search' ? 'on' : ''} onClick={() => setTab('search')}>搜索</button>
        <button className={tab === 'acc' ? 'on' : ''} onClick={() => setTab('acc')}>登录号</button>
      </div>
      {tab === 'search' ? (
        <>
          <form
            className="row gap"
            onSubmit={(e) => {
              e.preventDefault();
              search();
            }}
          >
            <input
              className="input" style={{ flex: 1 }}
              placeholder="物种名 + 基因，如 Passer montanus COI、Aves[Organism] AND COI[Gene]"
              value={term}
              onChange={(e) => setTerm(e.target.value)}
              autoFocus
            />
            <Button kind="primary" disabled={!term.trim() || searching}>{searching ? '搜索中…' : '搜索'}</Button>
          </form>
          {hits && (
            <>
              <div className="row gap small muted" style={{ margin: '10px 0 6px' }}>
                <span>{total > hits.length ? `共 ${total} 条，显示前 ${hits.length} 条` : `${hits.length} 条`}</span>
                <span className="spacer" />
                <button className="link" onClick={() => setPicked(new Set(hits.map((h) => h.accession)))}>全选</button>
                <button className="link" onClick={() => setPicked(new Set())}>清空</button>
              </div>
              {hits.length ? (
                <div className="ncbi-hits">
                  <table className="grid-table">
                    <thead>
                      <tr>
                        <th style={{ width: 34 }} />
                        <th style={{ width: 120 }}>登录号</th>
                        <th style={{ width: 180 }}>物种</th>
                        <th className="num" style={{ width: 70 }}>长度</th>
                        <th>标题</th>
                      </tr>
                    </thead>
                    <tbody>
                      {hits.map((h) => {
                        const f = flags.get(h.accession);
                        const odd = !!f && (f.outlier || f.genome);
                        return (
                          <tr
                            key={h.accession}
                            onClick={() => toggle(h.accession)}
                            className={[picked.has(h.accession) ? 'sel' : '', odd ? 'muted-row' : ''].filter(Boolean).join(' ')}
                            title={f?.outlier ? '长度与多数结果相差较大，默认不选' : f?.genome ? '全基因组记录，默认不选' : f?.unverified ? '未经 GenBank 核实的记录，默认不选' : undefined}
                          >
                            <td>
                              <input type="checkbox" checked={picked.has(h.accession)} readOnly />
                            </td>
                            <td className="mono">{h.accession}</td>
                            <td className="ellipsis" title={h.organism}><i>{h.organism}</i></td>
                            <td className="num">{h.length.toLocaleString()}</td>
                            <td className="ellipsis" title={h.title}>
                              {f?.unverified && <span className="hit-tag warn">UNVERIFIED</span>}
                              {f?.genome && <span className="hit-tag">全基因组</span>}
                              {h.title}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="muted small">没有找到。试试换个写法，比如用拉丁学名，或去掉基因名。</div>
              )}
            </>
          )}
        </>
      ) : (
        <div className="form-grid one">
          <label>
            登录号
            <textarea className="input textarea" rows={6} placeholder={'NC_012920.1\nNC_001643.1\nAB000263'} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
          </label>
        </div>
      )}
      <div className="form-grid" style={{ marginTop: 12 }}>
        <label>
          数据库
          <select className="input" value={db} onChange={(e) => setDb(e.target.value as 'nuccore' | 'protein')}>
            <option value="nuccore">核酸</option>
            <option value="protein">蛋白质</option>
          </select>
        </label>
        <label>
          名称
          <select className="input" value={style} onChange={(e) => setStyle(e.target.value)}>
            <option value="organism_accession">物种名 + 登录号</option>
            <option value="accession">登录号</option>
            <option value="title">完整标题</option>
          </select>
        </label>
        {s.dataset && (
          <label>
            现有序列
            <select className="input" value={mode} onChange={(e) => setMode(e.target.value as 'replace' | 'append')}>
              <option value="append">追加</option>
              <option value="replace">替换</option>
            </select>
          </label>
        )}
      </div>
    </Modal>
  );
}

const RENAME_KINDS = [
  { k: 'stripAccession', label: '去掉登录号' },
  { k: 'speciesOnly', label: '只保留学名（属名 种加词）' },
  { k: 'underscores', label: '下划线换成空格' },
  { k: 'replace', label: '查找替换' },
  { k: 'table', label: '按对照表（原名, 新名）' },
  { k: 'reset', label: '全部恢复原名' },
] as const;

function RenameDialog({ s, onClose, reload }: { s: Summary; onClose: () => void; reload: () => Promise<void> | void }) {
  const toast = useToast();
  const [kind, setKind] = useState<(typeof RENAME_KINDS)[number]['k']>('stripAccession');
  const [find, setFind] = useState('');
  const [rep, setRep] = useState('');
  const [regex, setRegex] = useState(false);
  const [table, setTable] = useState('');
  const [prev, setPrev] = useState<{ changed: number; total: number; changes: { name: string; from: string; to: string }[] } | null>(null);
  const [err, setErr] = useState('');
  const rule = useMemo((): RenameRule => {
    if (kind === 'replace') return { kind, find, replace: rep, regex };
    if (kind === 'table') return { kind, text: table };
    return { kind } as RenameRule;
  }, [kind, find, rep, regex, table]);
  useEffect(() => {
    if ((kind === 'replace' && !find) || (kind === 'table' && !table.trim())) {
      setPrev(null);
      setErr('');
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      api
        .renameTaxa(s.id, rule, true)
        .then((r) => live && (setPrev(r), setErr('')))
        .catch((e) => live && (setPrev(null), setErr(String(e?.message ?? e))));
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [s.id, rule, kind, find, table]);
  const apply = async () => {
    try {
      const r = await api.renameTaxa(s.id, rule, false);
      toast.ok(`已修改 ${r.changed} 个名称，可以撤销`);
      await reload();
      onClose();
    } catch (e) {
      toast.error(e);
    }
  };
  return (
    <Modal
      title="批量改名"
      onClose={onClose}
      width={560}
      footer={
        <>
          <span className="muted small foot-left">{prev ? `${prev.changed} / ${prev.total} 个名称会改变` : ''}</span>
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" disabled={!prev?.changed} onClick={apply}>
            应用
          </Button>
        </>
      }
    >
      <div className="form-grid one">
        <label>
          方式
          <select className="input" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            {RENAME_KINDS.map((x) => (
              <option key={x.k} value={x.k}>
                {x.label}
              </option>
            ))}
          </select>
        </label>
        {kind === 'replace' && (
          <div className="row gap">
            <input className="input" style={{ flex: 1 }} placeholder="查找" value={find} onChange={(e) => setFind(e.target.value)} autoFocus />
            <input className="input" style={{ flex: 1 }} placeholder="替换为" value={rep} onChange={(e) => setRep(e.target.value)} />
            <label className="check">
              <input type="checkbox" checked={regex} onChange={(e) => setRegex(e.target.checked)} /> 正则
            </label>
          </div>
        )}
        {kind === 'table' && (
          <label>
            对照表
            <textarea className="input textarea" rows={5} placeholder={'原名,新名称\nHomo sapiens NC_012920.1,人\n…（可从 Excel 直接粘贴两列）'} value={table} onChange={(e) => setTable(e.target.value)} autoFocus />
          </label>
        )}
      </div>
      {/* 预览区域高度固定：预览异步加载时对话框不会变高，“应用”按钮不会被挤走 */}
      <div className="rename-preview">
        {err ? (
          <div className="warn small rename-preview-msg">{err}</div>
        ) : !prev ? (
          <div className="muted small rename-preview-msg">{(kind === 'replace' && !find) || (kind === 'table' && !table.trim()) ? '填写后在这里预览改名结果。' : '正在生成预览…'}</div>
        ) : prev.changes.length ? (
            <table className="grid-table">
              <thead>
                <tr>
                  <th>现在</th>
                  <th>改为</th>
                </tr>
              </thead>
              <tbody>
                {prev.changes.slice(0, 200).map((c) => (
                  <tr key={c.name}>
                    <td className="ellipsis" title={c.from}>{c.from}</td>
                    <td className="ellipsis" title={c.to}>{c.to}</td>
                  </tr>
                ))}
              </tbody>
            </table>
        ) : (
          <div className="muted small rename-preview-msg">没有名称会改变。</div>
        )}
      </div>
      <div className="muted small" style={{ marginTop: 10 }}>只改图上显示的名称，原始序列名不变，随时可以撤销。</div>
    </Modal>
  );
}
