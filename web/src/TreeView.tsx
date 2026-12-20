import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, safeFileName, svgToPng, type Rendered, type RenderNode, type StyleCommand, type Summary, type TreeStyle } from './api.ts';
import { Button, Modal, Notice, Splitter, useDialog, useToast, useSaver, useContextMenu, usePref, registerCommands, runCommand, copyText, isMac, type MenuItem } from './ui.tsx';
import { Icon } from './icons.tsx';
import { PALETTE, columnTitle } from '../../core/style.ts';

type View = { scale: number; tx: number; ty: number };
type R = Rendered & { sig: string };

const keyOf = (n: RenderNode) => (n.isLeaf && !n.collapsed ? 'leaf:' + n.name : 'clade:' + n.key);
const styleKey = (n: RenderNode) => (n.isLeaf && !n.collapsed ? n.name! : n.key!);

export function TreeView({ s, version, reload, onCompare }: { s: Summary; version: number; reload: () => Promise<void>; onCompare: () => void }) {
  const toast = useToast();
  const dialog = useDialog();
  const ctx = useContextMenu();
  const [r, setR] = useState<R | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [sel, setSel] = useState<string[]>([]);
  const [view, setView] = useState<View>({ scale: 1, tx: 20, ty: 20 });
  const [inspW, setInspW] = usePref('inspectorW', 280);
  const [showInsp, setShowInsp] = usePref('showInspector', true);
  const [query, setQuery] = useState('');
  const [matchIdx, setMatchIdx] = useState(0);
  const [showExport, setShowExport] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const svgHost = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const fitted = useRef('');
  const userMoved = useRef(false);
  const focusedOnce = useRef(false);
  const drag = useRef<{ x: number; y: number; tx: number; ty: number; moved: boolean } | null>(null);
  const hasTree = s.trees.length > 0;
  const tree = s.trees.find((t) => t.id === s.activeTreeId);

  useEffect(() => {
    if (!hasTree) return;
    let alive = true;
    const sig = `${s.activeTreeId}|${s.style.layout}`;
    api
      .render(s.id, null, true)
      .then((x) => {
        if (!alive) return;
        setR({ ...x, sig });
        setErr(null);
      })
      .catch((e) => alive && setErr(e.message));
    return () => {
      alive = false;
    };
  }, [s.id, version, hasTree, s.activeTreeId, s.style.layout]);

  const nodesByKey = useMemo(() => new Map((r?.nodes ?? []).map((n) => [keyOf(n), n])), [r]);
  const selNodes = useMemo(() => sel.map((k) => nodesByKey.get(k)).filter((n): n is RenderNode => !!n), [sel, nodesByKey]);
  const primary = selNodes[selNodes.length - 1] ?? null;

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!r || !q) return [] as RenderNode[];
    return r.nodes.filter((n) => n.isLeaf && !n.collapsed && (n.label.toLowerCase().includes(q) || (n.name ?? '').toLowerCase().includes(q)));
  }, [r, query]);

  // 高亮：选中 + 搜索结果
  useLayoutEffect(() => {
    const host = svgHost.current;
    if (!host || !r) return;
    const ids = new Set<number>();
    for (const sn of selNodes) {
      if (sn.isRoot) r.nodes.forEach((n) => ids.add(n.id));
      else for (const n of r.nodes) if (n.start >= sn.start && n.end <= sn.end && !n.isRoot) ids.add(n.id);
    }
    const mains = new Set(selNodes.map((n) => n.id));
    const m = new Set(matches.map((x) => x.id));
    host.querySelectorAll<SVGElement>('[data-id]').forEach((el) => {
      const id = Number(el.dataset.id);
      el.classList.toggle('sel', ids.has(id));
      el.classList.toggle('sel-main', mains.has(id));
      if (el.classList.contains('ps-label')) el.classList.toggle('match', m.has(id));
    });
  }, [r, selNodes, matches]);

  const fontSize = s.style.fontSize;
  const fit = useCallback(() => {
    const el = stage.current;
    if (!el || !r) return;
    const W = el.clientWidth - 48;
    const H = el.clientHeight - 48;
    if (W <= 0 || H <= 0) return;
    let sc = Math.min(2.5, Math.max(0.05, Math.min(W / r.width, H / r.height)));
    if (sc * fontSize < 7) sc = Math.max(0.05, Math.min(1.2, W / r.width));
    setView({ scale: sc, tx: (el.clientWidth - r.width * sc) / 2, ty: Math.max(24, (el.clientHeight - r.height * sc) / 2) });
  }, [r, fontSize]);
  useLayoutEffect(() => {
    if (r && fitted.current !== r.sig) {
      fitted.current = r.sig;
      userMoved.current = false;
      fit();
    }
  }, [r, fit]);
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() => !userMoved.current && fit());
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);

  const zoomAt = (f: number, mx?: number, my?: number) => {
    const el = stage.current;
    if (!el) return;
    userMoved.current = true;
    const cx = mx ?? el.clientWidth / 2;
    const cy = my ?? el.clientHeight / 2;
    setView((v) => {
      const scale = Math.min(8, Math.max(0.05, v.scale * f));
      const k = scale / v.scale;
      return { scale, tx: cx - (cx - v.tx) * k, ty: cy - (cy - v.ty) * k };
    });
  };
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      userMoved.current = true;
      const rect = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * 0.01), e.clientX - rect.left, e.clientY - rect.top);
      else setView((v) => ({ ...v, tx: v.tx - e.deltaX, ty: v.ty - e.deltaY }));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [hasTree]);

  const run = async (cmds: StyleCommand[]) => {
    try {
      await api.style(s.id, cmds);
      await reload();
    } catch (e) {
      toast.error(e);
    }
  };

  const focusMatch = (k: number) => {
    if (!matches.length) return;
    const i = ((k % matches.length) + matches.length) % matches.length;
    setMatchIdx(i);
    const el = svgHost.current?.querySelector<SVGElement>(`.ps-label[data-id="${matches[i].id}"]`);
    const st = stage.current;
    if (!el || !st) return;
    const b = el.getBoundingClientRect();
    const sr = st.getBoundingClientRect();
    userMoved.current = true;
    setView((v) => ({ ...v, tx: v.tx + (sr.left + sr.width / 2 - (b.left + b.width / 2)), ty: v.ty + (sr.top + sr.height / 2 - (b.top + b.height / 2)) }));
  };

  const mrcaOf = (nodes: RenderNode[]): RenderNode | null => {
    if (!r || !nodes.length) return null;
    const lo = Math.min(...nodes.map((m) => m.start));
    const hi = Math.max(...nodes.map((m) => m.end));
    let best = r.nodes.find((n) => n.isRoot)!;
    for (const n of r.nodes) if (n.start <= lo && n.end >= hi && n.end - n.start < best.end - best.start) best = n;
    return best;
  };

  const rename = async (n: RenderNode) => {
    if (!n.name) return;
    const v = await dialog.ask({ title: '显示名称', message: n.label !== n.name ? `原名：${n.name}` : undefined, input: n.label, okText: '保存' });
    if (v !== null) run([{ op: 'setLabel', name: n.name, label: v }]);
  };
  const cladeLabel = async (n: RenderNode) => {
    const cur = s.style.cladeLabels[n.key!] ?? '';
    const v = await dialog.ask({ title: '分组标签', input: cur, okText: '保存', allowEmpty: true });
    if (v !== null) run([{ op: 'setCladeLabel', key: n.key!, text: v.trim() || null }]);
  };

  const multiMenu = (): MenuItem[] => {
    const leaves = selNodes.filter((x) => x.isLeaf && !x.collapsed);
    return [
      { label: `已选 ${selNodes.length} 项`, disabled: true },
      'sep',
      ...PALETTE.slice(0, 6).map((c, i): MenuItem => ({ label: `上色：${COLOR_NAMES[i]}`, swatch: c, onClick: () => run(selNodes.map((x) => ({ op: 'setColor', key: styleKey(x), color: c }))) })),
      { label: '清除颜色', onClick: () => run(selNodes.map((x) => ({ op: 'setColor', key: styleKey(x), color: null }))) },
      'sep',
      { label: '选中它们所在的分支', onClick: () => { const m = mrcaOf(selNodes); if (m) setSel([keyOf(m)]); } },
      { label: '以它们为外类群定根', disabled: !leaves.length, onClick: () => setOutgroup(selNodes) },
      { label: '复制名称', disabled: !leaves.length, onClick: () => copyText(leaves.map((x) => x.name).join('\n')) },
    ];
  };

  const setOutgroup = (nodes: RenderNode[]) => {
    if (!r) return;
    const taxa = [...new Set(nodes.flatMap((n) => r.leafOrder.slice(n.start, n.end + 1)))];
    const m = mrcaOf(nodes);
    if (nodes.length > 1 && m && m.end - m.start + 1 !== taxa.length) {
      toast.error('所选物种不构成单系分支');
      return;
    }
    run([{ op: 'setRoot', root: { mode: 'outgroup', taxa } }]);
  };

  useEffect(
    () =>
      registerCommands({
        exportFigure: hasTree ? () => setShowExport(true) : undefined,
        find: hasTree ? () => searchRef.current?.focus() : undefined,
        fit: hasTree ? () => { userMoved.current = false; fit(); } : undefined,
        zoomIn: hasTree ? () => zoomAt(1.25) : undefined,
        zoomOut: hasTree ? () => zoomAt(0.8) : undefined,
        layoutRect: hasTree ? () => run([{ op: 'setOption', key: 'layout', value: 'rectangular' }]) : undefined,
        layoutCircular: hasTree ? () => run([{ op: 'setOption', key: 'layout', value: 'circular' }]) : undefined,
        toggleInspector: () => setShowInsp(!showInsp),
      }),
    [hasTree, fit, showInsp, s.id],
  );

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.modal-back')) {
        setSel([]);
        setQuery('');
      }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  if (!hasTree) {
    return (
      <div className="view-empty">
        <Icon name="tree" size={32} />
        <div className="view-empty-title">无树</div>
        <div className="row gap">
          <Button onClick={() => runCommand('build')} disabled={!s.alignment || s.alignment.stale}>
            建树…
          </Button>
          <Button onClick={() => runCommand('importTree')}>导入树…</Button>
        </div>
      </div>
    );
  }

  const nodeAt = (target: EventTarget | null): RenderNode | undefined => {
    const t = (target as Element | null)?.closest?.('[data-id]') as HTMLElement | SVGElement | null;
    if (!t || !r) return undefined;
    return r.nodes.find((x) => x.id === Number(t.dataset.id));
  };

  return (
    <div className="tree-view">
      <div className="subbar">
        <div className="tree-tabs" role="tablist">
          {s.trees.map((t) => (
            <button
              key={t.id}
              role="tab"
              className={`tree-tab${t.id === s.activeTreeId ? ' on' : ''}`}
              title={`${t.name}${t.stale ? '（基于旧比对）' : ''}`}
              onClick={async () => {
                if (t.id === s.activeTreeId) return;
                await api.setActiveTree(s.id, t.id);
                setSel([]);
                await reload();
              }}
              onContextMenu={(e) =>
                ctx.open(e, [
                  {
                    label: '重命名…',
                    onClick: async () => {
                      const n = await dialog.ask({ title: '重命名树', input: t.name, okText: '保存' });
                      if (n) await api.renameTree(s.id, t.id, n).then(reload, toast.error);
                    },
                  },
                  { label: '与其他树比较', disabled: s.trees.length < 2, onClick: onCompare },
                  'sep',
                  {
                    label: '删除',
                    danger: true,
                    onClick: async () => {
                      if (!(await dialog.ask({ title: '删除树', message: `删除“${t.name}”？此操作不能撤销。`, danger: true, okText: '删除' }))) return;
                      await api.deleteTree(s.id, t.id).then(reload, toast.error);
                    },
                  },
                ])
              }
            >
              {t.name}
              {t.stale && <span className="tree-tab-warn" />}
            </button>
          ))}
          {s.trees.length > 1 && (
            <button className="tree-tab tree-tab-action" onClick={onCompare} title="两棵树并排比较">
              <Icon name="compare" size={14} /> 比较
            </button>
          )}
        </div>
        <span className="spacer" />
        <div className="seg">
          <button className={s.style.layout === 'rectangular' ? 'on' : ''} onClick={() => runCommand('layoutRect')} title="矩形布局">矩形</button>
          <button className={s.style.layout === 'circular' ? 'on' : ''} onClick={() => runCommand('layoutCircular')} title="圆形布局">圆形</button>
        </div>
        <div className="seg">
          <button onClick={() => zoomAt(0.8)} title="缩小" aria-label="缩小"><Icon name="minus" size={14} /></button>
          <button className="zoom-pct" onClick={() => runCommand('fit')} title="适合窗口">{Math.round(view.scale * 100)}%</button>
          <button onClick={() => zoomAt(1.25)} title="放大" aria-label="放大"><Icon name="plus" size={14} /></button>
        </div>
        <div className="input-icon search">
          <Icon name="search" size={14} />
          <input
            ref={searchRef}
            className="input input-small"
            placeholder="查找物种"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setMatchIdx(0);
              focusedOnce.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                focusMatch(!focusedOnce.current ? 0 : e.shiftKey ? matchIdx - 1 : matchIdx + 1);
                focusedOnce.current = true;
              }
              if (e.key === 'Escape') {
                setQuery('');
                (e.target as HTMLInputElement).blur();
              }
            }}
            aria-label="查找物种"
          />
          {query && <span className="search-count">{matches.length ? `${matchIdx + 1}/${matches.length}` : '0'}</span>}
        </div>
        {query && matches.length > 0 && (
          <Button small onClick={() => setSel(matches.map(keyOf))}>
            全选
          </Button>
        )}
        <button className={`icon-btn${showInsp ? ' on' : ''}`} onClick={() => setShowInsp(!showInsp)} title="显示/隐藏属性面板" aria-label="属性面板">
          <Icon name="panel" />
        </button>
      </div>
      {r && (r.warnings.length > 0 || tree?.stale) && (
        <div className="view-banner warn">
          <Icon name="warn" size={14} />
          <span>{[tree?.stale ? '此树基于旧比对。' : '', ...r.warnings].filter(Boolean).join(' ')}</span>
        </div>
      )}
      <div className="tree-body">
        <div
          ref={stage}
          className="stage"
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            drag.current = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty, moved: false };
          }}
          onMouseMove={(e) => {
            const d = drag.current;
            if (!d) return;
            const dx = e.clientX - d.x;
            const dy = e.clientY - d.y;
            if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
            if (d.moved) {
              userMoved.current = true;
              setView((v) => ({ ...v, tx: d.tx + dx, ty: d.ty + dy }));
            }
          }}
          onMouseUp={(e) => {
            const d = drag.current;
            drag.current = null;
            if (d?.moved || !r) return;
            const n = nodeAt(e.target);
            if (!n) {
              if (!e.metaKey && !e.ctrlKey && !e.shiftKey) setSel([]);
              return;
            }
            const k = keyOf(n);
            if (e.metaKey || e.ctrlKey || e.shiftKey) setSel(sel.includes(k) ? sel.filter((x) => x !== k) : [...sel, k]);
            else setSel([k]);
          }}
          onMouseLeave={() => (drag.current = null)}
          onDoubleClick={(e) => {
            const n = nodeAt(e.target);
            if (n?.isLeaf && n.name) rename(n);
            else if (n && !n.isRoot && !n.isLeaf) run([{ op: 'setCollapsed', key: n.key!, value: true }]);
          }}
          onContextMenu={(e) => {
            const n = nodeAt(e.target);
            if (!n) {
              ctx.open(e, [
                { label: '适合窗口', shortcut: 'mod+0', onClick: () => runCommand('fit') },
                { label: '矩形布局', checked: s.style.layout === 'rectangular', onClick: () => runCommand('layoutRect') },
                { label: '圆形布局', checked: s.style.layout === 'circular', onClick: () => runCommand('layoutCircular') },
                'sep',
                { label: '导出图片…', shortcut: 'mod+e', onClick: () => setShowExport(true) },
              ]);
              return;
            }
            const k = keyOf(n);
            // 在已选分支内部右键：保留分支选择
            const owner = !sel.includes(k) && n.isLeaf ? selNodes.find((x) => !x.isLeaf && n.start >= x.start && n.end <= x.end) : undefined;
            if (owner) {
              ctx.open(e, selNodes.length > 1 ? multiMenu() : nodeMenuSingle(owner));
              return;
            }
            if (!sel.includes(k)) setSel([k]);
            const multi = sel.includes(k) && sel.length > 1;
            ctx.open(e, multi ? multiMenu() : nodeMenuSingle(n));
          }}
        >
          {err && <div className="stage-msg"><Notice kind="warn">{err}</Notice></div>}
          {r && <div ref={svgHost} className="svg-host" style={{ transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})` }} dangerouslySetInnerHTML={{ __html: r.svg }} />}
        </div>
        {showInsp && (
          <>
            <Splitter value={inspW} onChange={setInspW} min={230} max={460} side="right" reset={280} />
            <aside className="inspector" style={{ width: inspW }}>
              {selNodes.length > 1 ? (
                <MultiPanel nodes={selNodes} style={s.style} run={run} onMrca={() => { const m = mrcaOf(selNodes); if (m) setSel([keyOf(m)]); }} onOutgroup={() => setOutgroup(selNodes)} onClear={() => setSel([])} />
              ) : primary && r ? (
                <SelectionPanel key={keyOf(primary)} r={r} n={primary} style={s.style} run={run} onClose={() => setSel([])} onOutgroup={() => setOutgroup([primary])} />
              ) : null}
              <AnnotationSection s={s} run={run} reload={reload} r={r} />
              <DisplayPanel style={s.style} run={run} rootNote={r?.rootNote ?? ''} tree={tree} taxa={r?.leafOrder ?? []} onSupportSet={(setId) => tree && api.setTreeSupport(s.id, tree.id, setId).then(reload, toast.error)} />
            </aside>
          </>
        )}
      </div>
      {showExport && <ExportDialog projectId={s.id} name={safeFileName(`${s.name}_${tree?.name ?? '树'}`)} fontSize={s.style.fontSize} onClose={() => setShowExport(false)} />}
      {ctx.node}
      {dialog.node}
    </div>
  );

  function nodeMenuSingle(n: RenderNode): MenuItem[] {
    const leaf = n.isLeaf && !n.collapsed;
    const items: MenuItem[] = [];
    if (leaf) {
      items.push({ label: '重命名…', onClick: () => rename(n) });
      if (n.label !== n.name) items.push({ label: '恢复原名', onClick: () => run([{ op: 'setLabel', name: n.name!, label: null }]) });
      items.push({ label: '复制名称', onClick: () => copyText(n.name!) });
    } else {
      if (!n.isRoot) items.push({ label: n.collapsed ? '展开' : '折叠', onClick: () => run([{ op: 'setCollapsed', key: n.key!, value: !n.collapsed }]) });
      items.push({ label: '翻转子分支', onClick: () => run([{ op: 'flip', key: n.key! }]) });
      if (!n.isRoot) items.push({ label: s.style.cladeLabels[n.key!] ? '编辑分组标签…' : '添加分组标签…', onClick: () => cladeLabel(n) });
      items.push({ label: '复制所含物种名', onClick: () => copyText(r!.leafOrder.slice(n.start, n.end + 1).join('\n')) });
    }
    items.push('sep');
    items.push(...PALETTE.slice(0, 6).map((c, i): MenuItem => ({ label: `上色：${COLOR_NAMES[i]}`, swatch: c, checked: s.style.colors[styleKey(n)] === c, onClick: () => run([{ op: 'setColor', key: styleKey(n), color: c }]) })));
    if (s.style.colors[styleKey(n)]) items.push({ label: '清除颜色', onClick: () => run([{ op: 'setColor', key: styleKey(n), color: null }]) });
    if (!n.isRoot) {
      items.push('sep');
      items.push({ label: leaf ? '以此物种为外类群定根' : '以此分支为外类群定根', onClick: () => setOutgroup([n]) });
    }
    return items;
  }
}

const COLOR_NAMES = ['橙', '天蓝', '绿', '朱红', '深蓝', '紫', '黄', '黑'];

// ---------------- 属性面板 ----------------

function Section({ title, children, defaultOpen = true }: { title: string; children: React.ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = usePref('sec:' + title, defaultOpen);
  return (
    <div className="insp-section">
      <button className="insp-head" onClick={() => setOpen(!open)}>
        <Icon name={open ? 'chevronDown' : 'chevron'} size={12} />
        {title}
      </button>
      {open && <div className="insp-body">{children}</div>}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="prop-row">
      <div className="prop-label">{label}</div>
      <div className="prop-value">{children}</div>
    </div>
  );
}

function ColorPicker({ value, onPick }: { value?: string; onPick: (c: string | null) => void }) {
  return (
    <div className="swatches">
      {PALETTE.map((c, i) => (
        <button key={c} className={`swatch${value === c ? ' on' : ''}`} style={{ background: c }} title={COLOR_NAMES[i]} aria-label={`颜色 ${COLOR_NAMES[i]}`} onClick={() => onPick(c)} />
      ))}
      <label className="swatch swatch-custom" title="自定义颜色">
        <input type="color" value={value ?? '#2563EB'} onChange={(e) => onPick(e.target.value)} />
        <Icon name="plus" size={10} />
      </label>
      {value && (
        <button className="link small" onClick={() => onPick(null)}>
          清除
        </button>
      )}
    </div>
  );
}

function SelectionPanel({ r, n, style, run, onClose, onOutgroup }: { r: Rendered; n: RenderNode; style: TreeStyle; run: (c: StyleCommand[]) => Promise<void>; onClose: () => void; onOutgroup: () => void }) {
  const leaf = n.isLeaf && !n.collapsed;
  const names = r.leafOrder.slice(n.start, n.end + 1);
  const key = styleKey(n);
  const [label, setLabel] = useState(leaf ? n.label : style.cladeLabels[key] ?? '');
  return (
    <div className="insp-section insp-selection">
      <div className="insp-sel-head">
        <span className="insp-sel-title" title={leaf ? n.label : undefined}>{leaf ? n.label : n.isRoot ? '根' : `分支 · ${names.length} 个物种`}</span>
        <button className="icon-btn" onClick={onClose} aria-label="取消选择" title="取消选择（Esc）">
          <Icon name="close" size={12} />
        </button>
      </div>
      <div className="insp-body">
        {leaf && n.label !== n.name && <Row label="原始名称"><span className="selectable">{n.name}</span></Row>}
        {!leaf && n.support !== undefined && <Row label="支持度">{n.support}</Row>}
        {n.length !== undefined && <Row label="分支长度">{Number(n.length.toPrecision(4))}</Row>}
        {n.meta &&
          Object.entries(n.meta)
            .slice(0, 12)
            .map(([k, v]) => (
              <Row key={k} label={k}>
                <span className="selectable">{v || '—'}</span>
              </Row>
            ))}
        <Row label="颜色">
          <ColorPicker value={style.colors[key]} onPick={(c) => run([{ op: 'setColor', key, color: c }])} />
        </Row>
        {leaf ? (
          <Row label="显示名称">
            <form className="row gap" onSubmit={(e) => { e.preventDefault(); run([{ op: 'setLabel', name: n.name!, label }]); }}>
              <input className="input input-small" value={label} onChange={(e) => setLabel(e.target.value)} onBlur={() => label !== n.label && run([{ op: 'setLabel', name: n.name!, label }])} maxLength={200} />
            </form>
          </Row>
        ) : (
          !n.isRoot && (
            <Row label="分组标签">
              <form onSubmit={(e) => { e.preventDefault(); run([{ op: 'setCladeLabel', key, text: label || null }]); }}>
                <input className="input input-small" placeholder="例如类群名称" value={label} onChange={(e) => setLabel(e.target.value)} onBlur={() => label !== (style.cladeLabels[key] ?? '') && run([{ op: 'setCladeLabel', key, text: label || null }])} maxLength={200} />
              </form>
            </Row>
          )
        )}
        <div className="btn-col">
          {!leaf && !n.isRoot && <Button small onClick={() => run([{ op: 'setCollapsed', key, value: !n.collapsed }])}>{n.collapsed ? '展开' : '折叠'}</Button>}
          {!n.isLeaf && <Button small onClick={() => run([{ op: 'flip', key }])}>翻转子分支</Button>}
          {!n.isRoot && <Button small onClick={onOutgroup}>设为外类群</Button>}
        </div>
      </div>
    </div>
  );
}

function MultiPanel({ nodes, style, run, onMrca, onOutgroup, onClear }: { nodes: RenderNode[]; style: TreeStyle; run: (c: StyleCommand[]) => Promise<void>; onMrca: () => void; onOutgroup: () => void; onClear: () => void }) {
  const common = nodes.every((n) => style.colors[styleKey(n)] === style.colors[styleKey(nodes[0])]) ? style.colors[styleKey(nodes[0])] : undefined;
  return (
    <div className="insp-section insp-selection">
      <div className="insp-sel-head">
        <span className="insp-sel-title">已选 {nodes.length} 项</span>
        <button className="icon-btn" onClick={onClear} aria-label="取消选择">
          <Icon name="close" size={12} />
        </button>
      </div>
      <div className="insp-body">
        <Row label="颜色">
          <ColorPicker value={common} onPick={(c) => run(nodes.map((n) => ({ op: 'setColor', key: styleKey(n), color: c })))} />
        </Row>
        <div className="btn-col">
          <Button small onClick={onMrca}>选中它们所在的分支</Button>
          <Button small onClick={onOutgroup}>设为外类群</Button>
        </div>
      </div>
    </div>
  );
}

function Slider({ value, min, max, step, onCommit, unit }: { value: number; min: number; max: number; step: number; onCommit: (v: number) => void; unit?: string }) {
  const [v, setV] = useState(value);
  const t = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => setV(value), [value]);
  return (
    <div className="slider">
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={v}
        onChange={(e) => {
          const x = Number(e.target.value);
          setV(x);
          if (t.current) clearTimeout(t.current);
          t.current = setTimeout(() => onCommit(x), 200);
        }}
      />
      <span className="slider-val">
        {v}
        {unit}
      </span>
    </div>
  );
}

function DisplayPanel({ style, run, rootNote, tree, taxa, onSupportSet }: { style: TreeStyle; run: (c: StyleCommand[]) => Promise<void>; rootNote: string; tree?: Summary['trees'][number]; taxa: string[]; onSupportSet: (setId: string) => void }) {
  const set = (key: any, value: unknown) => run([{ op: 'setOption', key, value }]);
  const [pickOut, setPickOut] = useState(false);
  const outVal = style.root.mode === 'outgroup' && style.root.taxa.length === 1 ? style.root.taxa[0] : '';
  const dialog = useDialog();
  return (
    <>
      {tree && (
        <Section title="树">
          <Row label="名称">{tree.name}</Row>
          {tree.params?.method && <Row label="方法">{tree.params.method === 'iqtree' ? '最大似然（IQ-TREE）' : '邻接法（NJ）'}</Row>}
          {tree.bestModel && <Row label="模型">{tree.bestModel}</Row>}
          {tree.logLikelihood !== undefined && <Row label="对数似然">{tree.logLikelihood.toFixed(2)}</Row>}
          <Row label="物种数">{tree.nTaxa}</Row>
          {tree.nSites ? <Row label="位点数">{tree.nSites}</Row> : null}
        </Section>
      )}
      <Section title="布局">
        <Row label="形状">
          <div className="seg">
            <button className={style.layout === 'rectangular' ? 'on' : ''} onClick={() => set('layout', 'rectangular')}>矩形</button>
            <button className={style.layout === 'circular' ? 'on' : ''} onClick={() => set('layout', 'circular')}>圆形</button>
          </div>
        </Row>
        <Row label="分支长度">
          <div className="seg">
            <button className={style.branchLengths === 'scaled' ? 'on' : ''} onClick={() => set('branchLengths', 'scaled')}>按比例</button>
            <button className={style.branchLengths === 'cladogram' ? 'on' : ''} onClick={() => set('branchLengths', 'cladogram')}>等长</button>
          </div>
        </Row>
        <Row label="排序">
          <select className="input input-small" value={style.ladderize} onChange={(e) => set('ladderize', e.target.value)}>
            <option value="down">大分支在上</option>
            <option value="up">大分支在下</option>
            <option value="none">原始顺序</option>
          </select>
        </Row>
      </Section>
      <Section title="根">
        <Row label="定根">
          <select
            className="input input-small"
            value={pickOut ? 'outgroup' : style.root.mode}
            onChange={(e) => {
              const v = e.target.value;
              if (v === 'outgroup') setPickOut(true);
              else {
                setPickOut(false);
                run([{ op: 'setRoot', root: { mode: v as 'midpoint' | 'asis' } }]);
              }
            }}
          >
            <option value="midpoint">中点</option>
            <option value="outgroup">外类群</option>
            <option value="asis">原样</option>
          </select>
        </Row>
        {(pickOut || style.root.mode === 'outgroup') && (
          <Row label="外类群">
            <select
              className="input input-small"
              value={outVal}
              onChange={(e) => {
                if (!e.target.value) return;
                setPickOut(false);
                run([{ op: 'setRoot', root: { mode: 'outgroup', taxa: [e.target.value] } }]);
              }}
            >
              <option value="">{style.root.mode === 'outgroup' && !outVal ? `${style.root.taxa.length} 个物种` : '选择物种…'}</option>
              {[...taxa].sort((a, b) => (style.labels[a] ?? a).localeCompare(style.labels[b] ?? b)).map((t) => (
                <option key={t} value={t}>{style.labels[t] ?? t}</option>
              ))}
            </select>
          </Row>
        )}
        {(pickOut || style.root.mode === 'outgroup') && <div className="muted small prop-note">{pickOut && style.root.mode !== 'outgroup' ? '外类群是与其他物种亲缘最远的物种。多个物种：在树上按住 ⌘ 或 Ctrl 选中，右键“以它们为外类群定根”。' : rootNote}</div>}
      </Section>
      <Section title="标注">
        <label className="check">
          <input type="checkbox" checked={style.showSupport} onChange={(e) => set('showSupport', e.target.checked)} /> 支持度
        </label>
        {style.showSupport && tree && (tree.supportSets?.length ?? 0) > 1 && (
          <Row label="显示">
            <select className="input input-small" value={tree.supportChoice ?? ''} onChange={(e) => onSupportSet(e.target.value)}>
              {tree.supportSets.map((x) => (
                <option key={x.id} value={x.id}>{x.name}</option>
              ))}
            </select>
          </Row>
        )}
        {style.showSupport && (
          <Row label="最低显示">
            <Slider value={style.supportThreshold} min={0} max={100} step={5} onCommit={(v) => set('supportThreshold', v)} />
          </Row>
        )}
        <label className="check">
          <input type="checkbox" checked={style.showBranchLengths} onChange={(e) => set('showBranchLengths', e.target.checked)} /> 分支长度数值
        </label>
        <label className="check">
          <input type="checkbox" checked={style.showScale} onChange={(e) => set('showScale', e.target.checked)} /> 标尺
        </label>
        <label className="check">
          <input type="checkbox" checked={style.italic} onChange={(e) => set('italic', e.target.checked)} /> 物种名斜体
        </label>
        <Row label="名称长度">
          <select className="input input-small" title="物种名最长显示的字符数，超出部分以“…”代替；完整名称在选中后显示" value={style.maxLabelLength} onChange={(e) => set('maxLabelLength', Number(e.target.value))}>
            {[...new Set([30, 40, 60, 80, 120, 200, style.maxLabelLength])]
              .filter((n) => n > 0)
              .sort((a, b) => a - b)
              .map((n) => (
                <option key={n} value={n}>最多 {n} 字</option>
              ))}
            <option value={0}>不限</option>
          </select>
        </Row>
      </Section>
      <Section title="尺寸">
        <Row label="字号"><Slider value={style.fontSize} min={6} max={32} step={1} unit="px" onCommit={(v) => set('fontSize', v)} /></Row>
        <Row label="线宽"><Slider value={style.lineWidth} min={0.5} max={6} step={0.25} unit="px" onCommit={(v) => set('lineWidth', v)} /></Row>
        <Row label={style.layout === 'circular' ? '半径' : '宽度'}><Slider value={style.width} min={150} max={2000} step={10} unit="px" onCommit={(v) => set('width', v)} /></Row>
        <Row label="行距"><Slider value={style.rowHeight} min={8} max={60} step={1} unit="px" onCommit={(v) => set('rowHeight', v)} /></Row>
      </Section>
      <div className="insp-actions">
        <button className="link small" onClick={async () => (await dialog.ask({ title: '清除所有颜色？', okText: '清除' })) && run([{ op: 'clearColors' }])}>清除所有颜色</button>
        <button className="link small" onClick={async () => (await dialog.ask({ title: '恢复默认样式？', okText: '恢复' })) && run([{ op: 'reset' }])}>恢复默认样式</button>
      </div>
      {dialog.node}
    </>
  );
}

// ---------------- 注释表 ----------------

function AnnotationSection({ s, run, reload, r }: { s: Summary; run: (c: StyleCommand[]) => Promise<void>; reload: () => Promise<void>; r: Rendered | null }) {
  const toast = useToast();
  const dialog = useDialog();
  const fileRef = useRef<HTMLInputElement>(null);
  const md = s.metadata;
  const st = s.style;
  const [showMiss, setShowMiss] = useState(false);
  // 当前上色列的分类和颜色（从渲染后的图例推不出来，这里按同样规则在前端重算一份用于编辑）
  const [cats, setCats] = useState<{ value: string; color: string }[]>([]);
  useEffect(() => {
    if (!md || !st.colorBy) {
      setCats([]);
      return;
    }
    fetch(`/api/projects/${s.id}/metadata/categories?column=${encodeURIComponent(st.colorBy.column)}`)
      .then((x) => (x.ok ? x.json() : []))
      .then(setCats)
      .catch(() => setCats([]));
  }, [s.id, s.rev, md?.sourceName, st.colorBy?.column]);
  void r;
  const renameColumn = async (c: string) => {
    const v = await dialog.ask({ title: '列的显示标题', message: `原列名：${c}。用于色带表头和图例，留空恢复原列名。`, input: columnTitle(st, c), okText: '保存', allowEmpty: true });
    if (v === null) return;
    await run([{ op: 'setColumnTitle', column: c, title: v.trim() || null }]);
  };
  return (
    <Section title="注释">
      <input
        ref={fileRef}
        type="file"
        accept=".csv,.tsv,.txt"
        hidden
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          try {
            const res = await api.importMetadata(s.id, await f.text(), f.name);
            toast.ok(`匹配 ${res.matched} / ${res.total} 个物种`);
            if (!s.style.colorBy && res.columns.length) await api.style(s.id, [{ op: 'setColorBy', column: res.columns[0], target: 'both' }]);
            await reload();
          } catch (err) {
            toast.error(err);
          }
        }}
      />
      {!md ? (
        <Button small icon="import" onClick={() => fileRef.current?.click()} title="CSV / TSV：第一列物种名，其余列为属性">
          导入表格…
        </Button>
      ) : (
        <>
          <Row label="表格">
            <span className="ellipsis" title={md.sourceName}>
              {md.sourceName}
            </span>
          </Row>
          <Row label="匹配">
            <span className={md.matched < md.total ? 'warn' : ''}>
              {md.matched} / {md.total}
            </span>
            {md.unmatchedTaxa.length > 0 && (
              <button className="link small" style={{ marginLeft: 8 }} onClick={() => setShowMiss(!showMiss)}>
                {showMiss ? '收起' : '未匹配'}
              </button>
            )}
          </Row>
          {showMiss && <div className="miss-list">{md.unmatchedTaxa.join('\n')}</div>}
          <Row label="颜色">
            <select
              className="input input-small"
              value={st.colorBy?.column ?? ''}
              onChange={(e) => run([{ op: 'setColorBy', column: e.target.value || null, target: st.colorBy?.target ?? 'both' }])}
            >
              <option value="">无</option>
              {md.columns.map((c) => (
                <option key={c} value={c}>
                  {columnTitle(st, c)}
                </option>
              ))}
            </select>
          </Row>
          {st.colorBy && (
            <label className="check">
              <input type="checkbox" checked={st.colorBy.target === 'both'} onChange={(e) => run([{ op: 'setColorBy', column: st.colorBy!.column, target: e.target.checked ? 'both' : 'label' }])} /> 分支同色
            </label>
          )}
          {st.colorBy && (
            <Row label="配色">
              <select
                className="input input-small"
                value={st.columnKinds?.[st.colorBy.column] ?? 'auto'}
                onChange={(e) => run([{ op: 'setColumnKind', column: st.colorBy!.column, kind: e.target.value as 'auto' | 'categorical' | 'numeric' }])}
              >
                <option value="auto">自动</option>
                <option value="categorical">分类</option>
                <option value="numeric">渐变（数值）</option>
              </select>
            </Row>
          )}
          {cats.length > 0 && (
            <div className="cat-list">
              {cats.slice(0, 40).map((c) => (
                <label key={c.value} className="cat-item" title="点击修改颜色">
                  <span className="cat-swatch" style={{ background: c.color }}>
                    <input type="color" value={c.color} onChange={(e) => run([{ op: 'setValueColor', column: st.colorBy!.column, value: c.value, color: e.target.value }])} />
                  </span>
                  <span className="ellipsis">{c.value}</span>
                </label>
              ))}
            </div>
          )}
          <Row label="色带">
            <div className="strip-list">
              {md.columns.map((c) => (
                <div key={c} className="strip-item">
                  <label className="check" onDoubleClick={(e) => (e.preventDefault(), renameColumn(c))}>
                    <input type="checkbox" checked={st.strips.includes(c)} onChange={(e) => run([{ op: 'setStrips', columns: e.target.checked ? [...st.strips, c] : st.strips.filter((x) => x !== c) }])} />{' '}
                    <span className="ellipsis" title={st.columnTitles?.[c] ? `原列名：${c}` : c}>{columnTitle(st, c)}</span>
                  </label>
                  <button className="icon-btn strip-edit" title="修改显示标题（色带表头和图例）" aria-label={`修改“${c}”的显示标题`} onClick={() => renameColumn(c)}>
                    <Icon name="edit" size={12} />
                  </button>
                </div>
              ))}
            </div>
          </Row>
          <label className="check">
            <input type="checkbox" checked={st.legend} onChange={(e) => run([{ op: 'setOption', key: 'legend', value: e.target.checked }])} /> 图例
          </label>
          <div className="row gap">
            <Button small onClick={() => fileRef.current?.click()}>
              替换…
            </Button>
            <Button
              small
              kind="ghost"
              onClick={async () => {
                if (!(await dialog.ask({ title: '移除注释表？', danger: true, okText: '移除' }))) return;
                await api.removeMetadata(s.id);
                await reload();
              }}
            >
              移除
            </Button>
          </div>
        </>
      )}
      {dialog.node}
    </Section>
  );
}

// ---------------- 导出 ----------------

const PRESETS = [
  { key: 'orig', label: '原始大小', mm: 0 },
  { key: 'single', label: '单栏 85 mm', mm: 85 },
  { key: 'onehalf', label: '1.5 栏 120 mm', mm: 120 },
  { key: 'double', label: '双栏 175 mm', mm: 175 },
  { key: 'custom', label: '自定义宽度', mm: -1 },
];

function ExportDialog({ projectId, name, fontSize, onClose }: { projectId: string; name: string; fontSize: number; onClose: () => void }) {
  const save = useSaver();
  const toast = useToast();
  const [fmt, setFmt] = usePref<'svg' | 'png'>('exp:fmt', 'svg');
  const [preset, setPreset] = usePref('exp:preset', 'orig');
  const [custom, setCustom] = usePref('exp:custom', 100);
  const [dpi, setDpi] = usePref('exp:dpi', 300);
  const [fileName, setFileName] = useState(name);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    api.render(projectId, null, false).then((x) => setSize({ w: x.width, h: x.height })).catch((e) => toast.error(e));
  }, [projectId]);
  const p = PRESETS.find((x) => x.key === preset) ?? PRESETS[0];
  const pxToMm = 25.4 / 96;
  const mmW = size ? (p.mm === 0 ? size.w * pxToMm : p.mm === -1 ? custom : p.mm) : 0;
  const mmH = size ? (mmW * size.h) / size.w : 0;
  const pt = size ? fontSize * 0.75 * (mmW / (size.w * pxToMm)) : 0;
  const pxW = Math.round((mmW / 25.4) * dpi);
  const pxH = Math.round((mmH / 25.4) * dpi);
  const doExport = async () => {
    const x = await api.render(projectId, null, false);
    const base = safeFileName(fileName);
    if (fmt === 'svg') {
      let svg = x.svg;
      if (p.mm !== 0) svg = svg.replace(/^<svg([^>]*?) width="[\d.]+" height="[\d.]+"/, `<svg$1 width="${mmW.toFixed(1)}mm" height="${mmH.toFixed(1)}mm"`);
      await save(`${base}.svg`, svg, 'image/svg+xml');
    } else {
      await save(`${base}.png`, await svgToPng(x.svg, x.width, x.height, pxW / x.width, dpi), 'image/png');
    }
    onClose();
  };
  return (
    <Modal
      title="导出图片"
      onClose={onClose}
      width={460}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button kind="primary" disabled={!size} onClick={doExport}>导出</Button>
        </>
      }
    >
      <div className="form-grid one">
        <label>
          文件名
          <input className="input" value={fileName} onChange={(e) => setFileName(e.target.value)} />
        </label>
        <label>
          格式
          <select className="input" value={fmt} onChange={(e) => setFmt(e.target.value as 'svg' | 'png')}>
            <option value="svg">SVG</option>
            <option value="png">PNG</option>
          </select>
        </label>
        <label>
          尺寸
          <select className="input" value={preset} onChange={(e) => setPreset(e.target.value)}>
            {PRESETS.map((x) => (
              <option key={x.key} value={x.key}>{x.label}</option>
            ))}
          </select>
        </label>
        {preset === 'custom' && (
          <label>
            宽度（mm）
            <input className="input" type="number" min={20} max={1000} value={custom} onChange={(e) => setCustom(Math.max(20, Math.min(1000, Number(e.target.value) || 20)))} />
          </label>
        )}
        {fmt === 'png' && (
          <label>
            分辨率
            <select className="input" value={dpi} onChange={(e) => setDpi(Number(e.target.value))}>
              <option value={150}>150 dpi</option>
              <option value={300}>300 dpi</option>
              <option value={600}>600 dpi</option>
            </select>
          </label>
        )}
      </div>
      {size && (
        <table className="kv small" style={{ marginTop: 12 }}>
          <tbody>
            <tr><th>尺寸</th><td>{mmW.toFixed(0)} × {mmH.toFixed(0)} mm{fmt === 'png' && `（${pxW} × ${pxH} 像素）`}</td></tr>
            <tr><th>字号</th><td className={pt < 6 ? 'warn' : ''}>约 {pt.toFixed(1)} pt{pt < 6 && '（< 6 pt）'}</td></tr>
          </tbody>
        </table>
      )}
    </Modal>
  );
}
