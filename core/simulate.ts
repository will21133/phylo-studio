import { makeRng } from './util.ts';
import { parseNewick, type TNode } from './tree.ts';
import type { Seq } from './seqio.ts';

/** 示例数据使用的“真实”树（模拟数据，并非真实物种）。名字含空格，所以加了引号。 */
export const EXAMPLE_TRUE_TREE =
  "(((('Taxon A':0.04,'Taxon B':0.05):0.06,('Taxon C':0.05,'Taxon D':0.04):0.07):0.05," +
  "(('Taxon E':0.06,'Taxon F':0.05):0.06,'Taxon G':0.09):0.05):0.08," +
  "(('Taxon H':0.05,'Taxon I':0.06):0.08,'Taxon J':0.12):0.08);";

/**
 * 沿着一棵树按 JC69 模型模拟 DNA 序列，可选加入小的缺失（让比对有事可做）。
 * 返回未比对的序列（缺口已去掉）以及真实比对。
 */
export function simulateDna(
  newick: string,
  length: number,
  seed: number,
  indelRate = 0,
): { unaligned: Seq[]; aligned: Seq[] } {
  const rng = makeRng(seed);
  const tree = parseNewick(newick);
  const B = 'ACGT';
  const root: string[] = [];
  for (let i = 0; i < length; i++) root.push(B[Math.floor(rng() * 4)]);
  const out: Seq[] = [];
  const evolve = (node: TNode, seq: string[]) => {
    const t = node.length ?? 0;
    // JC69：每个位点发生替换（变成另外三种之一）的概率
    const pChange = 0.75 * (1 - Math.exp((-4 / 3) * t));
    const s = seq.slice();
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '-') continue;
      if (rng() < pChange) {
        let c: string;
        do c = B[Math.floor(rng() * 4)];
        while (c === s[i]);
        s[i] = c;
      }
    }
    if (indelRate > 0) {
      const nDel = Math.floor(rng() * indelRate * t * s.length);
      for (let k = 0; k < nDel; k++) {
        const pos = Math.floor(rng() * (s.length - 3));
        const len = 1 + Math.floor(rng() * 3);
        for (let q = 0; q < len; q++) s[pos + q] = '-';
      }
    }
    if (!node.children.length) out.push({ name: node.name!, seq: s.join('') });
    for (const c of node.children) evolve(c, s);
  };
  evolve(tree, root);
  out.sort((a, b) => a.name.localeCompare(b.name));
  return {
    aligned: out,
    unaligned: out.map((s) => ({ name: s.name, seq: s.seq.replace(/-/g, '') })),
  };
}

export function exampleDataset(): Seq[] {
  return simulateDna(EXAMPLE_TRUE_TREE, 900, 20261219, 0.3).unaligned;
}
