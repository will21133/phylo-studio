import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, type Rendered, type Summary } from './api.ts';
import { Notice, useToast } from './ui.tsx';
import { Icon } from './icons.tsx';
import { treeMethodLabel } from './Workspace.tsx';

type Cmp = Awaited<ReturnType<typeof api.compare>>;

/** 两棵树并排对比，点击差异分组时两边同时高亮。 */
export function CompareView({ s, onBack }: { s: Summary; onBack: () => void }) {
  const toast = useToast();
  const trees = [...s.trees].reverse();
  const [a, setA] = useState(s.activeTreeId ?? trees[0]?.id ?? '');
  const [b, setB] = useState(trees.find((t) => t.id !== (s.activeTreeId ?? trees[0]?.id))?.id ?? '');
  const [ra, setRa] = useState<Rendered | null>(null);
  const [rb, setRb] = useState<Rendered | null>(null);
  const [cmp, setCmp] = useState<Cmp | null>(null);
  const [hl, setHl] = useState<Set<string>>(new Set());
  const [active, setActive] = useState<string | null>(null);

  useEffect(() => {
    if (!a || !b) return;
    setHl(new Set());
    setActive(null);
    Promise.all([api.render(s.id, null, true, a), api.render(s.id, null, true, b), a !== b ? api.compare(s.id, a, b) : Promise.resolve(null)])
      .then(([x, y, c]) => {
        setRa(x);
        setRb(y);
        setCmp(c);
      })
      .catch(toast.error);
  }, [s.id, a, b, s.rev]);

  if (trees.length < 2) return <div className="view-empty">至少需要两棵树才能比较。</div>;

  const pick = (k: string, taxa: string[]) => {
    if (active === k) {
      setActive(null);
      setHl(new Set());
    } else {
      setActive(k);
      setHl(new Set(taxa));
    }
  };
  const label = (c: string[]) => (c.length > 5 ? `${c.slice(0, 5).join('、')} 等 ${c.length} 个` : c.join('、'));

  return (
    <div className="view">
      <div className="view-head">
        <button className="btn btn-ghost btn-small" onClick={onBack}>
          <Icon name="back" size={14} /> 返回
        </button>
        <div className="view-title">比较两棵树</div>
        <span className="spacer" />
      </div>
      {cmp && (
        <div className={`view-banner ${cmp.same ? 'ok' : 'warn'}`}>
          {cmp.commonTaxa < 4
            ? '共有物种少于 4 个'
            : cmp.same
              ? `拓扑相同 · ${cmp.commonTaxa} 个物种`
              : `拓扑不同 · RF = ${cmp.rf} / ${cmp.maxRf}`}
          {cmp && (cmp.onlyInA.length > 0 || cmp.onlyInB.length > 0) && ` · 仅比较共有的 ${cmp.commonTaxa} 个物种`}
        </div>
      )}
      {a === b && <div className="view-banner warn">请选择两棵不同的树</div>}
      <div className="cmp">
        <Pane trees={trees} value={a} onChange={setA} r={ra} hl={hl} />
        <Pane trees={trees} value={b} onChange={setB} r={rb} hl={hl} />
      </div>
      {cmp && !cmp.same && cmp.commonTaxa >= 4 && (
        <div className="cmp-diff">
          <div>
            <div className="section-label">仅左侧（{cmp.cladesOnlyInA.length}）</div>
            {cmp.cladesOnlyInA.map((c, i) => (
              <button key={i} className={`diff-item${active === 'a' + i ? ' on' : ''}`} onClick={() => pick('a' + i, c)}>
                {label(c)}
              </button>
            ))}
          </div>
          <div>
            <div className="section-label">仅右侧（{cmp.cladesOnlyInB.length}）</div>
            {cmp.cladesOnlyInB.map((c, i) => (
              <button key={i} className={`diff-item${active === 'b' + i ? ' on' : ''}`} onClick={() => pick('b' + i, c)}>
                {label(c)}
              </button>
            ))}
          </div>
        </div>
      )}
      {!cmp && a !== b && !ra && <Notice>正在加载…</Notice>}
    </div>
  );
}

function Pane({ trees, value, onChange, r, hl }: { trees: Summary['trees']; value: string; onChange: (v: string) => void; r: Rendered | null; hl: Set<string> }) {
  const host = useRef<HTMLDivElement>(null);
  const idToName = useMemo(() => new Map((r?.nodes ?? []).filter((n) => n.isLeaf && n.name).map((n) => [n.id, n.name!])), [r]);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    el.querySelectorAll<SVGElement>('.ps-label').forEach((x) => x.classList.toggle('match', hl.has(idToName.get(Number(x.dataset.id)) ?? '')));
  }, [r, hl, idToName]);
  const t = trees.find((x) => x.id === value);
  return (
    <div className="cmp-pane">
      <div className="cmp-pane-head">
        <select className="input input-small" value={value} onChange={(e) => onChange(e.target.value)}>
          {trees.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name}
            </option>
          ))}
        </select>
        {t && <span className="muted small">{treeMethodLabel(t)}</span>}
      </div>
      <div className="cmp-pane-body" ref={host} dangerouslySetInnerHTML={{ __html: r?.svg ?? '' }} />
    </div>
  );
}
