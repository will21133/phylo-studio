/**
 * 学名斜体：属名 + 种加词（以及种下加词）用斜体，登录号、中文名、种下等级缩写（subsp. / var. / f.）保持正体。
 * 树图、方法描述的富文本复制共用这一套规则。
 */

export interface TextPart {
  text: string;
  italic: boolean;
}

const OPEN_NOMEN = new Set(['sp', 'spp', 'cf', 'aff', 'nr']);
/** 种下等级缩写（正体），后面跟种下加词（斜体） */
const RANK_RE = /^(?:subsp|ssp|var|subvar|f|forma)\.?$/;
/** GenBank 名称里常见、但不是加词的小写词 */
const NOT_EPITHET = new Set([
  'isolate', 'voucher', 'strain', 'clone', 'cultivar', 'cv', 'haplotype', 'specimen', 'culture', 'breed', 'population',
  'gene', 'genes', 'partial', 'complete', 'chloroplast', 'mitochondrion', 'mitochondrial', 'plastid', 'genome', 'sequence',
  'cytochrome', 'ribosomal', 'internal', 'transcribed', 'spacer', 'small', 'large', 'subunit', 'and', 'with', 'from', 'hybrid',
]);
const isEpithet = (w: string, min = 2) => w.length >= min && /^[a-z][a-z-]+$/.test(w) && !NOT_EPITHET.has(w) && !OPEN_NOMEN.has(w);

function merge(parts: TextPart[]): TextPart[] {
  const out: TextPart[] = [];
  for (const p of parts) {
    if (!p.text) continue;
    const last = out[out.length - 1];
    if (last && last.italic === p.italic) last.text += p.text;
    else out.push({ ...p });
  }
  return out;
}

/**
 * 把名称拆成正体 / 斜体片段。
 * fallback：找不到“属名 种加词”时，不含中文和数字的名称整体斜体（树图用）；为 false 时整体正体（正文用）。
 */
export function italicParts(label: string, fallback = true): TextPart[] {
  const re = /(^|[\s_（(])([A-Z][a-z]+)([ _]+)([a-z][a-z-]+)/g;
  const m = re.exec(label);
  if (m) {
    const start = m.index + m[1].length;
    const parts: TextPart[] = [{ text: label.slice(0, start), italic: false }];
    const genus = m[2];
    const epithet = m[4];
    if (!isEpithet(epithet)) {
      parts.push({ text: genus, italic: true }, { text: label.slice(start + genus.length), italic: false });
      return merge(parts);
    }
    parts.push({ text: genus + m[3] + epithet, italic: true });
    let rest = label.slice(start + genus.length + m[3].length + epithet.length);
    let ranked = false;
    let trinomial = false;
    for (;;) {
      const t = /^([ _]+)([^\s_]+)/.exec(rest);
      if (!t) break;
      const [all, sep, tok] = t;
      if (RANK_RE.test(tok)) {
        const e = /^([ _]+)([^\s_]+)/.exec(rest.slice(all.length));
        if (!e || !isEpithet(e[2])) break;
        parts.push({ text: sep + tok + e[1], italic: false }, { text: e[2], italic: true });
        rest = rest.slice(all.length + e[0].length);
        ranked = true;
        continue;
      }
      // 动物学三名法（如 Gorilla gorilla gorilla）：种加词后面直接跟一个小写加词
      if (!ranked && !trinomial && isEpithet(tok, 3)) {
        parts.push({ text: sep + tok, italic: true });
        rest = rest.slice(all.length);
        trinomial = true;
        continue;
      }
      break;
    }
    parts.push({ text: rest, italic: false });
    return merge(parts);
  }
  if (!fallback || /[㐀-鿿\d]/.test(label)) return merge([{ text: label, italic: false }]);
  return merge([{ text: label, italic: true }]);
}

/** 兼容旧接口：[斜体前, 从第一个到最后一个斜体片段（中间可能含正体的等级缩写）, 斜体后] */
export function italicSpan(label: string): [string, string, string] {
  const parts = italicParts(label);
  const first = parts.findIndex((p) => p.italic);
  if (first < 0) return [label, '', ''];
  let last = first;
  parts.forEach((p, i) => p.italic && (last = i));
  const join = (a: TextPart[]) => a.map((p) => p.text).join('');
  return [join(parts.slice(0, first)), join(parts.slice(first, last + 1)), join(parts.slice(last + 1))];
}

/** 在一段正文里，把出现的物种名按学名规则拆成正体 / 斜体片段（长名字优先，不重叠）。 */
export function italicizeNames(text: string, names: string[]): TextPart[] {
  const uniq = [...new Set(names.filter((n) => n && italicParts(n, false).some((p) => p.italic)))].sort((a, b) => b.length - a.length);
  const out: TextPart[] = [];
  let i = 0;
  let plain = '';
  const isWord = (c: string | undefined) => !!c && /[A-Za-z0-9]/.test(c);
  outer: while (i < text.length) {
    for (const n of uniq) {
      if (text.startsWith(n, i) && !isWord(text[i - 1]) && !isWord(text[i + n.length])) {
        if (plain) out.push({ text: plain, italic: false });
        plain = '';
        out.push(...italicParts(n, false));
        i += n.length;
        continue outer;
      }
    }
    plain += text[i++];
  }
  if (plain) out.push({ text: plain, italic: false });
  return merge(out);
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 片段 → HTML（斜体用 <i>） */
export function partsToHtml(parts: TextPart[]): string {
  return parts.map((p) => (p.italic ? `<i>${esc(p.text)}</i>` : esc(p.text))).join('');
}
