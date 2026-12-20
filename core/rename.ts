import { UserError } from './util.ts';
import { parseTable } from './annotate.ts';

/** 批量改显示名称的规则 */
export type RenameRule =
  | { kind: 'stripAccession' }
  | { kind: 'speciesOnly' }
  | { kind: 'underscores' }
  | { kind: 'replace'; find: string; replace: string; regex?: boolean }
  | { kind: 'table'; text: string }
  | { kind: 'reset' };

const ACC = /(^|[\s_|])[A-Z]{1,6}_?\d{4,}(?:\.\d+)?(?=$|[\s_|])/g;

/**
 * 计算新的显示名称。names 为原始名称，current 为当前显示名称（原名 → 显示名）。
 * 返回 原名 → 新显示名（null 表示恢复原名），只包含有变化的项。
 */
export function planRename(names: string[], current: Record<string, string>, rule: RenameRule): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const shown = (n: string) => current[n] ?? n;
  const set = (n: string, v: string) => {
    const t = v.replace(/\s+/g, ' ').trim();
    if (!t) return;
    const next = t === n ? null : t;
    if ((next ?? n) !== shown(n)) out.set(n, next);
  };
  switch (rule.kind) {
    case 'stripAccession':
      for (const n of names) set(n, shown(n).replace(ACC, '$1').replace(/[_|]+$/, ''));
      break;
    case 'speciesOnly':
      for (const n of names) {
        const m = /^([A-Z][a-z]+)[ _]+([a-z][a-z-]+)/.exec(shown(n));
        if (m) set(n, `${m[1]} ${m[2]}`);
      }
      break;
    case 'underscores':
      for (const n of names) set(n, shown(n).replace(/_+/g, ' '));
      break;
    case 'replace': {
      if (!rule.find) throw new UserError('请输入要查找的文字。');
      let re: RegExp;
      try {
        re = rule.regex ? new RegExp(rule.find, 'g') : new RegExp(rule.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
      } catch {
        throw new UserError('正则表达式写法有误。');
      }
      for (const n of names) set(n, shown(n).replace(re, rule.replace ?? ''));
      break;
    }
    case 'table': {
      const rows = parseTable(rule.text);
      const map = new Map<string, string>();
      for (const r of rows) if (r[0] && r[1]) map.set(r[0].trim(), r[1].trim());
      if (!map.size) throw new UserError('表格需要两列：原名、新名称。');
      const byNorm = new Map([...map].map(([k, v]) => [k.toLowerCase().replace(/[_\s]+/g, ' '), v]));
      for (const n of names) {
        const v = map.get(n) ?? map.get(shown(n)) ?? byNorm.get(n.toLowerCase().replace(/[_\s]+/g, ' '));
        if (v) set(n, v);
      }
      break;
    }
    case 'reset':
      for (const n of names) if (current[n] !== undefined) out.set(n, null);
      break;
    default:
      throw new UserError('未知的改名方式。');
  }
  return out;
}
