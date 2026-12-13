![localpress banner](https://repository-images.githubusercontent.com/1226964482/7bfc524c-2f00-4dd3-b29e-e57f545a36c1)

# localpress

[![GitHub Release](https://img.shields.io/github/v/release/gfargo/localpress)](https://github.com/gfargo/localpress/releases)
[![Homebrew](https://img.shields.io/badge/homebrew-gfargo%2Ftap-orange)](https://github.com/gfargo/homebrew-tap)
[![License: MIT](https://img.shields.io/github/license/gfargo/localpress)](LICENSE)
[![GitHub issues](https://img.shields.io/github/issues/gfargo/localpress)](https://github.com/gfargo/localpress/issues)
[![GitHub pull requests](https://img.shields.io/github/issues-pr/gfargo/localpress)](https://github.com/gfargo/localpress/pulls)
[![Last Commit](https://img.shields.io/github/last-commit/gfargo/localpress)](https://github.com/gfargo/localpress/tree/main)
[![CI](https://img.shields.io/github/actions/workflow/status/gfargo/localpress/ci.yml?label=CI)](https://github.com/gfargo/localpress/actions/workflows/ci.yml)
[![GitHub Sponsors](https://img.shields.io/github/sponsors/gfargo?label=Sponsors)](https://github.com/sponsors/gfargo)

> Your laptop, your library.

Local-compute WordPress management CLI. Optimize media, manage posts and pages, audit accessibility, generate AI alt-text, remove backgrounds — all on your hardware. Syncs to your remote WordPress site via the REST API. No recurring credits. No cloud SaaS. No plugin required.

**[Website](https://localpress.griffen.codes)** · **[Docs](https://localpress.griffen.codes/docs)** · **[Wiki](https://github.com/gfargo/localpress/wiki)** · **[Releases](https://github.com/gfargo/localpress/releases)**

<p align="center">
  <img src="assets/demo-full-workflow.gif" alt="localpress in action — doctor check, list media, stats dashboard" width="700" />
</p>
<p align="center">
  <img src="assets/ui-browser-list.png" alt="localpress interactive media browser — full TUI with sidebar navigation" width="700" />
</p>

---

## Install

### Homebrew (macOS / Linux)

```bash
brew install gfargo/tap/localpress
```

### Pre-built binaries

Download from the [releases page](https://github.com/gfargo/localpress/releases). Available for macOS (arm64/x64), Linux (arm64/x64), and Windows (x64).

### From source

Requires [Bun](https://bun.sh) >= 1.1.0:

```bash
git clone https://github.com/gfargo/localpress.git && cd localpress
bun install && bun run dev -- --help
```

---

## Quick start

```bash
# 1. Connect your WordPress site
localpress init

# 2. Audit your media library
localpress audit

# 3. Optimize everything
localpress optimize --unoptimized --apply

# 4. Generate alt text for accessibility
localpress caption --missing-alt --apply
```

---

## What it does

```bash
# Compress images (sharp + jSquash WASM codecs)
localpress optimize 123 124 125
localpress optimize --unoptimized --profile hero --apply

# Convert formats (JPEG → WebP → AVIF)
localpress convert 123 --to webp

# Resize preserving aspect ratio
localpress resize 123 --max-width 1920

# Remove backgrounds with local AI (5 ONNX models including BiRefNet)
localpress remove-bg 123 --model birefnet-lite --preview

# Generate alt text with local Ollama vision model
localpress caption --missing-alt --language Spanish --apply

# Open in GIMP/Photoshop/Preview, save, auto-sync back
localpress edit 123

# Export your entire library for migration
localpress export --all --to ./backup.zip

# Import with optimization on upload
localpress import ./photos/ --optimize --to webp

# Find where an attachment is used
localpress references 1234

# Set metadata directly
localpress metadata 123 --alt "Product photo on white background"

# Watch a directory and auto-push new images
localpress watch ./assets/images --optimize

# Manage posts and pages (including custom post types)
localpress posts list --type portfolio
localpress posts create --title "New Post" --content-file ./draft.html --status draft
localpress posts update 456 --status publish

# Accessibility audit
localpress a11y

# CI budget gate: fail if unoptimized media exceeds 50 MB
localpress audit --json --max-unoptimized-bytes 50000000

# Convert a local folder to WebP during a site build (no WordPress needed)
localpress optimize --input ./uploads --out ./.webp-cache --to webp
```

---

## CI budget gate

Use `--max-unoptimized-bytes <bytes>` to gate a CI job on media quality.
The command exits **0** when total unoptimized bytes are within budget and exits **7** (`BudgetExceeded`) when over.

```yaml
# .github/workflows/media-budget.yml
name: Media budget gate

on:
  schedule:
    - cron: '0 6 * * 1'   # every Monday at 06:00 UTC
  workflow_dispatch:

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - name: Install localpress
        run: brew install gfargo/tap/localpress

      - name: Configure site
        run: |
          localpress init --name production \
            --url "${{ secrets.WP_URL }}" \
            --username "${{ secrets.WP_USERNAME }}" \
            --app-password "${{ secrets.WP_APP_PASSWORD }}"

      # Fails the step (exit 7) when unoptimized media exceeds 50 MB.
      # Remove --json to get a human-readable report instead.
      - name: Media budget gate (50 MB)
        run: localpress audit --json --max-unoptimized-bytes 50000000
```

Exit code **7** causes the step (and therefore the job) to fail, surfacing the
overage in your PR checks or scheduled run.  Combine with `--all-sites` to gate
across every configured site at once.

## Optimize local files in a build (no WordPress)

`optimize` also works on plain files, with no site configured and no network
access. Point it at a folder and an output folder; it mirrors the tree and
writes the converted copies there:

```bash
localpress optimize --input ./public/media/uploads --out ./.webp-cache --to webp --quality 85 --json
```

- `uploads/2024/05/shot.png` becomes `.webp-cache/2024/05/shot.png.webp`. The
  target extension is appended, so `foo.png` and `foo.jpg` don't collide and
  the converted path can be derived from the original one.
- Files whose output is newer than the input (and was made with the same
  options) are skipped, so repeat builds only convert what changed. `--force`
  redoes everything.
- Animated GIFs stay animated as WebP. Animated GIFs to a still format, SVGs,
  and outputs that would be larger than the original are skipped and reported
  without failing the run. For the larger-output case nothing is written, so
  serve the original.
- `--json` reports each file's input, output, before/after bytes and skip
  reason, plus totals. The exit code is non-zero only when a file actually
  fails.

`--to`, `--quality`, `--mode`, `--max-width`, `--max-height`, `--encoder`,
`--target-size` and `--strip-metadata` work as they do for WordPress media.
Run `localpress optimize --help` for the full list.

### Animated GIFs → video

Animated WebP is still a heavy way to ship a screen recording. Add
`--gif-to-video` and animated GIFs become muted, looping H.264 MP4s instead,
while stills (including single-frame GIFs) keep going to `--to`:

```bash
localpress optimize --input ./public/media/uploads --out ./.webp-cache --to webp --gif-to-video --json
```

- `blog/loop.gif` becomes `.webp-cache/blog/loop.gif.mp4`, plus a first-frame
  poster at `.webp-cache/blog/loop.gif.poster.webp`. Each result's `video` field
  has `width`, `height`, `mimeType` and `poster`: what a page needs to swap the
  `<img>` for
  `<video autoplay muted loop playsinline width="…" height="…" poster="…">`.
  (Motion longer than 5 seconds needs a pause control under WCAG 2.2.2.)
- MP4/H.264 (`yuv420p`, `+faststart`) is the default because it plays in every
  browser. `--gif-to-video webm` writes VP9 WebM instead, which is often
  smaller but not universal. `--video-crf <n>` trades size for quality (default
  23 for MP4, 31 for WebM; lower is better and larger).
- Transparency is flattened onto `--video-background` (default `#ffffff`), and
  an odd width or height is padded by one pixel, because H.264 in `yuv420p`
  needs even dimensions and has no alpha. `--max-width`/`--max-height` scale
  the video too. `--no-video-poster` skips the poster.
- The same rules apply as for images: up-to-date videos are skipped, and a
  video that isn't smaller than its GIF is reported as `larger-than-input` and
  not written (any stale one is deleted), so the GIF is served as is.
- It needs the `ffmpeg` binary, built with libx264 (MP4) or libvpx-vp9 (WebM),
  on `PATH` or in `LOCALPRESS_FFMPEG`: `brew install ffmpeg`, or
  `apt-get install ffmpeg` on Debian/Ubuntu. The CLI exits 1 with that hint when
  it's missing. ffmpeg is spawned, not bundled.

On the 67 animated GIFs of one real site (23.1 MB), the 49 that animated WebP
could shrink went from 10.4 MB as WebP to 5.2 MB as MP4. Over all 67, the bytes
served dropped from 13.2 MB (WebP where smaller, else GIF) to 6.8 MB (MP4 where
smaller, else GIF).

## Use the engine in a build

The image engine behind `optimize`/`convert`/`resize` is published on its own as
[`@gfargo/localpress-engine`](packages/engine/README.md): plain ESM for Node 22+, no Bun,
WordPress or CLI code. Use it to convert images in a static-site build. `sharp` is a peer dependency.

```bash
npm install @gfargo/localpress-engine sharp
```

```js
import { optimizeImage, AnimatedImageError, UnsupportedFormatError } from '@gfargo/localpress-engine';

const { bytes, before, after } = await optimizeImage(await readFile(src), 'image/png', { toFormat: 'webp', quality: 85 });
await writeFile(src.replace(/\.png$/, '.webp'), bytes); // animated GIF → WebP stays animated
// AnimatedImageError: target can't hold animation. UnsupportedFormatError: e.g. SVG. Skip those files.
```

With the same sharp version and options, the default sharp encoder writes the same bytes as
`localpress optimize`.
It also exports `optimizeLocalFiles`, the folder runner behind `optimize --input/--out` above,
for builds that would rather call a function than spawn the binary. Its `gifToVideo` option is
`--gif-to-video` (needs the system `ffmpeg`; see the
[engine README](packages/engine/README.md#animated-gifs--video-giftovideo)).

## 39+ commands

| Category | Commands |
| ---------- | ---------- |
| **Setup** | `init`, `sites`, `doctor`, `config` |
| **Discovery** | `list`, `show`, `stats`, `audit`, `references`, `briefing` |
| **Processing** | `optimize`, `convert`, `resize`, `remove-bg`, `caption`, `metadata` |
| **AI Vision** | `title`, `describe`, `classify`, `tag`, `vision`, `rename` |
| **Content** | `posts list/show/create/update/delete` |
| **Accessibility** | `a11y` |
| **Migration** | `export`, `import` |
| **Automation** | `watch`, `watch-status` |
| **Server-side** | `regenerate` |
| **Round-trip** | `edit` |
| **Low-level** | `pull`, `push`, `delete` |
| **Time-machine** | `history`, `undo` |
| **Verification** | `verify` |
| **Maintenance** | `update`, `completions` |

All commands accept `--json` for machine-readable output and `--help` for usage details.

---

## AI agent integration (MCP)

localpress ships a built-in [Model Context Protocol](https://modelcontextprotocol.io) server with 52 typed tools. Add it to any MCP host:

```jsonc
// Claude Desktop, Cursor, VS Code, Kiro, etc.
{
  "mcpServers": {
    "localpress": { "command": "localpress", "args": ["mcp"] }
  }
}
```

**Kiro** ([`.kiro/settings/mcp.json`](.kiro/settings/mcp.json), workspace-scoped):

```jsonc
{
  "mcpServers": {
    "localpress": {
      "command": "localpress",
      "args": ["mcp"],
      "autoApprove": ["sites_list", "doctor", "list", "stats", "show", "audit", "site_briefing"]
    }
  }
}
```

`autoApprove` lists read-only tools Kiro can call without a per-call confirmation prompt. WordPress credentials live in localpress's own config (`localpress init`), never in this file — there's nothing to reference via an env var here.

The agent gets typed schemas for every operation — optimize, caption, posts CRUD, accessibility audit, remove-bg, export/import, delete, undo, site briefing, and more.

Structured JSON results, capability discovery via resources, and concurrency control on all bulk operations.

A markdown **skill** (`skill/SKILL.md`) is also available for agents that prefer shelling out to the CLI directly.

### Kiro Birthday Challenge — `site_briefing`

Built for Kiro's birthday-week "Custom MCP Integration" challenge: `site_briefing` is a new MCP tool that answers "what does my WordPress site need today?" in one call. It aggregates every check localpress already knows how to run — unoptimized images, missing alt text, broken content references, orphaned media, and accessibility issues — into a structured summary, then synthesizes a short plain-English triage with a local Ollama text pass (no cloud API). Ask Kiro "what does my WordPress site need today?" and it calls `site_briefing` against a real site and reports back in plain English instead of you running five separate audits yourself.

---

## Key behaviors

- **Safe by default** — bulk ops (`--all`, `--unoptimized`) dry-run unless `--apply` is passed. Explicit IDs execute immediately.
- **Idempotent** — re-running optimize on an already-processed attachment is a no-op (SHA-256 hash comparison).
- **Always undoable** — every destructive op snapshots the original. Restore with `localpress undo`.
- **Named profiles** — `localpress config set-profile hero --quality 75 --format webp --max-width 1920` then `optimize --profile hero`.
- **Replace-in-place** — tries WP-CLI over SSH first, falls back gracefully. `--strict` fails instead of falling back.
- **Two encoders** — sharp (default, native libvips) or jSquash WASM codecs (`--encoder jsquash`) for OxiPNG-level PNG compression.
- **Multilingual captions** — `caption --language French` generates alt text in any language the Ollama model supports.
- **Posts & pages** — full CRUD for posts, pages, and custom post types. Create drafts, publish, update content, manage categories/tags.
- **Accessibility audit** — `a11y` checks heading hierarchy, generic link text, missing img alt, and empty links across all published content.
- **Site briefing** — `briefing` (and the `site_briefing` MCP tool) rolls up every check above into one summary plus a plain-English Ollama narrative, cached per-site for fast repeat calls (`--fresh` forces a live re-scan).

---

## Architecture

```text
┌──────────────────┐    ┌──────────────────┐    ┌─────────────────┐
│  MCP Server (52  │───▶│  localpress CLI  │───▶│  Remote WP site │
│  tools) / Skill  │    │  (TS + Bun)      │    │  (REST / SSH)   │
└──────────────────┘    └──────────────────┘    └─────────────────┘
                                │
                        ┌───────┴────────┐
                        │  Engine layer  │
                        │  sharp/jsquash │
                        │  ONNX Runtime  │
                        │  Ollama vision │
                        │  SQLite state  │
                        └───────┬────────┘
                        ┌───────┴────────┐
                        │ Adapter layer  │
                        │ REST | WP-CLI  │
                        └────────────────┘
```

---

## Background removal models

| Model | Size | Quality | License |
| ------- | ------ | --------- | --------- |
| `birefnet-lite` | ~224 MB | Best edges; slowest (~7-15s/image) | MIT |
| `isnet-general-use` (default) | ~176 MB | Best all-rounder (~4s/image) | Apache-2.0 |
| `u2net` | ~176 MB | General purpose; weak on portraits | Apache-2.0 |
| `silueta` | ~44 MB | Fast; weak on portraits | Apache-2.0 |
| `u2netp` | ~4.7 MB | Fastest (~0.5s/image) | Apache-2.0 |

**On portraits:** `u2net` and `silueta` judge saliency in a way that can discard
low-contrast clothing — a cream sweater against a light background gets dropped,
cutting the subject off at the neck. If you cut out people, prefer the default
`isnet-general-use` or `birefnet-lite`. All five handle products, animals, and
high-contrast subjects well.

Models download on first use. Use `--preview` to adjust in the browser before applying. Or pass `--rembg` to use system Python rembg instead.

---

## Alt-text generation

Requires [Ollama](https://ollama.com) running locally with a vision model:

```bash
ollama pull moondream    # ~1.7 GB, fast
localpress caption --missing-alt --apply
```

No cloud API. No credits. No data leaves your machine. Supports `--language` for non-English output and `--model` to choose between installed vision models.

---

## Development

```bash
bun install              # install deps
bun run dev -- --help    # run CLI from source
bun run typecheck        # tsc --noEmit
bun run lint             # biome check
bun test                 # 1023+ tests (unit + integration + tarball smoke)
bun run build:all        # build tarballs for all 5 platforms
```

---

## Links

- [Website & docs](https://localpress.griffen.codes)
- [Wiki](https://github.com/gfargo/localpress/wiki)
- [v2.0 announcement](docs/blog-post-v2.md)
- [Roadmap ideas](docs/roadmap-ideas.md)
- [Homebrew formula](Formula/localpress.rb)
- [CLAUDE.md](CLAUDE.md) — implementation status and conventions

---

## License

MIT. See [`LICENSE`](LICENSE).
