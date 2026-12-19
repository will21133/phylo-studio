import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, download, safeFileName, svgToPng, type Rendered, type RenderNode, type StyleCommand, type Summary, type TreeStyle } from './api.ts';
import { Button, Notice, useDialog, useToast } from './ui.tsx';
import { PALETTE } from '../../core/style.ts';

type View = { scale: number; tx: number; ty: number };

export function TreeEditor({ s, version, reload, goBuild }: { s: Summary; version: number; reload: () => Promise<void>; goBuild: () => void }) {
  const toast = useToast();
  const dialog = useDialog();
  const [r, setR] = useState<(Rendered & { sig: string }) | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [selKey, setSelKey] = useState<string | null>(null);
  const [view, setView] = useState<View>({ scale: 1, tx: 20, ty: 20 });
  const stage = useRef<HTMLDivElement>(null);
  const svgHost = useRef<HTMLDivElement>(null);
  const fitted = useRef<string>('');
  const drag = useRef<{ x: number; y: number; tx: number; ty: number; moved: boolean } | null>(null);

  const hasTree = s.trees.length > 0;
  const fontSize = s.style.fontSize;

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

  const keyOf = useCallback(
    (n: RenderNode) => (n.isLeaf && !n.collapsed ? 'leaf:' + n.name : 'clade:' + n.key),
    [],
  );
  const selected = useMemo(() => (r && selKey ? r.nodes.find((n) => keyOf(n) === selKey) ?? null : null), [r, selKey, keyOf]);

  // 选中高亮（只在浏览器里改样式，不需要重新计算）
  useLayoutEffect(() => {
    const host = svgHost.current;
    if (!host || !r) return;
    const ids = new Set<number>();
    if (selected) for (const n of r.nodes) if (n.start >= selected.start && n.end <= selected.end && (n.id === selected.id || !n.isRoot)) ids.add(n.id);
    if (selected?.isRoot) for (const n of r.nodes) ids.add(n.id);
    host.querySelectorAll<SVGElement>('[data-id]').forEach((el) => {
      const id = Number(el.dataset.id);
      el.classList.toggle('sel', ids.has(id));
      el.classList.toggle('sel-main', selected?.id === id);
    });
  }, [r, selected]);

  // 自动适应窗口：第一次显示、换树、换布局时
  const fit = useCallback(() => {
    const el = stage.current;
    if (!el || !r) return;
    const W = el.clientWidth - 40;
    const H = el.clientHeight - 40;
    if (W <= 0 || H <= 0) return;
    let sc = Math.min(2.5, Math.max(0.05, Math.min(W / r.width, H / r.height)));
    // 大树：整棵塞进窗口会让字小到看不清，这时按宽度铺满、从顶部开始，上下滚动查看
    if (sc * fontSize < 7) sc = Math.max(0.05, Math.min(1.2, W / r.width));
    setView({ scale: sc, tx: (el.clientWidth - r.width * sc) / 2, ty: Math.max(20, (el.clientHeight - r.height * sc) / 2) });
  }, [r, fontSize]);
  const userMoved = useRef(false);
  useLayoutEffect(() => {
    if (!r) return;
    if (fitted.current !== r.sig) {
      fitted.current = r.sig;
      userMoved.current = false;
      fit();
    }
  }, [r, fit]);
  // 窗口或面板尺寸变化时，如果用户没有手动移动过，就自动重新适应
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (!userMoved.current) fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);

  // 滚轮：双指缩放 / ⌘+滚轮 缩放；普通滚动平移
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      userMoved.current = true;
      if (e.ctrlKey || e.metaKey) {
        setView((v) => {
          const f = Math.exp(-e.deltaY * 0.01);
          const scale = Math.min(8, Math.max(0.05, v.scale * f));
          const k = scale / v.scale;
          return { scale, tx: mx - (mx - v.tx) * k, ty: my - (my - v.ty) * k };
        });
      } else {
        setView((v) => ({ ...v, tx: v.tx - e.deltaX, ty: v.ty - e.deltaY }));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [hasTree]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelKey(null);
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  const run = async (cmds: StyleCommand[]) => {
    try {
      await api.style(s.id, cmds);
      await reload();
    } catch (e) {
      toast.error(e);
    }
  };

  const zoom = (f: number) => {
    userMoved.current = true;
    const el = stage.current;
    if (!el) return;
    const mx = el.clientWidth / 2;
    const my = el.clientHeight / 2;
    setView((v) => {
      const scale = Math.min(8, Math.max(0.05, v.scale * f));
      const k = scale / v.scale;
      return { scale, tx: mx - (mx - v.tx) * k, ty: my - (my - v.ty) * k };
    });
  };

  if (!hasTree) {
    return (
      <div className="page">
        <h1>树图</h1>
        <div className="empty">
          还没有树。<Button kind="primary" onClick={goBuild}>去建树</Button>
        </div>
      </div>
    );
  }

  const tree = s.trees.find((t) => t.id === s.activeTreeId);
  const exportName = safeFileName(`${s.name}_${tree?.name ?? '树'}`);

  return (
    <div className="tree-editor">
      <div className="tree-toolbar">
        <select className="input input-small" value={s.activeTreeId ?? ''} onChange={async (e) => {
          await api.setActiveTree(s.id, e.target.value);
          setSelKey(null);
          await reload();
        }} aria-label="选择树">
          {[...s.trees].reverse().map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
        <div className="seg">
          <button className={s.style.layout === 'rectangular' ? 'on' : ''} onClick={() => run([{ op: 'setOption', key: 'layout', value: 'rectangular' }])}>矩形</button>
          <button className={s.style.layout === 'circular' ? 'on' : ''} onClick={() => run([{ op: 'setOption', key: 'layout', value: 'circular' }])}>圆形</button>
        </div>
        <div className="row gap">
          <button className="icon-btn" title="缩小" onClick={() => zoom(1 / 1.25)}>−</button>
          <button className="icon-btn" title="放大" onClick={() => zoom(1.25)}>＋</button>
          <button className="btn btn-ghost btn-small" onClick={() => {
            userMoved.current = false;
            fit();
          }}>适合窗口</button>
        </div>
        <div className="spacer" />
        <Button small onClick={async () => {
          const x = await api.render(s.id, null, false);
          download(`${exportName}.svg`, x.svg, 'image/svg+xml');
        }}>
          导出 SVG
        </Button>
        <Button small onClick={async () => {
          const x = await api.render(s.id, null, false);
          download(`${exportName}.png`, await svgToPng(x.svg, x.width, x.height, 4));
        }}>
          导出 PNG
        </Button>
      </div>
      {r && (r.warnings.length > 0 || tree?.stale) && (
        <div className="tree-warnings">
          {tree?.stale && <Notice kind="warn">这棵树是用旧的比对建的，数据已经改过了。建议重新建树。</Notice>}
          {r.warnings.map((w, i) => (
            <Notice kind="warn" key={i}>{w}</Notice>
          ))}
        </div>
      )}
      <div className="tree-body">
        <div
          ref={stage}
          className="stage"
          onMouseDown={(e) => {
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
            const t = (e.target as Element).closest('[data-id]') as HTMLElement | SVGElement | null;
            if (!t) {
              setSelKey(null);
              return;
            }
            const n = r.nodes.find((x) => x.id === Number(t.dataset.id));
            if (n) setSelKey(keyOf(n));
          }}
          onMouseLeave={() => (drag.current = null)}
          onDoubleClick={async (e) => {
            const t = (e.target as Element).closest('.ps-label') as SVGElement | null;
            if (!t || !r) return;
            const n = r.nodes.find((x) => x.id === Number(t.dataset.id));
            if (!n?.name) return;
            const v = await dialog.ask({ title: '修改显示名称', message: `原始名称：${n.name}（数据不会被修改）`, input: n.label, okText: '保存' });
            if (v !== null) run([{ op: 'setLabel', name: n.name, label: v }]);
          }}
        >
          {err && <div className="stage-msg"><Notice kind="warn">{err}</Notice></div>}
          {r && (
            <div
              ref={svgHost}
              className="svg-host"
              style={{ transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})` }}
              dangerouslySetInnerHTML={{ __html: r.svg }}
            />
          )}
          <div className="stage-hint">点击分支或名称选中 · 双击名称改名 · 拖动平移 · ⌘/Ctrl + 滚轮缩放</div>
        </div>
        <aside className="inspector">
          {selected && r ? (
            <SelectionPanel key={selKey} r={r} n={selected} style={s.style} run={run} onClose={() => setSelKey(null)} />
          ) : (
            <DisplayPanel style={s.style} run={run} rootNote={r?.rootNote ?? ''} tree={tree} />
          )}
        </aside>
      </div>
      {dialog.node}
    </div>
  );
}

function members(r: Rendered, n: RenderNode): string[] {
  return r.leafOrder.slice(n.start, n.end + 1);
}

function ColorPicker({ value, onPick }: { value?: string; onPick: (c: string | null) => void }) {
  return (
    <div className="swatches">
      {PALETTE.map((c) => (
        <button key={c} className={`swatch${value === c ? ' on' : ''}`} style={{ background: c }} title={c} aria-label={`颜色 ${c}`} onClick={() => onPick(c)} />
      ))}
      <label className="swatch swatch-custom" title="自定义颜色">
        <input type="color" value={value ?? '#2563EB'} onChange={(e) => onPick(e.target.value)} />
        ＋
      </label>
      <button className="btn btn-ghost btn-small" onClick={() => onPick(null)}>
        清除
      </button>
    </div>
  );
}

function SelectionPanel({ r, n, style, run, onClose }: { r: Rendered; n: RenderNode; style: TreeStyle; run: (c: StyleCommand[]) => Promise<void>; onClose: () => void }) {
  const isLeaf = n.isLeaf && !n.collapsed;
  const names = members(r, n);
  const key = isLeaf ? n.name! : n.key!;
  const [label, setLabel] = useState(isLeaf ? n.label : style.cladeLabels[key] ?? '');
  const ownColor = style.colors[key];
  return (
    <div className="panel">
      <div className="row between">
        <h3>{isLeaf ? n.label : n.isRoot ? '整棵树' : `${names.length} 个物种的分支`}</h3>
        <button className="icon-btn" onClick={onClose} aria-label="取消选择" title="取消选择（Esc）">✕</button>
      </div>
      {isLeaf && n.label !== n.name && <div className="muted small">原始名称：{n.name}</div>}
      {!isLeaf && n.support !== undefined && <div className="muted small">支持度：{n.support}</div>}
      {n.length !== undefined && <div className="muted small">分支长度：{Number(n.length.toPrecision(4))}</div>}

      <div className="field">
        <div className="field-label">颜色</div>
        <ColorPicker value={ownColor} onPick={(c) => run([{ op: 'setColor', key, color: c }])} />
      </div>

      {isLeaf ? (
        <div className="field">
          <div className="field-label">显示名称</div>
          <form className="row gap" onSubmit={(e) => {
            e.preventDefault();
            run([{ op: 'setLabel', name: n.name!, label }]);
          }}>
            <input className="input" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={200} />
            <button className="btn btn-secondary btn-small" type="submit">保存</button>
          </form>
          {n.label !== n.name && (
            <button className="link small" onClick={() => run([{ op: 'setLabel', name: n.name!, label: null }])}>恢复原名</button>
          )}
        </div>
      ) : (
        !n.isRoot && (
          <div className="field">
            <div className="field-label">分组标签</div>
            <form className="row gap" onSubmit={(e) => {
              e.preventDefault();
              run([{ op: 'setCladeLabel', key, text: label }]);
            }}>
              <input className="input" placeholder="例如：类群名称" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={200} />
              <button className="btn btn-secondary btn-small" type="submit">保存</button>
            </form>
          </div>
        )
      )}

      <div className="field">
        <div className="field-label">操作</div>
        <div className="col gap">
          {!isLeaf && !n.isRoot && (
            <Button small onClick={() => run([{ op: 'setCollapsed', key, value: !n.collapsed }])}>
              {n.collapsed ? '展开这个分支' : '折叠成三角形'}
            </Button>
          )}
          {!n.isLeaf && <Button small onClick={() => run([{ op: 'flip', key }])}>翻转（上下交换）</Button>}
          {!n.isRoot && (
            <Button small onClick={() => run([{ op: 'setRoot', root: { mode: 'outgroup', taxa: names } }])}>
              {isLeaf ? '以它为外类群定根' : '以这个分支为外类群定根'}
            </Button>
          )}
        </div>
      </div>
      {!isLeaf && (
        <details className="field">
          <summary className="field-label">包含的物种（{names.length}）</summary>
          <ul className="member-list">
            {names.slice(0, 200).map((x) => (
              <li key={x}>{style.labels[x] ?? x}</li>
            ))}
            {names.length > 200 && <li className="muted">……</li>}
          </ul>
        </details>
      )}
    </div>
  );
}

function Slider({ label, value, min, max, step, onCommit, unit }: { label: string; value: number; min: number; max: number; step: number; onCommit: (v: number) => void; unit?: string }) {
  const [v, setV] = useState(value);
  const t = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => setV(value), [value]);
  return (
    <label className="slider">
      <span className="row between">
        <span>{label}</span>
        <span className="muted">
          {v}
          {unit}
        </span>
      </span>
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
          t.current = setTimeout(() => onCommit(x), 250);
        }}
      />
    </label>
  );
}

function DisplayPanel({ style, run, rootNote, tree }: { style: TreeStyle; run: (c: StyleCommand[]) => Promise<void>; rootNote: string; tree?: Summary['trees'][number] }) {
  const set = (key: any, value: unknown) => run([{ op: 'setOption', key, value }]);
  const dialog = useDialog();
  return (
    <div className="panel">
      <h3>显示设置</h3>
      <p className="muted small">点击树上的分支或名称，可以单独设置颜色、名称、标签等。</p>
      {tree && (
        <div className="muted small tree-meta">
          {tree.bestModel && <div>模型：{tree.bestModel}</div>}
          {tree.logLikelihood !== undefined && <div>对数似然：{tree.logLikelihood.toFixed(2)}</div>}
          <div>{tree.nTaxa} 个物种{tree.nSites ? ` · ${tree.nSites} 个位点` : ''}</div>
        </div>
      )}
      <div className="field">
        <div className="field-label">定根</div>
        <div className="muted small">当前：{rootNote}</div>
        <div className="seg" style={{ marginTop: 6 }}>
          <button className={style.root.mode === 'midpoint' ? 'on' : ''} onClick={() => run([{ op: 'setRoot', root: { mode: 'midpoint' } }])}>中点定根</button>
          <button className={style.root.mode === 'asis' ? 'on' : ''} onClick={() => run([{ op: 'setRoot', root: { mode: 'asis' } }])}>保持原样</button>
          <button className={style.root.mode === 'outgroup' ? 'on' : ''} disabled title="在树上选中一个物种或分支，点“以它为外类群定根”">外类群</button>
        </div>
      </div>
      <div className="field">
        <div className="field-label">分支长度</div>
        <div className="seg">
          <button className={style.branchLengths === 'scaled' ? 'on' : ''} onClick={() => set('branchLengths', 'scaled')}>按比例</button>
          <button className={style.branchLengths === 'cladogram' ? 'on' : ''} onClick={() => set('branchLengths', 'cladogram')}>只看拓扑</button>
        </div>
      </div>
      <div className="field">
        <div className="field-label">排列顺序</div>
        <div className="seg">
          <button className={style.ladderize === 'down' ? 'on' : ''} onClick={() => set('ladderize', 'down')}>大分支在上</button>
          <button className={style.ladderize === 'up' ? 'on' : ''} onClick={() => set('ladderize', 'up')}>大分支在下</button>
          <button className={style.ladderize === 'none' ? 'on' : ''} onClick={() => set('ladderize', 'none')}>原始</button>
        </div>
      </div>
      <div className="field">
        <label className="check">
          <input type="checkbox" checked={style.showSupport} onChange={(e) => set('showSupport', e.target.checked)} /> 显示支持度
        </label>
        {style.showSupport && <Slider label="只显示不低于" value={style.supportThreshold} min={0} max={100} step={5} onCommit={(v) => set('supportThreshold', v)} />}
        <label className="check">
          <input type="checkbox" checked={style.showBranchLengths} onChange={(e) => set('showBranchLengths', e.target.checked)} /> 显示分支长度数值
        </label>
        <label className="check">
          <input type="checkbox" checked={style.showScale} onChange={(e) => set('showScale', e.target.checked)} /> 显示标尺
        </label>
        <label className="check">
          <input type="checkbox" checked={style.italic} onChange={(e) => set('italic', e.target.checked)} /> 物种名用斜体
        </label>
      </div>
      <div className="field">
        <Slider label="字号" value={style.fontSize} min={6} max={32} step={1} unit=" px" onCommit={(v) => set('fontSize', v)} />
        <Slider label="线宽" value={style.lineWidth} min={0.5} max={6} step={0.25} unit=" px" onCommit={(v) => set('lineWidth', v)} />
        <Slider label={style.layout === 'circular' ? '半径' : '宽度'} value={style.width} min={150} max={2000} step={10} unit=" px" onCommit={(v) => set('width', v)} />
        <Slider label="行距" value={style.rowHeight} min={8} max={60} step={1} unit=" px" onCommit={(v) => set('rowHeight', v)} />
      </div>
      <div className="col gap">
        <Button small kind="ghost" onClick={async () => {
          if (await dialog.ask({ title: '清除所有颜色', message: '去掉树上所有的颜色？（可以撤销）', okText: '清除' })) await run([{ op: 'clearColors' }]);
        }}>
          清除所有颜色
        </Button>
        <Button small kind="ghost" onClick={async () => {
          if (await dialog.ask({ title: '恢复默认样式', message: '恢复默认的显示设置、颜色、定根和标签？改过的名称会保留。（可以撤销）', okText: '恢复' })) await run([{ op: 'reset' }]);
        }}>
          恢复默认样式
        </Button>
      </div>
      {dialog.node}
    </div>
  );
}
