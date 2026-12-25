<p align="center">
  <img src="src-tauri/icons/128x128.png" width="96" height="96" alt="Phylo Studio icon">
</p>

<h1 align="center">Phylo Studio</h1>

<p align="center">
  <b>Free, open-source desktop app for phylogenetic trees: from sequences to a publication-ready figure, on Mac and Windows.</b><br>
  MAFFT, IQ-TREE and trimAl are built in. An alternative to MEGA with an MCP server for AI assistants.
</p>

<p align="center">
  <a href="https://github.com/will21133/phylo-studio/releases/latest">Download</a> ·
  <a href="#what-it-does">Features</a> ·
  <a href="#use-it-with-an-ai-assistant-mcp">AI / MCP</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="docs/README.zh-CN.md">中文说明</a>
</p>

<p align="center">
  <a href="https://github.com/will21133/phylo-studio/actions/workflows/desktop.yml"><img src="https://github.com/will21133/phylo-studio/actions/workflows/desktop.yml/badge.svg" alt="Build"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-blue" alt="GPL-3.0"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey" alt="macOS | Windows">
  <img src="https://img.shields.io/badge/MCP-server-6f42c1" alt="MCP server">
</p>

![Phylo Studio showing a maximum-likelihood tree with support values and a scale bar](docs/images/tree.jpg)

> The interface is in Simplified Chinese at present. An English interface is planned; the AI tools and the file formats do not depend on the language.

## What it does

One program for the usual steps of a phylogenetic analysis, without the command line:

- **Data**: FASTA, PHYLIP, NEXUS and MEGA files, or sequences from NCBI by accession number, species or gene name.
- **Alignment**: MAFFT (automatic, L-INS-i, FFT-NS-2), trimming with trimAl.
- **Trees**: maximum likelihood with IQ-TREE (ModelFinder chooses the model; ultrafast or standard bootstrap), neighbour joining (p, JC69, K2P, Poisson).
- **Tree figures**: rectangular or circular; colours, names, clade labels, collapsing, rotating, rooting by outgroup or midpoint. Every step can be undone.
- **Annotation**: import a table and colour species and clades by a column, with colour strips and a legend.
- **Export**: SVG and PNG at journal sizes and 150–600 dpi, Newick, FASTA, distance matrix, and a methods paragraph with references in English or Chinese.
- **Private**: runs on your computer. Only the NCBI search uses the internet.

![A MAFFT alignment in Phylo Studio](docs/images/alignment.jpg)

## Download

Get the installer from the [latest release](https://github.com/will21133/phylo-studio/releases/latest). The analysis programs are included; nothing else needs to be installed.

| | |
|---|---|
| Mac with Apple silicon (M1 or later) | `Phylo-Studio_…_arm64.dmg` |
| Mac with Intel | `Phylo-Studio_…_x86_64.dmg` |
| Windows 10 / 11 | `Phylo-Studio_…_x64-setup.exe` |

The apps are not signed with a paid certificate. On a Mac, the first time, open **System Settings → Privacy & Security** and choose **Open Anyway**. On Windows choose **More info → Run anyway**.

## Use it with an AI assistant (MCP)

Phylo Studio includes a [Model Context Protocol](https://modelcontextprotocol.io) server. An assistant such as Claude can import sequences, run the alignment and the tree, colour clades and export the figure in the same project you have open; every step is listed and can be undone. In the app open **帮助 → 连接 AI（MCP）** and copy the configuration.

| Tools | |
|---|---|
| `list_projects`, `create_project`, `get_project` | Projects |
| `import_sequences`, `fetch_ncbi`, `load_example` | Data |
| `align`, `trim_alignment`, `build_tree`, `get_job`, `cancel_job` | Analysis |
| `import_metadata`, `color_by_column`, `set_strips` | Annotation |
| `color_clade`, `rename_taxon`, `label_clade`, `collapse_clade`, `set_root`, `set_display`, `undo` | Tree figure |
| `get_tree`, `compare_trees`, `get_distance_matrix`, `export_newick`, `export_figure`, `get_methods` | Results |

## FAQ

**Is Phylo Studio a free alternative to MEGA?** For aligning sequences, building maximum-likelihood or neighbour-joining trees and drawing them, yes. It does not have MEGA's tests of selection, molecular clocks or maximum parsimony.

**Which programs compute the results?** MAFFT aligns, trimAl trims and IQ-TREE builds maximum-likelihood trees. Phylo Studio runs them unchanged and names their versions in the methods paragraph. Please cite them.

**Can I edit a tree made elsewhere?** Yes: open a Newick or NEXUS tree, including support values from IQ-TREE and annotations from FigTree and MrBayes.

**Where are my files?** Projects are in `Documents/Phylo Studio`, exports in your Downloads folder.

## Run from source

Node.js 22.18 or later:

```bash
git clone https://github.com/will21133/phylo-studio.git
cd phylo-studio
npm install
npm run engines   # downloads IQ-TREE and trimAl, compiles MAFFT
npm run app
```

`npm test` runs the tests, including real runs of MAFFT and IQ-TREE. `npm run desktop` builds the Mac app; on Windows use `npm run engines:win` and `npm run desktop:win` (Rust needed). More in the [Chinese README](docs/README.zh-CN.md).

## Related tools

[Plotsmith](https://github.com/will21133/plotsmith) (scientific figures) · [Tidysmith](https://github.com/will21133/tidysmith) (data cleaning) · [Powersmith](https://github.com/will21133/powersmith) (sample size and power) · [DOEsmith](https://github.com/will21133/doesmith) (design of experiments) · [Tracesmith](https://github.com/will21133/tracesmith) (numbers from chart images)

## Licence

GPL-3.0-or-later. The programs that come with it keep their own licences: MAFFT (BSD), IQ-TREE (GPL-2), trimAl (GPL-3).
