import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, readFileText, safeFileName, type Info, type Job, type Summary, type TreeInfo } from './api.ts';
import {
  Button,
  Modal,
  Notice,
  Splitter,
  useDialog,
  useToast,
  useSaver,
  useContextMenu,
  usePref,
  registerCommands,
  runCommand,
  formatDuration,
  formatTime,
  copyText,
  shortcut,
  type MenuItem,
} from './ui.tsx';
import { Icon } from './icons.tsx';
import { AlignmentView } from './AlignmentView.tsx';
import { TreeView } from './TreeView.tsx';
import { CompareView } from './CompareView.tsx';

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
  const [sidebarW, setSidebarW] = usePref('sidebarW', 230);
  const [showSidebar, setShowSidebar] = usePref('showSidebar', true);
  const [dlg, setDlg] = useState<null | 'align' | 'build' | 'trim'>(null);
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
    if (/^\s*\(/.test(text) || /begin\s+trees/i.test(text)) {
      await api.importTree(s.id, text, fileName);
      toast.ok('已导入树');
      await reload();
      onView('tree');
      return;
    }
    let mode: 'replace' | 'append' = forceMode ?? 'replace';
    if (!forceMode && s.dataset) {
      const c = await dialog.ask({
        title: '导入序列',
        message: `项目中已有 ${s.dataset.count} 条序列。追加新序列，还是替换现有序列？已有的树都会保留。`,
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
      align: s.dataset && !busy ? () => setDlg('align') : undefined,
      trim: hasAln && !busy ? () => setDlg('trim') : undefined,
      build: hasAln && !busy ? () => setDlg('build') : undefined,
      exportNewick: activeTree ? () => api.newick(s.id, false).then((t) => save(`${safeFileName(s.name)}.nwk`, t)).catch(toast.error) : undefined,
      exportAlignment: s.alignment ? () => api.alignmentFasta(s.id).then((t) => save(`${safeFileName(s.name)}_比对.fasta`, t)).catch(toast.error) : undefined,
      exportProject: () => api.exportProject(s.id).then((t) => save(`${safeFileName(s.name)}.phylo`, t, 'application/json')).catch(toast.error),
      undo: s.canUndo ? () => api.undo(s.id).then(reload, toast.error) : undefined,
      redo: s.canRedo ? () => api.redo(s.id).then(reload, toast.error) : undefined,
      viewSequences: () => onView('sequences'),
      viewAlignment: () => onView('alignment'),
      viewDistances: hasAln ? () => onView('distances') : undefined,
      viewTree: () => onView('tree'),
      viewCompare: s.trees.length > 1 ? () => onView('compare') : undefined,
      viewMethods: () => onView('methods'),
      viewHistory: () => onView('history'),
      toggleSidebar: () => setShowSidebar(!showSidebar),
      closeProject: () => (location.hash = '#/'),
    });
  }, [s, busy, hasAln, activeTree, showSidebar, onView]);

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
          if (busy) toast.error('有任务正在运行，请稍后再导入。');
          else importFile(f);
        }
      }}
    >
      <Toolbar s={s} busy={busy} onRename={async () => {
        const n = await dialog.ask({ title: '重命名项目', input: s.name, okText: '保存' });
        if (n && n.trim() !== s.name) await api.rename(s.id, n).then(reload, toast.error);
      }} />
      <div className="workspace-body">
        {showSidebar && (
          <>
            <Navigator s={s} view={view} onView={onView} reload={reload} width={sidebarW} busy={busy} />
            <Splitter value={sidebarW} onChange={setSidebarW} min={170} max={420} side="left" reset={230} />
          </>
        )}
        <main className="center">
          {view === 'sequences' && <SequencesView s={s} reload={reload} busy={busy} />}
          {view === 'alignment' && <AlignmentPage s={s} version={version} busy={busy} />}
          {view === 'distances' && <DistancesView s={s} />}
          {view === 'tree' && <TreeView s={s} version={version} reload={reload} />}
          {view === 'compare' && <CompareView s={s} />}
          {view === 'methods' && <MethodsView s={s} />}
          {view === 'history' && <HistoryView s={s} />}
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
            await api.importTree(s.id, await readFileText(f), f.name);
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
      {dlg === 'trim' && <TrimDialog s={s} onClose={() => setDlg(null)} reload={reload} />}
      {dialog.node}
    </div>
  );
}

// ---------------- 工具栏 ----------------

function Toolbar({ s, busy, onRename }: { s: Summary; busy: boolean; onRename: () => void }) {
  const tb = (icon: string, label: string, cmd: string, title: string, disabled = false) => (
    <button className="tb-btn" disabled={disabled} title={title} onClick={() => runCommand(cmd)}>
      <Icon name={icon} />
      <span>{label}</span>
    </button>
  );
  const hasAln = !!s.alignment && !s.alignment.stale;
  return (
    <div className="toolbar">
      <button className="tb-title" onClick={onRename} title="重命名项目">
        {s.name}
      </button>
      <div className="tb-sep" />
      {tb('import', '导入', 'import', `导入序列或树（${shortcut('mod+i')}）`)}
      {tb('align', '比对', 'align', `多序列比对（${shortcut('mod+shift+a')}）`, !s.dataset || busy)}
      {tb('tree', '建树', 'build', hasAln ? `建树（${shortcut('mod+b')}）` : '需要先完成比对', !hasAln || busy)}
      <div className="tb-sep" />
      {tb('undo', '撤销', 'undo', `撤销树图修改（${shortcut('mod+z')}）`, !s.canUndo)}
      {tb('redo', '重做', 'redo', `重做（${shortcut('mod+shift+z')}）`, !s.canRedo)}
      <div className="tb-sep" />
      {tb('export', '导出图片', 'exportFigure', `导出树图（${shortcut('mod+e')}）`, !s.trees.length)}
      <span className="spacer" />
    </div>
  );
}

// ---------------- 项目导航 ----------------

function Navigator({ s, view, onView, reload, width, busy }: { s: Summary; view: View; onView: (v: View) => void; reload: () => Promise<void>; width: number; busy: boolean }) {
  const ctx = useContextMenu();
  const dialog = useDialog();
  const toast = useToast();
  const save = useSaver();
  const item = (v: View, icon: string, label: string, meta?: string, badge?: { text: string; kind: 'warn' | 'ok' }) => (
    <button className={`nav-item${view === v ? ' on' : ''}`} onClick={() => onView(v)}>
      <Icon name={icon} />
      <span className="nav-label">{label}</span>
      {badge && <span className={`nav-badge ${badge.kind}`}>{badge.text}</span>}
      {meta && <span className="nav-meta">{meta}</span>}
    </button>
  );
  const treeMenu = (t: TreeInfo): MenuItem[] => [
    {
      label: '打开',
      onClick: async () => {
        if (t.id !== s.activeTreeId) await api.setActiveTree(s.id, t.id);
        await reload();
        onView('tree');
      },
    },
    {
      label: '重命名…',
      onClick: async () => {
        const n = await dialog.ask({ title: '重命名树', input: t.name, okText: '保存' });
        if (n) await api.renameTree(s.id, t.id, n).then(reload, toast.error);
      },
    },
    { label: '与其他树比较', disabled: s.trees.length < 2, onClick: () => onView('compare') },
    {
      label: '导出 Newick',
      onClick: async () => {
        if (t.id !== s.activeTreeId) await api.setActiveTree(s.id, t.id);
        save(`${safeFileName(t.name)}.nwk`, await api.newick(s.id, false)).catch(toast.error);
        await reload();
      },
    },
    'sep',
    {
      label: '删除',
      danger: true,
      onClick: async () => {
        if (!(await dialog.ask({ title: '删除树', message: `删除“${t.name}”？此操作不能撤销。`, danger: true, okText: '删除' }))) return;
        await api.deleteTree(s.id, t.id).then(reload, toast.error);
      },
    },
  ];
  const a = s.alignment;
  return (
    <nav className="navigator" style={{ width }}>
      <div className="nav-section">数据</div>
      {item('sequences', 'seq', '序列', s.dataset ? String(s.dataset.count) : undefined)}
      {item('alignment', 'align', '比对', a && !a.stale ? `${a.length}` : undefined, a?.stale ? { text: '需更新', kind: 'warn' } : a?.trim ? { text: '已修剪', kind: 'ok' } : undefined)}
      {a && !a.stale && item('distances', 'grid', '距离矩阵')}
      <div className="nav-section">
        树<span className="nav-count">{s.trees.length || ''}</span>
      </div>
      {s.trees.length === 0 && (
        <button className="nav-item nav-empty" disabled={!a || a.stale || busy} onClick={() => runCommand('build')}>
          <Icon name="plus" />
          <span className="nav-label">建树…</span>
        </button>
      )}
      {[...s.trees].reverse().map((t) => (
        <button
          key={t.id}
          className={`nav-item nav-tree${view === 'tree' && t.id === s.activeTreeId ? ' on' : ''}`}
          title={`${t.name}\n${treeMethodLabel(t)}`}
          onClick={async () => {
            if (t.id !== s.activeTreeId) {
              await api.setActiveTree(s.id, t.id);
              await reload();
            }
            onView('tree');
          }}
          onContextMenu={(e) => ctx.open(e, treeMenu(t))}
        >
          <Icon name="tree" />
          <span className="nav-label">{t.name}</span>
          {t.stale && <span className="nav-badge warn" title="比对在建树后改过">旧</span>}
        </button>
      ))}
      {s.trees.length > 1 && item('compare', 'compare', '比较两棵树')}
      <div className="nav-section">输出</div>
      {item('methods', 'text', '方法描述')}
      {item('history', 'history', '操作记录')}
      {ctx.node}
      {dialog.node}
    </nav>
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
  return (
    <footer className="statusbar">
      {job ? (
        <span className="status-job">
          <span className="spinner" />
          <span>
            {job.title}：{job.message}
          </span>
          <span className="status-progress">
            <span style={{ width: `${Math.max(3, job.progress * 100)}%` }} />
          </span>
          <span>{Math.round(job.progress * 100)}%</span>
          {job.startedAt && <span className="muted">已用 {formatDuration(Date.now() - new Date(job.startedAt).getTime())}</span>}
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
          {e.name === 'mafft' ? 'MAFFT' : 'IQ-TREE'} {e.path ? e.version : '未安装'}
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
    if (!(await dialog.ask({ title: '删除序列', message: `从项目中删除所选的 ${sel.size} 条序列？比对会同步更新，已有的树不变。`, danger: true, okText: '删除' }))) return;
    try {
      await api.removeSeqs(s.id, [...sel]);
      setSel(new Set());
      toast.ok('已删除');
      await reload();
    } catch (e) {
      toast.error(e);
    }
  };

  useEffect(() => registerCommands({ deleteSelected: sel.size && !busy ? removeSelected : undefined }), [sel, busy, s.id]);

  if (!s.dataset) {
    return (
      <div className="view-empty">
        <Icon name="import" size={32} />
        <div className="view-empty-title">导入序列</div>
        <div className="muted">把文件拖到窗口中，或者</div>
        <div className="row gap">
          <Button kind="primary" icon="import" onClick={() => runCommand('import')}>
            选择文件…
          </Button>
          <Button
            onClick={async () => {
              await api.example(s.id);
              await reload();
            }}
          >
            载入示例数据
          </Button>
        </div>
        <div className="muted small">支持 FASTA、PHYLIP、NEXUS、MEGA (.meg)；也可以导入 Newick 树文件。</div>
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
          {s.dataset.count} 条 · {s.dataset.type === 'dna' ? 'DNA' : '蛋白质'} · 长度 {s.dataset.minLength === s.dataset.maxLength ? s.dataset.minLength : `${s.dataset.minLength}–${s.dataset.maxLength}`} · {s.dataset.sourceName}
        </div>
        <span className="spacer" />
        <div className="input-icon">
          <Icon name="search" size={14} />
          <input className="input input-small" placeholder="筛选" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>
        <Button small icon="import" onClick={() => runCommand('append')} disabled={busy}>
          追加序列
        </Button>
        <Button small icon="trash" disabled={!sel.size || busy} onClick={removeSelected} title={`删除所选（${shortcut('backspace')}）`}>
          删除
        </Button>
      </div>
      {!s.alignment && (
        <div className="view-banner">
          <span>序列还没有比对。</span>
          <Button small kind="primary" icon="align" disabled={busy} onClick={() => runCommand('align')}>
            比对…
          </Button>
        </div>
      )}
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
                  <td className={`num${short ? ' warn' : ''}`} title={short ? '不到最长序列的一半，可能是部分序列' : undefined}>
                    {r.len}
                  </td>
                  {s.dataset!.type === 'dna' && <td className="num">{r.gc === null ? '—' : r.gc.toFixed(1)}</td>}
                  <td className={`num${r.missing > 20 ? ' warn' : ''}`}>{r.missing ? r.missing.toFixed(1) : '0'}</td>
                  {s.dataset!.type === 'dna' && <td className="num">{r.ambig || ''}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="view-foot muted small">{sel.size ? `已选 ${sel.size} 条 · ` : ''}单击选择，Shift 连续选择，{shortcut('mod+a').slice(0, -1)} 单击多选，右键更多操作</div>
      {ctx.node}
      {dialog.node}
    </div>
  );
}

// ---------------- 比对 ----------------

function AlignmentPage({ s, version, busy }: { s: Summary; version: number; busy: boolean }) {
  const [dots, setDots] = usePref('alnDots', false);
  const a = s.alignment;
  if (!s.dataset) {
    return (
      <div className="view-empty">
        <div className="view-empty-title">还没有序列</div>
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
        <div className="view-empty-title">{a?.stale ? '序列改过了，需要重新比对' : '尚未比对'}</div>
        <Button kind="primary" disabled={busy} onClick={() => runCommand('align')}>
          多序列比对…
        </Button>
      </div>
    );
  }
  return (
    <div className="view">
      <div className="view-head">
        <div className="view-title">比对</div>
        <div className="view-meta">
          {a.method === 'mafft' ? `MAFFT ${a.engineVersion ?? ''}${a.strategy && a.strategy !== 'auto' ? ` (${a.strategy === 'linsi' ? 'L-INS-i' : 'FFT-NS-2'})` : ''}` : a.method === 'builtin' ? '内置比对' : '导入的比对'} · {a.length} 列 · 变异位点 {a.variableSites} · 含缺口列 {a.gapColumns}
          {a.trim && ` · 已修剪 ${a.trim.removed} 列`}
        </div>
        <span className="spacer" />
        <label className="check small" title="与第一条序列相同的位点显示为点">
          <input type="checkbox" checked={dots} onChange={(e) => setDots(e.target.checked)} /> 相同位点显示为点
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

function DistancesView({ s }: { s: Summary }) {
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
  if (!s.alignment || s.alignment.stale) return <div className="view-empty">需要先完成比对。</div>;
  return (
    <div className="view">
      <div className="view-head">
        <div className="view-title">距离矩阵</div>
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
      {d?.failures ? <div className="view-banner warn">{d.failures} 对序列无法计算距离（显示为 NA），通常是差异过大或没有重叠位点。</div> : null}
      {d?.tooLarge && <div className="view-empty">序列较多（{d.names.length} 条），请导出 CSV 查看。</div>}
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

// ---------------- 方法描述 ----------------

function MethodsView({ s }: { s: Summary }) {
  const toast = useToast();
  const [lang, setLang] = usePref<'zh' | 'en'>('methodsLang', 'zh');
  const [m, setM] = useState<{ text: string; refs: string[] } | null>(null);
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
  if (!tree) return <div className="view-empty">建树后，这里会根据实际使用的软件、版本和参数生成论文“方法”部分的描述。</div>;
  const full = m ? `${m.text}\n\n${lang === 'zh' ? '参考文献' : 'References'}\n${m.refs.map((r, i) => `${i + 1}. ${r}`).join('\n')}` : '';
  return (
    <div className="view">
      <div className="view-head">
        <div className="view-title">方法描述</div>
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
        <Button small icon="copy" onClick={async () => (await copyText(full), toast.ok('已复制'))}>
          复制全部
        </Button>
      </div>
      <div className="view-scroll doc">
        {err && <Notice kind="warn">{err}</Notice>}
        {m && (
          <>
            <p className="methods">{m.text}</p>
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
            <p className="muted small">根据实际使用的方法、软件版本和参数生成。投稿前请对照期刊要求核对。</p>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------- 操作记录 ----------------

function HistoryView({ s }: { s: Summary }) {
  return (
    <div className="view">
      <div className="view-head">
        <div className="view-title">操作记录</div>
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

function Radio({ checked, onChange, disabled, title, desc }: { checked: boolean; onChange: () => void; disabled?: boolean; title: string; desc: string }) {
  return (
    <label className={`radio-row${checked ? ' on' : ''}${disabled ? ' disabled' : ''}`}>
      <input type="radio" checked={checked} disabled={disabled} onChange={onChange} />
      <div>
        <div>{title}</div>
        <div className="muted small">{desc}</div>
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
        <Radio checked={method === 'mafft'} disabled={!hasMafft} onChange={() => setMethod('mafft')} title={`MAFFT${hasMafft ? '' : '（未安装）'}`} desc="推荐。广泛使用的多序列比对软件。" />
        <Radio checked={method === 'builtin'} onChange={() => setMethod('builtin')} title="内置比对" desc="无需安装，适合几十条、数千碱基以内的小数据。" />
      </div>
      {method === 'mafft' && (
        <div className="form-section">
          <div className="form-section-title">策略</div>
          <select className="input" value={strategy} onChange={(e) => setStrategy(e.target.value as any)}>
            <option value="auto">自动（--auto，按数据量选择）</option>
            <option value="linsi">高精度 L-INS-i（适合 200 条以内）</option>
            <option value="fftns2">快速 FFT-NS-2（适合大数据）</option>
          </select>
          {strategy === 'linsi' && n > 300 && <div className="form-hint warn">序列较多（{n} 条），L-INS-i 可能需要很长时间。</div>}
        </div>
      )}
      {s.alignment && !s.alignment.stale && <div className="form-hint">重新比对会替换现有的比对结果（包括修剪）。已建好的树会保留。</div>}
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
            {n} 条序列 · {s.alignment?.length} 列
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
        <Radio checked={method === 'iqtree'} disabled={!hasIq} onChange={() => setMethod('iqtree')} title={`最大似然法（IQ-TREE）${hasIq ? '' : '——未安装'}`} desc="推荐用于发表。自动选择替代模型并计算分支支持度。" />
        <Radio checked={method === 'nj'} onChange={() => setMethod('nj')} title="邻接法（NJ）" desc="速度快，适合快速浏览或教学。" />
      </div>
      {method === 'iqtree' ? (
        <div className="form-grid">
          <label>
            替代模型
            <select className="input" value={custom ? 'custom' : iqModel} onChange={(e) => setIqModel(e.target.value === 'custom' ? '' : e.target.value)}>
              {presets.map((m) => (
                <option key={m} value={m}>
                  {m === 'MFP' ? '自动选择（ModelFinder）' : m}
                </option>
              ))}
              <option value="custom">其他…</option>
            </select>
            {custom && <input className="input" placeholder="例如 TN93+F+R4" value={iqModel} onChange={(e) => setIqModel(e.target.value)} />}
          </label>
          <label>
            分支支持度
            <select className="input" value={boot} onChange={(e) => setBoot(e.target.value as any)}>
              <option value="ufboot">超快自展 UFBoot</option>
              <option value="standard">标准自展（较慢）</option>
              <option value="none">不计算</option>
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
          <label>
            自展次数（0 为不做）
            <input className="input" type="number" min={0} max={10000} value={njReps} onChange={(e) => setNjReps(Number(e.target.value))} />
          </label>
          <label>
            随机数种子
            <input className="input" type="number" min={0} value={seed} onChange={(e) => setSeed(Number(e.target.value))} />
          </label>
        </div>
      )}
      {method === 'iqtree' && boot !== 'none' && n < 4 && <div className="form-hint warn">少于 4 条序列，无法计算支持度，将自动跳过。</div>}
      {method === 'iqtree' && n > 300 && <div className="form-hint">序列较多，可能需要较长时间。任务在后台运行，可以继续其他操作。</div>}
    </Modal>
  );
}

function TrimDialog({ s, onClose, reload }: { s: Summary; onClose: () => void; reload: () => Promise<void> }) {
  const a = s.alignment!;
  const [pct, setPct] = useState(a.trim ? Math.round(a.trim.maxGap * 100) : 50);
  const toast = useToast();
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
          <Button
            kind="primary"
            onClick={async () => {
              await api.trim(s.id, pct);
              toast.ok('已修剪比对');
              await reload();
              onClose();
            }}
          >
            修剪
          </Button>
        </>
      }
    >
      <p className="dialog-msg">删除缺口比例过高的列。原始比对会保留，可以随时恢复。修剪后需要重新建树。</p>
      <label className="row gap">
        删除缺口比例超过
        <input className="input input-small" type="number" min={0} max={99} value={pct} onChange={(e) => setPct(Math.max(0, Math.min(99, Number(e.target.value) || 0)))} style={{ width: 70 }} />% 的列
      </label>
      {a.trim && (
        <div className="form-hint">
          当前：已删除 {a.trim.removed} 列（阈值 {Math.round(a.trim.maxGap * 100)}%，原长 {a.trim.originalLength}）。
        </div>
      )}
    </Modal>
  );
}
