import type { Project, TreeRecord } from './model.ts';
import { APP_NAME, APP_VERSION } from './model.ts';
import { MODEL_LABEL } from './distance.ts';

/** --auto 由 MAFFT 按数据规模自行选择算法，软件并不知道最终用了哪一个，所以不写具体算法名 */
const STRAT = { auto: '--auto 选项，由程序按数据规模自动选择比对算法', linsi: 'L-INS-i 策略', fftns2: 'FFT-NS-2 策略' } as const;
const STRAT_EN = {
  auto: 'with the --auto option, which lets MAFFT choose the alignment algorithm according to data size',
  linsi: 'L-INS-i strategy',
  fftns2: 'FFT-NS-2 strategy',
} as const;

/** 英文方法描述用的距离模型名称（MODEL_LABEL 是界面用的中文名） */
const MODEL_LABEL_EN: Record<keyof typeof MODEL_LABEL, string> = {
  p: 'uncorrected p-distance',
  jc69: 'Jukes–Cantor (JC69)',
  k2p: 'Kimura two-parameter (K2P)',
  poisson: 'Poisson-corrected',
};

/** 引用编号：相邻的合并为 [3,4]，连续三个及以上写成 [3–5] */
export function formatCitation(nums: number[]): string {
  const n = [...new Set(nums)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < n.length; ) {
    let j = i;
    while (j + 1 < n.length && n[j + 1] === n[j] + 1) j++;
    if (j - i >= 2) out.push(`${n[i]}–${n[j]}`);
    else for (let k = i; k <= j; k++) out.push(String(n[k]));
    i = j + 1;
  }
  return `[${out.join(',')}]`;
}

function parseCitation(inner: string): number[] {
  const out: number[] = [];
  for (const part of inner.split(',')) {
    const r = /^(\d+)[–-](\d+)$/.exec(part);
    if (r) for (let k = Number(r[1]); k <= Number(r[2]); k++) out.push(k);
    else if (/^\d+$/.test(part)) out.push(Number(part));
  }
  return out;
}

/** 列举：中文“A、B 和 C”，英文“A, B, and C” */
function listNames(names: string[], zh: boolean): string {
  if (names.length <= 1) return names.join('');
  if (zh) return `${names.slice(0, -1).join('、')} 和 ${names[names.length - 1]}`;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

/**
 * 生成论文“方法”部分的描述和参考文献。只写软件真正做过的事，不夸大。
 * names：正文里出现的物种名（显示名称），用于复制富文本时把学名设为斜体。
 */
export function methodsText(p: Project, tree: TreeRecord, lang: 'zh' | 'en'): { text: string; refs: string[]; names: string[] } {
  const refs: string[] = [];
  const names: string[] = [];
  const s: string[] = [];
  const ds = p.dataset;
  const aln = p.alignment;
  const nTaxa = tree.nTaxa;
  /** 加入参考文献，并在上一句末尾标注编号 */
  const cite = (ref: string) => {
    let i = refs.indexOf(ref);
    if (i < 0) {
      refs.push(ref);
      i = refs.length - 1;
    }
    const k = s.length - 1;
    if (k < 0) return;
    // 同一句已有编号时合并：[3][4] → [3,4]
    const m = /(?:\[([\d,–-]+)\])?([。.])$/.exec(s[k]);
    if (!m) return;
    const nums = m[1] ? parseCitation(m[1]) : [];
    nums.push(i + 1);
    s[k] = s[k].slice(0, m.index) + formatCitation(nums) + m[2];
  };
  const kind = ds?.type === 'protein' ? (lang === 'zh' ? '氨基酸' : 'amino acid') : lang === 'zh' ? '核苷酸' : 'nucleotide';
  const zh = lang === 'zh';

  const staleNote = !!(tree.alignmentHash && aln && tree.alignmentHash !== aln.hash);
  if (tree.source === 'imported') {
    s.push(zh ? `系统发育树从外部文件导入，包含 ${nTaxa} 个分类单元。` : `The phylogenetic tree (${nTaxa} taxa) was imported from an external file.`);
  } else {
    if (ds && /NCBI/.test(ds.sourceName)) {
      const ACC = /\b([A-Z]{1,6}_?\d{4,}(?:\.\d+)?)\b/;
      const pairs = ds.sequences
        .map((x) => ({ shown: p.style.labels[x.name] ?? x.name, acc: ACC.exec(x.name)?.[1] }))
        .filter((x): x is { shown: string; acc: string } => !!x.acc);
      const hidden = pairs.filter((x) => !x.shown.includes(x.acc));
      if (!hidden.length) {
        s.push(zh ? '序列从 NCBI GenBank 下载（登录号见树图中的物种名称）。' : 'Sequences were retrieved from NCBI GenBank (accession numbers are given in the tip labels).');
      } else {
        for (const x of pairs) if (!x.shown.includes(x.acc)) names.push(x.shown);
        const list = pairs.map((x) => (x.shown.includes(x.acc) ? x.acc : `${x.shown}: ${x.acc}`)).join(zh ? '；' : '; ');
        s.push(zh ? `序列从 NCBI GenBank 下载，登录号为：${list}。` : `Sequences were retrieved from NCBI GenBank (accession numbers: ${list}).`);
      }
    }
    if (aln) {
      if (aln.method === 'mafft') {
        s.push(
          zh
            ? `${nTaxa} 条${kind}序列使用 MAFFT ${aln.engineVersion ?? ''}（${STRAT[aln.strategy ?? 'auto']}）进行多序列比对。`
            : (aln.strategy ?? 'auto') === 'auto'
              ? `A total of ${nTaxa} ${kind} sequences were aligned using MAFFT ${aln.engineVersion ?? ''} ${STRAT_EN.auto}.`
              : `A total of ${nTaxa} ${kind} sequences were aligned using MAFFT ${aln.engineVersion ?? ''} (${STRAT_EN[aln.strategy!]}).`,
        );
        cite('Katoh K, Standley DM (2013) MAFFT multiple sequence alignment software version 7: improvements in performance and usability. Mol Biol Evol 30:772–780.');
      } else if (aln.method === 'builtin') {
        s.push(
          zh
            ? `${nTaxa} 条${kind}序列使用 ${APP_NAME} 内置的中心星比对方法（仿射缺口罚分）进行比对。`
            : `A total of ${nTaxa} ${kind} sequences were aligned with the built-in center-star method of ${APP_NAME} (affine gap penalties).`,
        );
      } else {
        s.push(zh ? `分析使用已比对好的 ${nTaxa} 条${kind}序列。` : `A pre-aligned dataset of ${nTaxa} ${kind} sequences was analysed.`);
      }
    }
    if (aln?.trim && (!tree.alignmentHash || tree.alignmentHash === aln.hash)) {
      if (aln.trim.method === 'trimal') {
        s.push(
          zh
            ? `比对使用 trimAl ${aln.trim.version ?? ''}（${aln.trim.mode} 模式）修剪，删除 ${aln.trim.removed} 列。`
            : `The alignment was trimmed with trimAl ${aln.trim.version ?? ''} (${aln.trim.mode} mode), removing ${aln.trim.removed} columns.`,
        );
        cite('Capella-Gutiérrez S, Silla-Martínez JM, Gabaldón T (2009) trimAl: a tool for automated alignment trimming in large-scale phylogenetic analyses. Bioinformatics 25:1972–1973.');
      } else {
        s.push(
          zh
            ? `比对中缺口比例超过 ${Math.round(aln.trim.maxGap * 100)}% 的列被删除（共删除 ${aln.trim.removed} 列）。`
            : `Alignment columns with more than ${Math.round(aln.trim.maxGap * 100)}% gaps were removed (${aln.trim.removed} columns).`,
        );
      }
    }
    if (tree.nSites) {
      s.push(zh ? `比对长度为 ${tree.nSites} 个位点。` : `The alignment comprised ${tree.nSites} sites.`);
    }
    const pr = tree.params;
    if (pr?.method === 'iqtree') {
      const modelPart =
        pr.model === 'MFP'
          ? zh
            ? `根据 BIC 准则，由 ModelFinder 选择最佳替代模型（${tree.bestModel ?? '见日志'}）`
            : `the best-fit substitution model (${tree.bestModel ?? 'see log'}) was selected by ModelFinder according to BIC`
          : zh
            ? `替代模型为 ${pr.model}`
            : `under the ${pr.model} substitution model`;
      s.push(
        zh
          ? `采用最大似然法，使用 IQ-TREE ${tree.engineVersion ?? ''} 构建系统发育树，${modelPart}。`
          : `A maximum-likelihood tree was inferred with IQ-TREE ${tree.engineVersion ?? ''}; ${modelPart}.`,
      );
      cite(
        /^2\./.test(tree.engineVersion ?? '')
          ? 'Minh BQ, Schmidt HA, Chernomor O, Schrempf D, Woodhams MD, von Haeseler A, Lanfear R (2020) IQ-TREE 2: new models and efficient methods for phylogenetic inference in the genomic era. Mol Biol Evol 37:1530–1534.'
          : 'Wong TKF, Ly-Trong N, Ren H, Demotte P, Baños H, Roger AJ, Susko E, Bielow C, De Maio N, Goldman N, Hahn MW, dos Reis M, Vinh LS, Huttley G, Lanfear R, Minh BQ (2026) IQ-TREE 3: phylogenomic inference software using complex evolutionary models. Mol Biol Evol msag117. https://doi.org/10.1093/molbev/msag117',
      );
      if (pr.model === 'MFP') {
        cite('Kalyaanamoorthy S, Minh BQ, Wong TKF, von Haeseler A, Jermiin LS (2017) ModelFinder: fast model selection for accurate phylogenetic estimates. Nat Methods 14:587–589.');
      }
      if (pr.bootstrap === 'ufboot') {
        s.push(zh ? `分支支持度通过 ${pr.replicates} 次超快自展（UFBoot）评估。` : `Branch support was assessed with ${pr.replicates} ultrafast bootstrap (UFBoot) replicates.`);
        cite('Hoang DT, Chernomor O, von Haeseler A, Minh BQ, Vinh LS (2018) UFBoot2: improving the ultrafast bootstrap approximation. Mol Biol Evol 35:518–522.');
      } else if (pr.bootstrap === 'standard') {
        s.push(zh ? `分支支持度通过 ${pr.replicates} 次非参数自展评估。` : `Branch support was assessed with ${pr.replicates} non-parametric bootstrap replicates.`);
        cite('Felsenstein J (1985) Confidence limits on phylogenies: an approach using the bootstrap. Evolution 39:783–791.');
      }
      s.push(zh ? `随机数种子为 ${pr.seed}。` : `The random seed was ${pr.seed}.`);
    } else if (pr?.method === 'nj') {
      const gap =
        pr.gaps === 'pairwise'
          ? zh ? '缺口和模糊位点采用成对删除' : 'gaps and ambiguous sites were treated by pairwise deletion'
          : zh ? '含缺口或模糊位点的列被完全删除' : 'all positions containing gaps or ambiguous characters were eliminated (complete deletion)';
      s.push(
        zh
          ? `使用 ${APP_NAME} ${APP_VERSION} 以邻接法（NJ）构建系统发育树，进化距离采用 ${MODEL_LABEL[pr.model]} 计算，${gap}。`
          : `A neighbor-joining tree was constructed with ${APP_NAME} ${APP_VERSION} using ${MODEL_LABEL_EN[pr.model]} distances; ${gap}.`,
      );
      // 引用标在建树这句话后面，而不是“负分支长度”那句
      cite('Saitou N, Nei M (1987) The neighbor-joining method: a new method for reconstructing phylogenetic trees. Mol Biol Evol 4:406–425.');
      if (pr.model === 'jc69') cite('Jukes TH, Cantor CR (1969) Evolution of protein molecules. In: Munro HN (ed) Mammalian Protein Metabolism. Academic Press, New York, pp 21–132.');
      if (pr.model === 'k2p') cite('Kimura M (1980) A simple method for estimating evolutionary rates of base substitutions through comparative studies of nucleotide sequences. J Mol Evol 16:111–120.');
      s.push(zh ? '负的分支长度被设为 0。' : 'Negative branch lengths were set to zero.');
      if (pr.replicates > 0) {
        s.push(zh ? `分支支持度通过 ${pr.replicates} 次自展检验评估（随机数种子 ${pr.seed}）。` : `Branch support was estimated from ${pr.replicates} bootstrap replicates (random seed ${pr.seed}).`);
        cite('Felsenstein J (1985) Confidence limits on phylogenies: an approach using the bootstrap. Evolution 39:783–791.');
      }
    }
  }
  const root = p.style.root;
  if (root.mode === 'outgroup') {
    const out = root.taxa.map((t) => p.style.labels[t] ?? t);
    names.push(...out);
    s.push(
      zh
        ? `树以 ${listNames(out, true)} 为外类群定根。`
        : `The tree was rooted using ${listNames(out, false)} as ${out.length > 1 ? 'outgroups' : 'the outgroup'}.`,
    );
  } else if (root.mode === 'midpoint') {
    s.push(zh ? '树采用中点定根方式显示。' : 'The tree is displayed with midpoint rooting.');
  }
  s.push(zh ? `树图使用 ${APP_NAME} ${APP_VERSION} 绘制。` : `The tree figure was drawn with ${APP_NAME} ${APP_VERSION}.`);
  if (staleNote) {
    s.unshift(zh ? '【注意：这棵树建好之后比对又被修改过，下面关于比对的描述可能与这棵树不符，建议重新建树。】' : '[Note: the alignment was modified after this tree was built; the alignment description below may not match this tree.]');
  }
  return { text: s.join(zh ? '' : ' ').replace(/\s+/g, ' ').replace(/ ([，。；])/g, '$1'), refs, names: [...new Set(names)] };
}
