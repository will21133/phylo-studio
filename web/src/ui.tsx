import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';

// ---------- 提示消息 ----------

type Toast = { id: number; kind: 'ok' | 'error' | 'info'; text: string };
const ToastCtx = createContext<(kind: Toast['kind'], text: string) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const seq = useRef(0);
  const push = useCallback((kind: Toast['kind'], text: string) => {
    const id = ++seq.current;
    setItems((x) => [...x.slice(-3), { id, kind, text }]);
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), kind === 'error' ? 8000 : 3500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`} onClick={() => setItems((x) => x.filter((y) => y.id !== t.id))}>
            {t.text}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast() {
  const push = useContext(ToastCtx);
  return {
    ok: (t: string) => push('ok', t),
    info: (t: string) => push('info', t),
    error: (e: unknown) => push('error', e instanceof Error ? e.message : String(e)),
  };
}

// ---------- 小组件 ----------

export function Button(props: {
  children: ReactNode;
  onClick?: () => void | Promise<void>;
  kind?: 'primary' | 'secondary' | 'ghost' | 'danger';
  disabled?: boolean;
  title?: string;
  small?: boolean;
  type?: 'button' | 'submit';
}) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  return (
    <button
      type={props.type ?? 'button'}
      className={`btn btn-${props.kind ?? 'secondary'}${props.small ? ' btn-small' : ''}`}
      disabled={props.disabled || busy}
      title={props.title}
      onClick={async () => {
        if (!props.onClick) return;
        try {
          setBusy(true);
          await props.onClick();
        } catch (e) {
          toast.error(e);
        } finally {
          setBusy(false);
        }
      }}
    >
      {props.children}
    </button>
  );
}

export function Modal({ title, children, onClose, wide }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal${wide ? ' modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

/** 替代浏览器自带的 prompt/confirm，样式统一 */
export function useDialog() {
  const [state, setState] = useState<null | { title: string; message?: string; input?: string; danger?: boolean; okText?: string; resolve: (v: string | null) => void }>(null);
  const ask = (opts: { title: string; message?: string; input?: string; danger?: boolean; okText?: string }) =>
    new Promise<string | null>((resolve) => setState({ ...opts, resolve }));
  const close = (v: string | null) => {
    state?.resolve(v);
    setState(null);
  };
  const node = state ? <DialogView state={state} close={close} /> : null;
  return { ask, node };
}

function DialogView({ state, close }: { state: { title: string; message?: string; input?: string; danger?: boolean; okText?: string }; close: (v: string | null) => void }) {
  const [v, setV] = useState(state.input ?? '');
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <Modal title={state.title} onClose={() => close(null)}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          close(state.input !== undefined ? v : 'ok');
        }}
      >
        {state.message && <p className="muted">{state.message}</p>}
        {state.input !== undefined && <input ref={ref} className="input" value={v} onChange={(e) => setV(e.target.value)} maxLength={200} />}
        <div className="row end gap" style={{ marginTop: 16 }}>
          <button type="button" className="btn btn-ghost" onClick={() => close(null)}>
            取消
          </button>
          <button type="submit" className={`btn ${state.danger ? 'btn-danger' : 'btn-primary'}`} disabled={state.input !== undefined && !v.trim()}>
            {state.okText ?? '确定'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function Progress({ value, label, onCancel }: { value: number; label: string; onCancel?: () => void }) {
  return (
    <div className="progress-box">
      <div className="row between">
        <span>
          <span className="spinner" /> {label}
        </span>
        <span className="row gap">
          <span className="muted">{Math.round(value * 100)}%</span>
          {onCancel && (
            <button className="btn btn-ghost btn-small" onClick={onCancel}>
              取消
            </button>
          )}
        </span>
      </div>
      <div className="progress">
        <div className="progress-bar" style={{ width: `${Math.max(3, value * 100)}%` }} />
      </div>
    </div>
  );
}

export function Notice({ kind = 'info', children }: { kind?: 'info' | 'warn' | 'ok'; children: ReactNode }) {
  return <div className={`notice notice-${kind}`}>{children}</div>;
}

export function timeAgo(iso: string): string {
  const d = (Date.now() - new Date(iso).getTime()) / 1000;
  if (d < 60) return '刚刚';
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  if (d < 86400 * 7) return `${Math.floor(d / 86400)} 天前`;
  return new Date(iso).toLocaleDateString();
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}
