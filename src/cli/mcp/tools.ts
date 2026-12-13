/**
 * MCP tool definitions for localpress.
 *
 * Each tool maps to one CLI command. The schema describes the JSON shape the
 * agent sends; we translate that into CLI argv and invoke the same binary
 * recursively (see `invoke.ts`).
 *
 * Schema philosophy: keep input args close to the CLI flag names so the
 * skill/docs remain a single source of truth. Camel-case in the JSON,
 * kebab-case on the wire.
 */

import { randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { type CliResult, invokeCli } from './invoke.ts';

/**
 * Common args every tool accepts.
 * `site` is optional — when omitted, the CLI uses the active site from config.
 */
const commonSiteArg = {
  site: z
    .string()
    .optional()
    .describe(
      'Override the active site for this call. When omitted, uses the active site from config.',
    ),
};

type ArgMap = Record<string, unknown>;

/** Push a boolean flag onto argv if truthy. */
function flag(argv: string[], name: string, value: unknown): void {
  if (value === true) argv.push(name);
}

/** Push `--name <value>` onto argv if value is defined. */
function opt(argv: string[], name: string, value: unknown): void {
  if (value === undefined || value === null || value === '') return;
  argv.push(name, String(value));
}

/** Push positional IDs onto argv. */
function ids(argv: string[], value: unknown): void {
  if (Array.isArray(value)) {
    for (const id of value) argv.push(String(id));
  } else if (typeof value === 'number' || typeof value === 'string') {
    argv.push(String(value));
  }
}

/**
 * Shape a CLI invocation result into an MCP tool response.
 *
 * Several commands (a11y, caption, delete, metadata, classify, regenerate,
 * ...) print a complete, trustworthy `--json` payload and *then* exit
 * non-zero as a deliberate partial-failure signal. Treating every non-zero
 * exit as a hard error buries that payload in a text blob and breaks
 * structured consumption precisely when it matters most. So: attach
 * `structuredContent` whenever stdout parses to a usable object, regardless
 * of exit code, and only set `isError` when there is no parseable payload to
 * fall back on.
 */
export function shapeCliResponse(result: Pick<CliResult, 'ok' | 'stdout' | 'stderr' | 'exitCode'>) {
  // Only a non-array object is a "trustworthy payload" for the purposes of
  // overriding a non-zero exit code — matches resolveChunkOutput's array
  // handling below, so a failed run's NDJSON/array stdout doesn't get
  // silently wrapped into a misleadingly-successful { items } response.
  const isUsableObject =
    typeof result.stdout === 'object' && result.stdout !== null && !Array.isArray(result.stdout);

  if (!result.ok && !isUsableObject) {
    return {
      isError: true as const,
      content: [
        {
          type: 'text' as const,
          text:
            typeof result.stdout === 'string'
              ? `${result.stderr || result.stdout || 'CLI exited with error'} (exit ${result.exitCode})`
              : `${result.stderr || 'CLI exited with error'} (exit ${result.exitCode})\n\n${JSON.stringify(result.stdout, null, 2)}`,
        },
      ],
    };
  }

  // Success, or a non-zero exit that still printed a trustworthy JSON object
  // (deliberate partial-failure signal). Attach structuredContent; note the
  // non-zero exit in the text so the signal isn't silently lost.
  // structuredContent must be a record (object), not an array — wrap arrays
  // in { items: [...] } to satisfy the MCP protocol.
  let structured: Record<string, unknown> | undefined;
  if (typeof result.stdout === 'object' && result.stdout !== null) {
    structured = Array.isArray(result.stdout)
      ? { items: result.stdout }
      : (result.stdout as Record<string, unknown>);
  }

  const textContent =
    typeof result.stdout === 'string' ? result.stdout : JSON.stringify(result.stdout, null, 2);
  const parts = [textContent];
  if (!result.ok)
    parts.push(`--- exit ${result.exitCode} (partial failure — see JSON payload) ---`);
  if (result.stderr) parts.push(`--- stderr ---\n${result.stderr}`);

  return {
    content: [{ type: 'text' as const, text: parts.join('\n\n') }],
    structuredContent: structured,
  };
}

/** Run a CLI command and shape the response for MCP. */
async function runCli(args: string[], site?: string, concurrency?: number) {
  const result = await invokeCli({ args, site, concurrency });
  return shapeCliResponse(result);
}

/**
 * Run a CLI command whose content argument may be large. Linux caps a single
 * argv element at 128 KiB (MAX_ARG_STRLEN), so large Gutenberg/base64/SVG
 * content is written to a temp file and passed via `--content-file` instead
 * of inline `--content`.
 */
async function runCliWithContent(argv: string[], content: unknown, site?: string) {
  if (typeof content !== 'string') return runCli(argv, site);
  const file = join(tmpdir(), `localpress-mcp-content-${randomUUID()}.html`);
  writeFileSync(file, content, 'utf-8');
  try {
    argv.push('--content-file', file);
    return await runCli(argv, site);
  } finally {
    try {
      unlinkSync(file);
    } catch {
      // best effort cleanup
    }
  }
}

/**
 * Chunk size for batched processing. Keeps each CLI invocation under ~60s
 * even for large images (5 × ~12s worst case).
 */
const BATCH_CHUNK_SIZE = 5;

/**
 * Merge per-chunk `--json` outputs from a batched CLI run into a single
 * object, generically — no command-specific field list. `results` arrays are
 * concatenated; every other numeric field present is summed; every other
 * boolean field is OR'd across chunks. This way each command's native JSON
 * contract (e.g. caption's `dryRun`/`skipped`, optimize's `totalSavedBytes`)
 * is preserved rather than coerced into one shared shape.
 *
 * `changes` (the standardized dry-run block, see `dryRunPayload()` in
 * run-mode.ts) gets its own merge: `count` sums and `items` concatenates
 * across chunks, `operation`/`fields` are taken from the first chunk that has
 * them. Without this, `changes` — being a plain object — would fall into the
 * catch-all "first chunk wins" branch below and silently under-report a
 * batched dry-run's full pending change set.
 */
export function mergeBatchedOutputs(
  outputs: Array<Record<string, unknown>>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  const allResults: unknown[] = [];

  for (const out of outputs) {
    for (const [key, value] of Object.entries(out)) {
      if (key === 'results') {
        if (Array.isArray(value)) allResults.push(...value);
        continue;
      }
      if (key === 'changes' && isPlainObject(value)) {
        merged.changes = mergeChanges(merged.changes, value);
        continue;
      }
      if (typeof value === 'number') {
        merged[key] = ((merged[key] as number) ?? 0) + value;
      } else if (typeof value === 'boolean') {
        merged[key] = (merged[key] as boolean | undefined) || value;
      } else if (!(key in merged)) {
        merged[key] = value;
      }
    }
  }

  merged.results = allResults;
  return merged;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergeChanges(existing: unknown, next: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(existing)) return { ...next };

  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(next)) {
    if (key === 'count' && typeof value === 'number') {
      merged.count = ((merged.count as number) ?? 0) + value;
    } else if (key === 'items' && Array.isArray(value)) {
      merged.items = Array.isArray(merged.items) ? [...merged.items, ...value] : [...value];
    } else if (!(key in merged)) {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * Decide what to feed the merger for one chunk's CLI result.
 *
 * `optimize`/`caption` print their full `--json` result (processed/failures/
 * results) and *then* call `process.exit(1)` whenever any item in the chunk
 * failed (see optimize.ts:782, caption.ts's equivalent) — so a non-zero exit
 * code does not mean the printed JSON is untrustworthy. We must parse and
 * merge that JSON regardless of exit code, or we silently drop successful
 * results that already happened on the live site. Only fall back to a
 * synthetic `{ failures: chunkSize }` when there's no parseable JSON object
 * to trust (hard crash, timeout, stderr-only error).
 */
export function resolveChunkOutput(
  result: Pick<CliResult, 'ok' | 'stdout' | 'exitCode'>,
  chunkSize: number,
  batchNumber: number,
): { output: Record<string, unknown>; stderrNote?: string } {
  if (
    typeof result.stdout === 'object' &&
    result.stdout !== null &&
    !Array.isArray(result.stdout)
  ) {
    const output = result.stdout as Record<string, unknown>;
    return result.ok
      ? { output }
      : {
          output,
          stderrNote: `Batch ${batchNumber} exited ${result.exitCode} (partial failure — counts derived from JSON)`,
        };
  }

  return {
    output: { failures: chunkSize },
    stderrNote: `Batch ${batchNumber} failed (exit ${result.exitCode})`,
  };
}

/**
 * Run a processing command in batches when many IDs are passed.
 * Splits the ID array into chunks of BATCH_CHUNK_SIZE, invokes the CLI
 * for each chunk sequentially, and merges the JSON results.
 *
 * This prevents MCP timeouts on large batches while preserving the full
 * result set for the agent.
 */
async function runCliBatched(
  buildArgv: (batchIds: number[]) => string[],
  allIds: number[],
  site?: string,
  concurrency?: number,
) {
  // If the batch is small enough, just run it directly.
  if (allIds.length <= BATCH_CHUNK_SIZE) {
    return runCli(buildArgv(allIds), site, concurrency);
  }

  // Split into chunks and process sequentially.
  const chunkOutputs: Array<Record<string, unknown>> = [];
  let allStderr = '';

  for (let i = 0; i < allIds.length; i += BATCH_CHUNK_SIZE) {
    const chunk = allIds.slice(i, i + BATCH_CHUNK_SIZE);
    const result = await invokeCli({ args: buildArgv(chunk), site, concurrency });

    if (result.stderr) allStderr += `${result.stderr}\n`;

    const { output, stderrNote } = resolveChunkOutput(
      result,
      chunk.length,
      Math.floor(i / BATCH_CHUNK_SIZE) + 1,
    );
    if (stderrNote) allStderr += `${stderrNote}\n`;
    chunkOutputs.push(output);
  }

  const merged = mergeBatchedOutputs(chunkOutputs);

  const textContent = JSON.stringify(merged, null, 2);
  const fullText = allStderr.trim()
    ? `${textContent}\n\n--- stderr ---\n${allStderr.trim()}`
    : textContent;

  return {
    content: [{ type: 'text' as const, text: fullText }],
    structuredContent: merged,
  };
}

export function registerTools(server: McpServer): void {
  // ---------------------------------------------------------------------------
  // Setup & configuration
  // ---------------------------------------------------------------------------

  server.registerTool(
    'sites_list',
    {
      title: 'List configured sites',
      description:
        'List all WordPress sites configured for localpress, with the active one marked.',
      inputSchema: {},
    },
    async () => runCli(['sites']),
  );

  server.registerTool(
    'sites_use',
    {
      title: 'Switch active site',
      description: 'Make the named site the active one for subsequent operations.',
      inputSchema: {
        name: z.string().describe('Name of the site to activate. Must match one from sites_list.'),
      },
    },
    async ({ name }) => runCli(['sites', 'use', name as string]),
  );

  server.registerTool(
    'sites_add',
    {
      title: 'Add a WordPress site',
      description:
        'Register a new WordPress site non-interactively. Requires an Application Password.',
      inputSchema: {
        url: z.string().describe('Site URL (https://example.com)'),
        username: z.string().describe('WordPress username'),
        appPassword: z.string().describe('WordPress Application Password'),
        name: z.string().optional().describe('Site name (defaults to hostname)'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['sites', 'add', a.url as string];
      opt(argv, '--username', a.username);
      opt(argv, '--app-password', a.appPassword);
      opt(argv, '--name', a.name);
      return runCli(argv);
    },
  );

  server.registerTool(
    'sites_remove',
    {
      title: 'Remove a site',
      description:
        'Remove a configured site and its local SQLite database. Does not touch WordPress.',
      inputSchema: {
        name: z.string().describe('Site name to remove'),
        keepDb: z.boolean().optional().describe('Preserve the local SQLite database file'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['sites', 'remove', a.name as string];
      flag(argv, '--keep-db', a.keepDb);
      return runCli(argv);
    },
  );

  server.registerTool(
    'sites_run',
    {
      title: 'Run a localpress command across multiple sites',
      description:
        'Run an arbitrary localpress subcommand (e.g. "audit --missing-alt") against every configured site or a chosen subset, and return each site\'s result. This is a passthrough meta-tool — it widens the agent\'s reachable surface to any CLI subcommand, not just the ones exposed as MCP tools. Cannot nest another `sites run` call.',
      inputSchema: {
        command: z
          .string()
          .describe('The localpress command string to run, e.g. "audit --missing-alt"'),
        allSites: z.boolean().optional().describe('Run against every configured site'),
        sites: z.string().optional().describe('Comma-separated list of site names'),
        timeout: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Per-site timeout in milliseconds'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['sites', 'run', a.command as string];
      flag(argv, '--all-sites', a.allSites);
      opt(argv, '--sites', a.sites);
      opt(argv, '--timeout', a.timeout);
      return runCli(argv);
    },
  );

  server.registerTool(
    'doctor',
    {
      title: 'Show backend capabilities',
      description:
        'Report which adapters (REST, WP-CLI) are available, which capabilities each provides, and any detected issues.',
      inputSchema: {
        ...commonSiteArg,
        allSites: z.boolean().optional().describe('Show capabilities for every configured site'),
        plugins: z.boolean().optional().describe('Probe for relevant WordPress plugins'),
        fix: z.boolean().optional().describe('Attempt auto-remediation of detected issues'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['doctor'];
      flag(argv, '--all-sites', a.allSites);
      flag(argv, '--plugins', a.plugins);
      flag(argv, '--fix', a.fix);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'config_get',
    {
      title: 'Read a config value',
      description: 'Read a single config value by dotted key (e.g. `defaults.quality`).',
      inputSchema: {
        key: z.string().describe('Dotted config key, e.g. `defaults.quality` or `activeSite`'),
      },
    },
    async ({ key }) => runCli(['config', 'get', key as string]),
  );

  server.registerTool(
    'config_set',
    {
      title: 'Write a config value',
      description:
        'Set a config value by dotted key. Use sparingly — credentials should be added via sites_add.',
      inputSchema: {
        key: z.string().describe('Dotted config key'),
        value: z.string().describe('New value (will be parsed as JSON when possible)'),
      },
    },
    async ({ key, value }) => runCli(['config', 'set', key as string, value as string]),
  );

  server.registerTool(
    'config_list_profiles',
    {
      title: 'List optimization profiles',
      description: 'List all named optimization profiles defined in config.',
      inputSchema: {},
    },
    async () => runCli(['config', 'list-profiles']),
  );

  server.registerTool(
    'config_get_profile',
    {
      title: 'Get a named profile',
      description: 'Read the settings for a single named optimization profile.',
      inputSchema: {
        name: z.string().describe('Profile name'),
      },
    },
    async ({ name }) => runCli(['config', 'get-profile', name as string]),
  );

  server.registerTool(
    'config_set_profile',
    {
      title: 'Create or update a profile',
      description: 'Create or update a reusable optimization profile.',
      inputSchema: {
        name: z.string().describe('Profile name'),
        quality: z.number().int().min(1).max(100).optional(),
        format: z.enum(['webp', 'avif', 'jpeg', 'png']).optional(),
        maxWidth: z.number().int().positive().optional(),
        maxHeight: z.number().int().positive().optional(),
        encoder: z.enum(['sharp', 'jsquash']).optional(),
        stripMetadata: z.boolean().optional(),
        description: z.string().optional(),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['config', 'set-profile', a.name as string];
      opt(argv, '--quality', a.quality);
      opt(argv, '--format', a.format);
      opt(argv, '--max-width', a.maxWidth);
      opt(argv, '--max-height', a.maxHeight);
      opt(argv, '--encoder', a.encoder);
      flag(argv, '--strip-metadata', a.stripMetadata);
      opt(argv, '--description', a.description);
      return runCli(argv);
    },
  );

  server.registerTool(
    'config_list',
    {
      title: 'Print the full config',
      description: 'Print the full config (app passwords are redacted).',
      inputSchema: {},
    },
    async () => runCli(['config', 'list']),
  );

  server.registerTool(
    'config_remove_profile',
    {
      title: 'Delete a named profile',
      description: 'Delete a named optimization profile.',
      inputSchema: {
        name: z.string().describe('Profile name'),
      },
    },
    async ({ name }) => runCli(['config', 'remove-profile', name as string]),
  );

  // ---------------------------------------------------------------------------
  // Discovery
  // ---------------------------------------------------------------------------

  server.registerTool(
    'list',
    {
      title: 'List media items',
      description:
        "List media in the active site's library. Filters compose: unoptimized, type, size, post association, date range, free-text search.",
      inputSchema: {
        ...commonSiteArg,
        unoptimized: z.boolean().optional().describe("Only items localpress hasn't processed yet"),
        type: z.string().optional().describe('MIME type filter (e.g. image/jpeg)'),
        post: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Attachments associated with a specific post'),
        since: z.string().optional().describe('ISO date — only items uploaded since this date'),
        largerThan: z.number().int().positive().optional().describe('Minimum size in bytes'),
        search: z
          .string()
          .optional()
          .describe('Free-text search across filename and title (WP REST native `?search=`)'),
        limit: z.number().int().positive().max(100).optional().describe('Items per page'),
        page: z.number().int().positive().optional().describe('Page number'),
        sort: z.enum(['date', 'name', 'size', 'id']).optional(),
        order: z.enum(['asc', 'desc']).optional(),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['list'];
      flag(argv, '--unoptimized', a.unoptimized);
      opt(argv, '--type', a.type);
      opt(argv, '--post', a.post);
      opt(argv, '--since', a.since);
      opt(argv, '--larger-than', a.largerThan);
      opt(argv, '--search', a.search);
      opt(argv, '--limit', a.limit);
      opt(argv, '--page', a.page);
      opt(argv, '--sort', a.sort);
      opt(argv, '--order', a.order);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'show',
    {
      title: 'Show attachment details',
      description:
        'Fetch full details for a specific attachment, including registered sizes and processing history.',
      inputSchema: {
        ...commonSiteArg,
        id: z.number().int().positive().describe('Attachment ID'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      return runCli(['show', String(a.id)], a.site as string | undefined);
    },
  );

  server.registerTool(
    'stats',
    {
      title: 'Cumulative processing stats',
      description:
        'Library health dashboard: total bytes saved, optimized %, format breakdown, recent operations.',
      inputSchema: {
        ...commonSiteArg,
        allSites: z.boolean().optional().describe('Show stats for every configured site'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['stats'];
      flag(argv, '--all-sites', a.allSites);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'audit',
    {
      title: 'Audit the media library',
      description:
        'Find issues: unoptimized, oversized, missing alt text, oversized for display, duplicates, broken references, orphans. Optional Ollama vision checks: quality (blurry/low-contrast) and ocrText (substring search inside images).',
      inputSchema: {
        ...commonSiteArg,
        unoptimized: z.boolean().optional(),
        large: z.boolean().optional(),
        unattached: z
          .boolean()
          .optional()
          .describe('Flag attachments not associated with any post'),
        missingAlt: z.boolean().optional(),
        displaySize: z.boolean().optional(),
        duplicates: z.boolean().optional(),
        brokenRefs: z.boolean().optional(),
        orphans: z.boolean().optional(),
        quality: z
          .boolean()
          .optional()
          .describe(
            'Vision-based quality check (blurry/low-contrast); requires Ollama; slow (~10s/image)',
          ),
        ocrText: z
          .string()
          .optional()
          .describe('Find images that visually contain this text (Ollama vision; slow)'),
        threshold: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Size threshold in bytes for --large'),
        maxUnoptimizedBytes: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            'CI gate: exit non-zero (code 7) if total unoptimized bytes exceed this budget',
          ),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['audit'];
      flag(argv, '--unoptimized', a.unoptimized);
      flag(argv, '--large', a.large);
      flag(argv, '--unattached', a.unattached);
      flag(argv, '--missing-alt', a.missingAlt);
      flag(argv, '--display-size', a.displaySize);
      flag(argv, '--duplicates', a.duplicates);
      flag(argv, '--broken-refs', a.brokenRefs);
      flag(argv, '--orphans', a.orphans);
      flag(argv, '--quality', a.quality);
      opt(argv, '--ocr-text', a.ocrText);
      opt(argv, '--threshold', a.threshold);
      opt(argv, '--max-unoptimized-bytes', a.maxUnoptimizedBytes);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'references',
    {
      title: 'Find references to an attachment (read) / rewrite all references (destructive write)',
      description:
        'Without `updateTo`: read-only scan — returns every post, page, or custom-post where attachment <id> appears (featured image, inline URL, Gutenberg block ID).\n\n' +
        'With `updateTo`: **DESTRUCTIVE site-wide rewrite**. Without `confirm: true`, always runs as a dry-run preview — nothing is written. Rewrites, once confirmed:\n' +
        '  1. `_thumbnail_id` postmeta rows (raw SQL UPDATE — not transactional)\n' +
        '  2. All URLs across every database table (`wp search-replace --precise`)\n' +
        '  3. Gutenberg block IDs in `post_content` (regex search-replace)\n\n' +
        'This rewrite is **NOT transactional** — a mid-run failure leaves a partial rewrite. ' +
        'It requires WP-CLI over SSH. Run without `confirm` first to preview the scope, then pass `confirm: true` to execute.',
      inputSchema: {
        ...commonSiteArg,
        id: z.number().int().positive(),
        scope: z
          .enum(['fast', 'full'])
          .optional()
          .describe('fast (REST) or full (WP-CLI required)'),
        updateTo: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'DESTRUCTIVE: rewrite every reference (featured images, inline URLs across ALL tables, and Gutenberg block IDs in post_content) to point at this attachment ID. ' +
              'NOT transactional — a mid-run failure leaves a partial rewrite. Requires WP-CLI over SSH. ' +
              'Requires `confirm: true` to actually execute; without it, runs as a dry-run preview.',
          ),
        confirm: z
          .boolean()
          .optional()
          .describe(
            'Required alongside `updateTo` to execute the rewrite. Without it, an `updateTo` call always runs as a dry-run preview, regardless of `dryRun`.',
          ),
        dryRun: z
          .boolean()
          .optional()
          .describe(
            'Force a dry-run preview of the `updateTo` rewrite even when `confirm: true` is set. Has no effect without `updateTo`.',
          ),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['references', String(a.id)];
      opt(argv, '--scope', a.scope);
      if (a.updateTo !== undefined) {
        opt(argv, '--update-to', a.updateTo);
        const previewOnly = a.confirm !== true || a.dryRun === true;
        flag(argv, '--dry-run', previewOnly);
      }
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'verify',
    {
      title: 'Verify writes landed (local DB ↔ remote WordPress)',
      description:
        "Cross-check localpress's local SQLite state against live WordPress for one or more attachments: mime type, size, dimensions, and (with hash=true) a SHA-256 of the remote file. " +
        'Answers "did my writes actually land / did another plugin re-process my image?". Read-only. ' +
        'Reports drift as data — a drift/missing/unreachable/unverified result is a normal successful response, not an error. ' +
        'An attachment is only reported missing-remote when WordPress confirms it is gone (HTTP 404, or a WP-CLI not-found error on SSH-backed sites); connectivity failures, bad credentials, 401/403/5xx, and other WP-CLI/SSH errors are reported as unreachable instead.',
      inputSchema: {
        ...commonSiteArg,
        ids: z
          .array(z.number().int().positive())
          .optional()
          .describe(
            'Attachment IDs to verify. Omit and set all=true to verify everything tracked locally.',
          ),
        all: z.boolean().optional().describe('Verify all locally-tracked attachments'),
        hash: z
          .boolean()
          .optional()
          .describe(
            'Also download each remote file and compare its SHA-256 (slower, but catches silent re-uploads)',
          ),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['verify'];
      ids(argv, a.ids);
      flag(argv, '--hash', a.hash);
      flag(argv, '--all', a.all);

      // verify exits 1 whenever it finds drift/missing/unverified attachments
      // — that's a *successful* verification with findings, not a tool error.
      // Parse the JSON regardless of exit code; only fall back to isError when
      // there's no parseable JSON object (usage error / crash).
      const result = await invokeCli({ args: argv, site: a.site as string | undefined });
      if (
        typeof result.stdout === 'object' &&
        result.stdout !== null &&
        !Array.isArray(result.stdout)
      ) {
        const structured = result.stdout as Record<string, unknown>;
        const text = JSON.stringify(structured, null, 2);
        return {
          content: [
            {
              type: 'text' as const,
              text: result.stderr ? `${text}\n\n--- stderr ---\n${result.stderr}` : text,
            },
          ],
          structuredContent: structured,
        };
      }
      return {
        isError: true as const,
        content: [
          {
            type: 'text' as const,
            text: `${result.stderr || 'verify failed'} (exit ${result.exitCode})`,
          },
        ],
      };
    },
  );

  // ---------------------------------------------------------------------------
  // Processing
  // ---------------------------------------------------------------------------

  server.registerTool(
    'optimize',
    {
      title: 'Optimize images',
      description:
        'Compress images using the local image engine. Bulk modes (--unoptimized, --all) are dry-run by default; pass apply=true to execute. With input+out it optimizes local files instead (no site, no network): mirrors the input tree under out, writing foo.png as foo.png.webp, skipping up-to-date outputs, SVGs, animated-to-still conversions and larger results. gifToVideo turns animated GIFs into MP4/WebM with a poster; results then carry video.width/height/poster.',
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()).optional().describe('Specific attachment IDs'),
        input: z
          .array(z.string())
          .optional()
          .describe(
            'Local-files mode: files or folders to optimize from disk (requires out; no WordPress site involved)',
          ),
        out: z
          .string()
          .optional()
          .describe('Local-files mode: output folder that mirrors the input tree'),
        gifToVideo: z
          .enum(['mp4', 'webm'])
          .optional()
          .describe(
            'Local-files mode: turn animated GIFs into a muted looping video (mp4 = H.264, webm = VP9) plus a first-frame poster (foo.gif.mp4, foo.gif.poster.webp); stills still follow `to`. Needs ffmpeg.',
          ),
        videoCrf: z
          .number()
          .int()
          .min(0)
          .max(63)
          .optional()
          .describe(
            'Local-files mode, with gifToVideo: video CRF, lower = better (default 23 mp4, 31 webm)',
          ),
        videoBackground: z
          .string()
          .optional()
          .describe(
            'Local-files mode, with gifToVideo: colour GIF transparency is flattened onto (default #ffffff)',
          ),
        videoPoster: z
          .boolean()
          .optional()
          .describe('Local-files mode, with gifToVideo: set false to skip the poster image'),
        unoptimized: z.boolean().optional().describe('Process all unoptimized items'),
        all: z.boolean().optional().describe('Process every attachment'),
        quality: z.number().int().min(1).max(100).optional(),
        to: z
          .enum(['webp', 'avif', 'jpeg', 'png'])
          .optional()
          .describe(
            'Convert during optimization: webp, avif, jpeg, or png. Defaults to the source format when omitted.',
          ),
        maxWidth: z.number().int().positive().optional(),
        maxHeight: z.number().int().positive().optional(),
        encoder: z.enum(['sharp', 'jsquash']).optional(),
        profile: z.string().optional().describe('Use a named profile from config'),
        stripMetadata: z.boolean().optional(),
        force: z
          .boolean()
          .optional()
          .describe('Bypass the idempotency skip and re-process even if already up to date'),
        targetSize: z
          .string()
          .optional()
          .describe('Binary-search quality to hit this output size (e.g. "100kb", "1mb")'),
        mode: z
          .enum(['lossy', 'lossless'])
          .optional()
          .describe('Compression mode (default: lossy for jpeg/webp/avif, lossless for png)'),
        largerThan: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Only attachments larger than this many bytes (works with --all)'),
        keepOriginal: z
          .boolean()
          .optional()
          .describe('Do not replace; save the optimized copy as a separate attachment'),
        replaceInPlace: z
          .boolean()
          .optional()
          .describe(
            'Set false to always upload as a new attachment, never attempt true replacement (--no-replace-in-place)',
          ),
        regenerateThumbnails: z
          .boolean()
          .optional()
          .describe('Regenerate WordPress thumbnails after replace-in-place (slower)'),
        apply: z.boolean().optional().describe('Opt out of dry-run for bulk ops'),
        dryRun: z
          .boolean()
          .optional()
          .describe('Force a dry-run preview, even for explicit IDs (which execute by default)'),
        concurrency: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Parallel workers for bulk ops (default: CPU count - 1)'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['optimize'];
      ids(argv, a.ids);
      if (Array.isArray(a.input) && a.input.length > 0) {
        argv.push('--input', ...(a.input as string[]));
      }
      opt(argv, '--out', a.out);
      opt(argv, '--gif-to-video', a.gifToVideo);
      opt(argv, '--video-crf', a.videoCrf);
      opt(argv, '--video-background', a.videoBackground);
      if (a.videoPoster === false) argv.push('--no-video-poster');
      flag(argv, '--unoptimized', a.unoptimized);
      flag(argv, '--all', a.all);
      opt(argv, '--quality', a.quality);
      opt(argv, '--to', a.to);
      opt(argv, '--max-width', a.maxWidth);
      opt(argv, '--max-height', a.maxHeight);
      opt(argv, '--encoder', a.encoder);
      opt(argv, '--profile', a.profile);
      if (a.stripMetadata === true) argv.push('--strip-metadata');
      else if (a.stripMetadata === false) argv.push('--no-strip-metadata');
      flag(argv, '--force', a.force);
      opt(argv, '--target-size', a.targetSize);
      opt(argv, '--mode', a.mode);
      opt(argv, '--larger-than', a.largerThan);
      flag(argv, '--keep-original', a.keepOriginal);
      if (a.replaceInPlace === false) argv.push('--no-replace-in-place');
      flag(argv, '--regenerate-thumbnails', a.regenerateThumbnails);
      flag(argv, '--apply', a.apply);
      flag(argv, '--dry-run', a.dryRun);

      // Use batched processing for explicit IDs to avoid timeouts on large sets.
      // Dry-runs do no per-image processing, so the timeout batching guards
      // against can't happen here — run them as a single call so the
      // `changes` block covers every ID instead of just the first chunk.
      const idArray = Array.isArray(a.ids) ? (a.ids as number[]) : [];
      if (idArray.length > BATCH_CHUNK_SIZE && a.dryRun !== true) {
        return runCliBatched(
          (batchIds) => {
            const bArgv = ['optimize', ...batchIds.map(String)];
            opt(bArgv, '--quality', a.quality);
            opt(bArgv, '--to', a.to);
            opt(bArgv, '--max-width', a.maxWidth);
            opt(bArgv, '--max-height', a.maxHeight);
            opt(bArgv, '--encoder', a.encoder);
            opt(bArgv, '--profile', a.profile);
            if (a.stripMetadata === true) bArgv.push('--strip-metadata');
            else if (a.stripMetadata === false) bArgv.push('--no-strip-metadata');
            flag(bArgv, '--force', a.force);
            opt(bArgv, '--target-size', a.targetSize);
            opt(bArgv, '--mode', a.mode);
            opt(bArgv, '--larger-than', a.largerThan);
            flag(bArgv, '--keep-original', a.keepOriginal);
            if (a.replaceInPlace === false) bArgv.push('--no-replace-in-place');
            flag(bArgv, '--regenerate-thumbnails', a.regenerateThumbnails);
            return bArgv;
          },
          idArray,
          a.site as string | undefined,
          a.concurrency as number | undefined,
        );
      }

      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'convert',
    {
      title: 'Convert image format',
      description: 'Convert attachments to a different format (webp, avif, jpeg, png).',
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()).optional(),
        to: z.enum(['webp', 'avif', 'jpeg', 'png']).describe('Target format'),
        quality: z.number().int().min(1).max(100).optional(),
        keepOriginal: z
          .boolean()
          .optional()
          .describe('Upload as a new attachment instead of replacing'),
        apply: z.boolean().optional(),
        dryRun: z.boolean().optional().describe('Preview without executing'),
        concurrency: z.number().int().positive().optional().describe('Parallel workers'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['convert'];
      ids(argv, a.ids);
      opt(argv, '--to', a.to);
      opt(argv, '--quality', a.quality);
      flag(argv, '--keep-original', a.keepOriginal);
      flag(argv, '--apply', a.apply);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'resize',
    {
      title: 'Resize images',
      description:
        'Resize attachments with a max-width or max-height constraint (aspect-preserving).',
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()).optional(),
        maxWidth: z.number().int().positive().optional(),
        maxHeight: z.number().int().positive().optional(),
        quality: z.number().int().min(1).max(100).optional(),
        keepOriginal: z
          .boolean()
          .optional()
          .describe('Upload as a new attachment instead of replacing'),
        apply: z.boolean().optional(),
        dryRun: z.boolean().optional().describe('Preview without executing'),
        concurrency: z.number().int().positive().optional().describe('Parallel workers'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['resize'];
      ids(argv, a.ids);
      opt(argv, '--max-width', a.maxWidth);
      opt(argv, '--max-height', a.maxHeight);
      opt(argv, '--quality', a.quality);
      flag(argv, '--keep-original', a.keepOriginal);
      flag(argv, '--apply', a.apply);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'remove_bg',
    {
      title: 'Remove image background',
      description:
        'Remove background using a local AI model. Available models: birefnet-lite (best edges, ~224MB), isnet-general-use (default, ~176MB), u2net, silueta, u2netp (fastest, ~4.7MB). Note: u2net and silueta can drop low-contrast clothing on portraits.',
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()),
        model: z
          .enum(['birefnet-lite', 'isnet-general-use', 'u2net', 'silueta', 'u2netp'])
          .optional(),
        bg: z
          .string()
          .optional()
          .describe('Background fill color (e.g. "#ffffff") instead of transparency'),
        trim: z.boolean().optional().describe('Trim transparent borders from the PNG result'),
        keepOriginal: z
          .boolean()
          .optional()
          .describe('Upload the result as a new attachment instead of replacing the source'),
        listModels: z.boolean().optional().describe('Show available models and exit'),
        rembg: z.boolean().optional().describe('Use system Python rembg instead of built-in ONNX'),
        rembgModel: z.string().optional().describe('Model name when using --rembg'),
        apply: z.boolean().optional(),
        dryRun: z.boolean().optional().describe('Preview without executing'),
        concurrency: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Parallel workers (capped at 2 to limit model memory use)'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['remove-bg'];
      ids(argv, a.ids);
      opt(argv, '--model', a.model);
      opt(argv, '--bg', a.bg);
      flag(argv, '--trim', a.trim);
      flag(argv, '--keep-original', a.keepOriginal);
      flag(argv, '--list-models', a.listModels);
      flag(argv, '--rembg', a.rembg);
      opt(argv, '--rembg-model', a.rembgModel);
      flag(argv, '--apply', a.apply);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'caption',
    {
      title: 'Generate alt text (AI)',
      description:
        'Generate alt text using a local Ollama vision model. Requires Ollama running at http://localhost:11434 with a vision model pulled (e.g. `ollama pull moondream` or `ollama pull llava-llama3`). Default model is moondream — pass model param to use a different one.',
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()).optional(),
        missingAlt: z
          .boolean()
          .optional()
          .describe('Caption everything currently missing alt text'),
        all: z.boolean().optional(),
        model: z.string().optional().describe('Ollama model name (default: moondream)'),
        fallbackModel: z
          .string()
          .optional()
          .describe('Retry with this model if the primary model returns garbage output'),
        prompt: z.string().optional().describe('Custom captioning prompt'),
        ollamaUrl: z
          .string()
          .optional()
          .describe('Ollama base URL (default: http://localhost:11434)'),
        language: z.string().optional().describe('Output language (e.g. "Spanish")'),
        overwrite: z.boolean().optional(),
        listModels: z.boolean().optional().describe('List locally available vision models'),
        apply: z.boolean().optional(),
        dryRun: z
          .boolean()
          .optional()
          .describe('Force a dry-run preview, even for explicit IDs (which execute by default)'),
        concurrency: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Parallel workers for bulk captioning'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['caption'];
      ids(argv, a.ids);
      flag(argv, '--missing-alt', a.missingAlt);
      flag(argv, '--all', a.all);
      opt(argv, '--model', a.model);
      opt(argv, '--fallback-model', a.fallbackModel);
      opt(argv, '--prompt', a.prompt);
      opt(argv, '--ollama-url', a.ollamaUrl);
      opt(argv, '--language', a.language);
      flag(argv, '--overwrite', a.overwrite);
      flag(argv, '--list-models', a.listModels);
      flag(argv, '--apply', a.apply);
      flag(argv, '--dry-run', a.dryRun);

      // Batch explicit IDs to avoid timeouts (each image takes 2-30s via Ollama).
      // Dry-runs do no per-image Ollama work, so run them unbatched — the
      // `changes` block then covers every ID instead of just the first chunk.
      const idArray = Array.isArray(a.ids) ? (a.ids as number[]) : [];
      if (idArray.length > BATCH_CHUNK_SIZE && a.dryRun !== true) {
        return runCliBatched(
          (batchIds) => {
            const bArgv = ['caption', ...batchIds.map(String)];
            opt(bArgv, '--model', a.model);
            opt(bArgv, '--fallback-model', a.fallbackModel);
            opt(bArgv, '--prompt', a.prompt);
            opt(bArgv, '--ollama-url', a.ollamaUrl);
            opt(bArgv, '--language', a.language);
            flag(bArgv, '--overwrite', a.overwrite);
            return bArgv;
          },
          idArray,
          a.site as string | undefined,
          a.concurrency as number | undefined,
        );
      }

      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'generate_title',
    {
      title: 'Generate WP title (AI)',
      description:
        'Generate a short 3-7 word noun-phrase title for one or more attachments and write it to the WP post_title field. Companion to caption (alt text) and describe (long description). Bulk via --missing-title (auto-detects machine-generated names like Screenshot-…, IMG_…, DSC-…) or --all. Dry-run unless apply=true.',
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()).optional(),
        missingTitle: z
          .boolean()
          .optional()
          .describe('Only items whose title looks auto-generated (Screenshot-…, IMG_…, etc.)'),
        all: z.boolean().optional(),
        model: z.string().optional(),
        fallbackModel: z
          .string()
          .optional()
          .describe('Retry with this model if the primary model returns garbage output'),
        language: z.string().optional(),
        overwrite: z.boolean().optional(),
        apply: z.boolean().optional(),
        dryRun: z
          .boolean()
          .optional()
          .describe('Force a dry-run preview, even for explicit IDs (which execute by default)'),
        concurrency: z.number().int().positive().optional(),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['title'];
      ids(argv, a.ids);
      flag(argv, '--missing-title', a.missingTitle);
      flag(argv, '--all', a.all);
      opt(argv, '--model', a.model);
      opt(argv, '--fallback-model', a.fallbackModel);
      opt(argv, '--language', a.language);
      flag(argv, '--overwrite', a.overwrite);
      flag(argv, '--apply', a.apply);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'generate_description',
    {
      title: 'Generate WP description (AI)',
      description:
        'Generate a 2-3 sentence description for one or more attachments and write it to the WP description field. Useful for gallery captions and attachment-page SEO. Bulk via --missing-description or --all. Dry-run unless apply=true.',
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()).optional(),
        missingDescription: z
          .boolean()
          .optional()
          .describe('Only items currently lacking a description'),
        all: z.boolean().optional(),
        model: z.string().optional(),
        fallbackModel: z
          .string()
          .optional()
          .describe('Retry with this model if the primary model returns garbage output'),
        language: z.string().optional(),
        overwrite: z.boolean().optional(),
        apply: z.boolean().optional(),
        dryRun: z
          .boolean()
          .optional()
          .describe('Force a dry-run preview, even for explicit IDs (which execute by default)'),
        concurrency: z.number().int().positive().optional(),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['describe'];
      ids(argv, a.ids);
      flag(argv, '--missing-description', a.missingDescription);
      flag(argv, '--all', a.all);
      opt(argv, '--model', a.model);
      opt(argv, '--fallback-model', a.fallbackModel);
      opt(argv, '--language', a.language);
      flag(argv, '--overwrite', a.overwrite);
      flag(argv, '--apply', a.apply);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'vision',
    {
      title: 'Generate all AI metadata fields (unified)',
      description:
        "Single-call unified workflow: generate alt, title, description, tags, and classification for one or more attachments in one pass. Print-only by default — pass apply=true to write the generated fields back to WordPress. Use `fields` to subset (e.g. 'alt,title'). Idempotent unless `overwrite: true` — won't clobber existing values.",
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()),
        fields: z
          .string()
          .optional()
          .describe(
            'Comma-separated subset of: alt, title, description, tags, classify. Defaults to all five.',
          ),
        model: z.string().optional(),
        fallbackModel: z
          .string()
          .optional()
          .describe('Retry with this model if the primary model returns garbage output'),
        language: z.string().optional(),
        overwrite: z.boolean().optional(),
        apply: z.boolean().optional().describe('Write the generated values to WordPress'),
        dryRun: z.boolean().optional().describe('Force a dry-run preview (this is the default)'),
        concurrency: z.number().int().positive().optional(),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['vision'];
      ids(argv, a.ids);
      opt(argv, '--fields', a.fields);
      opt(argv, '--model', a.model);
      opt(argv, '--fallback-model', a.fallbackModel);
      opt(argv, '--language', a.language);
      flag(argv, '--overwrite', a.overwrite);
      flag(argv, '--apply', a.apply);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'tag',
    {
      title: 'Generate tags (AI)',
      description:
        "Generate 3-6 short tags via the Ollama vision model and append them to the attachment's caption as a `[tags: tag1, tag2, …]` block. Universal — doesn't require WP attachment taxonomies to be registered. Existing caption text is preserved; an existing `[tags: …]` block is left alone unless `overwrite: true`.",
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()).optional(),
        missingTags: z
          .boolean()
          .optional()
          .describe('Only items without an existing [tags: …] block in their caption'),
        all: z.boolean().optional(),
        model: z.string().optional(),
        fallbackModel: z
          .string()
          .optional()
          .describe('Retry with this model if the primary model returns garbage output'),
        overwrite: z.boolean().optional(),
        apply: z.boolean().optional(),
        dryRun: z
          .boolean()
          .optional()
          .describe('Force a dry-run preview, even for explicit IDs (which execute by default)'),
        concurrency: z.number().int().positive().optional(),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['tag'];
      ids(argv, a.ids);
      flag(argv, '--missing-tags', a.missingTags);
      flag(argv, '--all', a.all);
      opt(argv, '--model', a.model);
      opt(argv, '--fallback-model', a.fallbackModel);
      flag(argv, '--overwrite', a.overwrite);
      flag(argv, '--apply', a.apply);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'classify',
    {
      title: 'Classify image type (AI)',
      description:
        'Detect whether an image is a screenshot, photo, illustration, or diagram via the Ollama vision model. Result is cached locally so `optimize` (when no explicit --to is given) picks smarter format defaults: screenshots/diagrams → PNG, photos/illustrations → WebP.',
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()),
        model: z.string().optional(),
        concurrency: z.number().int().positive().optional(),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['classify'];
      ids(argv, a.ids);
      opt(argv, '--model', a.model);
      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'rename',
    {
      title: 'Rename attachment slug',
      description:
        "Rename one or more attachment slugs (permalinks). With `smart: true`, generate the new name via the Ollama vision model; with `to: '<name>'`, use the supplied string. Does NOT rename the underlying file on disk (slug only). Captures an undo snapshot before each change.",
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()),
        smart: z
          .boolean()
          .optional()
          .describe('Generate the new name via the vision model. Mutually exclusive with `to`.'),
        to: z
          .string()
          .optional()
          .describe('Explicit new name (will be slugified). Mutually exclusive with `smart`.'),
        model: z.string().optional().describe('Ollama model (smart mode only)'),
        dryRun: z.boolean().optional(),
        concurrency: z.number().int().positive().optional(),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['rename'];
      ids(argv, a.ids);
      flag(argv, '--smart', a.smart);
      opt(argv, '--to', a.to);
      opt(argv, '--model', a.model);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'delete',
    {
      title: 'Delete attachments',
      description:
        'Delete one or more attachments. Without `force: true`, WordPress moves them to trash (recoverable from the admin). With `force: true`, attachments + files are permanently removed — also requires `confirm: true`. Pre-captures a binary snapshot for each attachment so `undo` can re-upload the file (as a new attachment ID; references will need rewriting).',
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()).describe('Attachment IDs to delete'),
        force: z
          .boolean()
          .optional()
          .describe('Permanently delete (skip trash). Default: move to trash.'),
        confirm: z
          .boolean()
          .optional()
          .describe('Required alongside `force: true` to acknowledge permanent deletion.'),
        dryRun: z.boolean().optional().describe('Preview without executing'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      if (a.force === true && a.confirm !== true && a.dryRun !== true) {
        return {
          isError: true as const,
          content: [
            {
              type: 'text' as const,
              text: 'Refusing to permanently delete: pass `confirm: true` alongside `force: true` to acknowledge this is irreversible.',
            },
          ],
        };
      }
      const argv = ['delete'];
      ids(argv, a.ids);
      flag(argv, '--force', a.force);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'update_metadata',
    {
      title: 'Set attachment metadata',
      description:
        'Directly set alt text, title, caption, or description on attachment(s). For AI-generated alt text, use `caption` instead. At least one field must be provided. Idempotent: skips items where all incoming fields already match.',
      inputSchema: {
        ...commonSiteArg,
        id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Single attachment ID. Use `ids` for bulk.'),
        ids: z
          .array(z.number().int().positive())
          .optional()
          .describe('Multiple attachment IDs (same metadata applied to each)'),
        altText: z.string().optional(),
        title: z.string().optional(),
        caption: z.string().optional(),
        description: z.string().optional(),
        dryRun: z.boolean().optional().describe('Preview without executing'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['metadata'];
      // Accept either `id` (single) or `ids` (array). At least one must be set.
      if (typeof a.id === 'number') argv.push(String(a.id));
      if (Array.isArray(a.ids)) for (const x of a.ids) argv.push(String(x));
      opt(argv, '--alt-text', a.altText);
      opt(argv, '--title', a.title);
      opt(argv, '--caption', a.caption);
      opt(argv, '--description', a.description);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined);
    },
  );

  // ---------------------------------------------------------------------------
  // Round-trip & low-level
  // ---------------------------------------------------------------------------

  server.registerTool(
    'pull',
    {
      title: 'Download attachments',
      description: 'Download attachment files to a local directory.',
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()),
        to: z.string().optional().describe('Destination directory (default: current dir)'),
        includeSizes: z
          .boolean()
          .optional()
          .describe('Also download all generated thumbnail/medium/large variants'),
        force: z.boolean().optional().describe('Overwrite local files that already exist'),
        concurrency: z.number().int().positive().optional().describe('Parallel downloads'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['pull'];
      ids(argv, a.ids);
      opt(argv, '--to', a.to);
      flag(argv, '--include-sizes', a.includeSizes);
      flag(argv, '--force', a.force);
      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'push',
    {
      title: 'Upload a local file to WordPress',
      description:
        'Upload a local file as a new attachment, or as a replacement for an existing one.',
      inputSchema: {
        ...commonSiteArg,
        file: z.string().describe('Path to the local file to upload'),
        replace: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Replace an existing attachment ID'),
        title: z.string().optional(),
        altText: z.string().optional(),
        caption: z.string().optional(),
        description: z.string().optional(),
        post: z.number().int().positive().optional().describe('Attach to this post'),
        dryRun: z.boolean().optional().describe('Preview without executing'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['push', a.file as string];
      opt(argv, '--replace', a.replace);
      opt(argv, '--title', a.title);
      opt(argv, '--alt', a.altText);
      opt(argv, '--caption', a.caption);
      opt(argv, '--description', a.description);
      opt(argv, '--post', a.post);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'regenerate',
    {
      title: 'Regenerate thumbnails',
      description:
        'Regenerate WordPress thumbnail sizes for one or more attachments (requires WP-CLI). Bulk mode (`all: true`) is dry-run by default; pass apply=true to execute.',
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()).optional(),
        all: z.boolean().optional(),
        apply: z.boolean().optional().describe('Opt out of dry-run for bulk (all: true) runs'),
        dryRun: z
          .boolean()
          .optional()
          .describe('Force a dry-run preview, even for explicit IDs (which execute by default)'),
        concurrency: z.number().int().positive().optional().describe('Parallel workers'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['regenerate'];
      ids(argv, a.ids);
      flag(argv, '--all', a.all);
      flag(argv, '--apply', a.apply);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'export',
    {
      title: 'Export media library',
      description: 'Export attachments to a local directory or ZIP archive.',
      inputSchema: {
        ...commonSiteArg,
        ids: z.array(z.number().int().positive()).optional(),
        all: z.boolean().optional(),
        unoptimized: z.boolean().optional(),
        to: z.string().describe('Destination file (.zip) or directory'),
        type: z.string().optional(),
        since: z.string().optional(),
        largerThan: z.number().int().positive().optional().describe('Minimum size in bytes'),
        includeSizes: z
          .boolean()
          .optional()
          .describe('Also export generated thumbnail/medium/large variants'),
        flat: z
          .boolean()
          .optional()
          .describe('Export all files into a single flat directory (no subdirectories)'),
        dryRun: z.boolean().optional().describe('Preview which items would be exported'),
        concurrency: z.number().int().positive().optional().describe('Parallel workers'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['export'];
      ids(argv, a.ids);
      flag(argv, '--all', a.all);
      flag(argv, '--unoptimized', a.unoptimized);
      opt(argv, '--to', a.to);
      opt(argv, '--type', a.type);
      opt(argv, '--since', a.since);
      opt(argv, '--larger-than', a.largerThan);
      flag(argv, '--include-sizes', a.includeSizes);
      flag(argv, '--flat', a.flat);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  server.registerTool(
    'import',
    {
      title: 'Import local files into WordPress',
      description: 'Bulk import a directory of local files, optionally optimizing on the way in.',
      inputSchema: {
        ...commonSiteArg,
        source: z.string().describe('Path to a directory of files, or to a previous export .zip'),
        optimize: z.boolean().optional(),
        to: z
          .enum(['webp', 'avif', 'jpeg', 'png'])
          .optional()
          .describe('Target format if --optimize'),
        quality: z.number().int().min(1).max(100).optional().describe('Optimization quality 1-100'),
        maxWidth: z.number().int().positive().optional(),
        maxHeight: z.number().int().positive().optional(),
        stripMetadata: z
          .boolean()
          .optional()
          .describe('Strip EXIF/ICC metadata during optimization'),
        title: z
          .string()
          .optional()
          .describe('Default title for imported items (overridden by manifest)'),
        altText: z.string().optional().describe('Default alt text for imported items'),
        post: z.number().int().positive().optional().describe('Attach all imports to this post'),
        preserveMetadata: z
          .boolean()
          .optional()
          .describe('Reapply alt/title/caption from a previous export manifest'),
        preserveIds: z.boolean().optional().describe('Deprecated alias for preserveMetadata'),
        dryRun: z.boolean().optional(),
        concurrency: z.number().int().positive().optional().describe('Parallel uploads'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['import', a.source as string];
      flag(argv, '--optimize', a.optimize);
      opt(argv, '--to', a.to);
      opt(argv, '--quality', a.quality);
      opt(argv, '--max-width', a.maxWidth);
      opt(argv, '--max-height', a.maxHeight);
      flag(argv, '--strip-metadata', a.stripMetadata);
      opt(argv, '--title', a.title);
      opt(argv, '--alt', a.altText);
      opt(argv, '--post', a.post);
      flag(argv, '--preserve-metadata', a.preserveMetadata);
      flag(argv, '--preserve-ids', a.preserveIds);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined, a.concurrency as number | undefined);
    },
  );

  // ---------------------------------------------------------------------------
  // Time-machine / undo
  // ---------------------------------------------------------------------------

  server.registerTool(
    'history_list',
    {
      title: 'List recent sessions and snapshots',
      description:
        'Browse the local time-machine archive. Each destructive op creates a session containing per-attachment snapshots that can be restored.',
      inputSchema: {
        ...commonSiteArg,
        session: z.string().optional().describe('Filter to a specific session ID'),
        attachment: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Filter to a specific attachment ID'),
        operation: z
          .enum([
            'optimize',
            'convert',
            'resize',
            'remove-bg',
            'caption',
            'classify',
            'rename',
            'delete',
            'title',
            'tag',
            'metadata',
            'edit',
            'vision',
            'describe',
          ])
          .optional()
          .describe('Filter by operation'),
        limit: z.number().int().positive().max(500).optional(),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['history'];
      opt(argv, '--session', a.session);
      opt(argv, '--attachment', a.attachment);
      opt(argv, '--operation', a.operation);
      opt(argv, '--limit', a.limit);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'history_show',
    {
      title: 'Show session or snapshot details',
      description: 'Show details for a session ID (8-char prefix) or a snapshot ID (integer).',
      inputSchema: {
        ...commonSiteArg,
        id: z
          .string()
          .describe('Session ID prefix (e.g. "a1b2c3d4") or snapshot ID as a string (e.g. "42")'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      return runCli(['history', 'show', a.id as string], a.site as string | undefined);
    },
  );

  server.registerTool(
    'undo',
    {
      title: 'Restore from a snapshot',
      description:
        'Restore from snapshot(s) — the time-machine reverse of optimize/convert/resize/remove-bg/caption. Defaults to the last session. Bulk undos dry-run unless apply=true; --snapshot and --attachment execute immediately.',
      inputSchema: {
        ...commonSiteArg,
        sessionId: z
          .string()
          .optional()
          .describe('Session ID (or 8-char prefix). Omit to undo the last session.'),
        snapshot: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Restore one specific snapshot by ID'),
        attachment: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Restore the most recent un-restored snapshot for this attachment'),
        apply: z.boolean().optional().describe('Required for bulk (session-targeted) undos'),
        dryRun: z
          .boolean()
          .optional()
          .describe(
            'Force a dry-run preview, even for --snapshot / --attachment targets (which execute by default)',
          ),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['undo'];
      if (typeof a.sessionId === 'string') argv.push(a.sessionId);
      opt(argv, '--snapshot', a.snapshot);
      opt(argv, '--attachment', a.attachment);
      flag(argv, '--apply', a.apply);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'history_prune',
    {
      title: 'Apply retention policy',
      description:
        'Drop oldest snapshots per the active retention policy. Default policy reads from config (history.maxSizeBytes); pass overrides as args.',
      inputSchema: {
        ...commonSiteArg,
        maxSize: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Override: total snapshot bytes cap'),
        olderThan: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Drop snapshots older than this many days'),
        maxSessions: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Keep only the N most recent sessions'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['history', 'prune'];
      opt(argv, '--max-size', a.maxSize);
      opt(argv, '--older-than', a.olderThan);
      opt(argv, '--max-sessions', a.maxSessions);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'history_clear',
    {
      title: 'Clear all history',
      description:
        'DESTRUCTIVE: wipes every session and snapshot in the local time-machine archive for the active site. This cannot be undone. Requires `yes: true` — without it the CLI refuses and exits with an error.',
      inputSchema: {
        ...commonSiteArg,
        yes: z
          .boolean()
          .optional()
          .describe('Required to skip the confirmation prompt and proceed'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['history', 'clear'];
      flag(argv, '--yes', a.yes);
      return runCli(argv, a.site as string | undefined);
    },
  );

  // ---------------------------------------------------------------------------
  // Watch automation (read-only status; start/stop intentionally not exposed)
  // ---------------------------------------------------------------------------

  server.registerTool(
    'watch_status',
    {
      title: 'Watch automation status',
      description:
        "Report which directories have been watched on the active site (file→attachment mappings) and last activity timestamps. NOTE: does not currently detect a live watcher process — only historical mapping data. Useful for agents to check 'is automation already wired up here?' before starting their own ops.",
      inputSchema: {
        ...commonSiteArg,
      },
    },
    async (args) => {
      const a = args as ArgMap;
      return runCli(['watch-status'], a.site as string | undefined);
    },
  );

  // ---------------------------------------------------------------------------
  // Content management (posts/pages)
  // ---------------------------------------------------------------------------

  server.registerTool(
    'a11y_audit',
    {
      title: 'Accessibility audit',
      description:
        'Check posts/pages for WCAG accessibility issues: heading hierarchy, generic link text, missing img alt, empty links.',
      inputSchema: {
        ...commonSiteArg,
        type: z
          .enum(['post', 'page', 'both'])
          .optional()
          .describe('Post type to check (default: both)'),
        status: z.string().optional().describe('Post status (default: publish)'),
        id: z.number().int().positive().optional().describe('Check a specific post only'),
        limit: z.number().int().positive().optional().describe('Max posts to check (default: 100)'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['a11y'];
      opt(argv, '--type', a.type);
      opt(argv, '--status', a.status);
      opt(argv, '--id', a.id);
      opt(argv, '--limit', a.limit);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'seo_audit',
    {
      title: 'SEO audit',
      description:
        'Scan posts/pages for SEO issues: missing meta titles/descriptions, duplicate titles, thin descriptions (<120 chars), missing OG/featured images. Detects Yoast SEO and RankMath automatically.',
      inputSchema: {
        ...commonSiteArg,
        type: z
          .enum(['post', 'page', 'both'])
          .optional()
          .describe('Post type to check (default: both)'),
        status: z.string().optional().describe('Post status (default: publish)'),
        id: z.number().int().positive().optional().describe('Check a specific post only'),
        limit: z.number().int().positive().optional().describe('Max posts to check (default: 100)'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['seo', 'audit'];
      opt(argv, '--type', a.type);
      opt(argv, '--status', a.status);
      opt(argv, '--id', a.id);
      opt(argv, '--limit', a.limit);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'seo_generate',
    {
      title: 'Generate SEO meta via Ollama',
      description:
        'Generate missing SEO meta titles and/or descriptions using a local Ollama model. Dry-run by default for bulk; pass apply or use explicit --id to execute. Writes to Yoast/RankMath meta fields.',
      inputSchema: {
        ...commonSiteArg,
        missingTitle: z
          .boolean()
          .optional()
          .describe('Generate meta titles for posts that lack one'),
        missingDescription: z
          .boolean()
          .optional()
          .describe('Generate meta descriptions for posts that lack one'),
        model: z.string().optional().describe('Ollama model to use'),
        type: z.enum(['post', 'page', 'both']).optional().describe('Post type (default: both)'),
        status: z.string().optional().describe('Post status (default: publish)'),
        id: z.number().int().positive().optional().describe('Process a specific post only'),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Max posts to process (default: 50)'),
        dryRun: z.boolean().optional().describe('Preview without executing'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['seo', 'generate'];
      flag(argv, '--missing-title', a.missingTitle);
      flag(argv, '--missing-description', a.missingDescription);
      opt(argv, '--model', a.model);
      opt(argv, '--type', a.type);
      opt(argv, '--status', a.status);
      opt(argv, '--id', a.id);
      opt(argv, '--limit', a.limit);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'site_briefing',
    {
      title: "Site health briefing ('what does my site need today?')",
      description:
        'Aggregates every check localpress knows how to run — unoptimized images, missing alt text, broken content references, orphaned media (if WP-CLI is configured), and accessibility issues — into one structured summary plus a short plain-English narrative synthesized by a local Ollama text pass. Read-only. Cached per-site; pass fresh=true to bypass the cache and re-run everything live.',
      inputSchema: {
        ...commonSiteArg,
        fresh: z.boolean().optional().describe('Bypass the cache and re-run every check live'),
        model: z
          .string()
          .optional()
          .describe('Ollama model for the narrative pass (default: config default or moondream)'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['briefing'];
      flag(argv, '--fresh', a.fresh);
      opt(argv, '--model', a.model);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'posts_list',
    {
      title: 'List posts or pages',
      description: 'List WordPress posts or pages with filters. Returns paginated results.',
      inputSchema: {
        ...commonSiteArg,
        status: z
          .enum(['publish', 'draft', 'pending', 'private', 'trash', 'any'])
          .optional()
          .describe('Filter by post status'),
        type: z
          .string()
          .optional()
          .describe('Post type slug: post, page, or any custom post type (default: post)'),
        author: z.number().int().positive().optional().describe('Filter by author ID'),
        search: z.string().optional().describe('Search posts by keyword'),
        category: z.number().int().positive().optional().describe('Filter by category ID'),
        perPage: z.number().int().positive().max(100).optional().describe('Results per page'),
        page: z.number().int().positive().optional().describe('Page number'),
        orderby: z.enum(['date', 'title', 'id', 'modified', 'slug']).optional(),
        order: z.enum(['asc', 'desc']).optional(),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['posts', 'list'];
      opt(argv, '--status', a.status);
      opt(argv, '--type', a.type);
      opt(argv, '--author', a.author);
      opt(argv, '--search', a.search);
      opt(argv, '--category', a.category);
      opt(argv, '--per-page', a.perPage);
      opt(argv, '--page', a.page);
      opt(argv, '--orderby', a.orderby);
      opt(argv, '--order', a.order);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'posts_show',
    {
      title: 'Show post details',
      description: 'Fetch full details for a specific post or page, including content.',
      inputSchema: {
        ...commonSiteArg,
        id: z.number().int().positive().describe('Post or page ID'),
        type: z
          .string()
          .optional()
          .describe('Post type slug: post, page, or any custom post type (default: post)'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['posts', 'show', String(a.id)];
      opt(argv, '--type', a.type);
      return runCli(argv, a.site as string | undefined);
    },
  );

  server.registerTool(
    'posts_create',
    {
      title: 'Create a post or page',
      description: 'Create a new WordPress post or page. Returns as draft by default.',
      inputSchema: {
        ...commonSiteArg,
        title: z.string().describe('Post title'),
        content: z.string().optional().describe('Post content (HTML or Gutenberg blocks)'),
        status: z.enum(['draft', 'publish', 'pending', 'private']).optional(),
        type: z
          .string()
          .optional()
          .describe('Post type slug: post, page, or any custom post type (default: post)'),
        slug: z.string().optional().describe('URL slug'),
        excerpt: z.string().optional().describe('Post excerpt'),
        featuredImage: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Featured image attachment ID'),
        categories: z.string().optional().describe('Comma-separated category IDs'),
        tags: z.string().optional().describe('Comma-separated tag IDs'),
        dryRun: z.boolean().optional().describe('Preview without executing'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['posts', 'create'];
      opt(argv, '--title', a.title);
      opt(argv, '--status', a.status);
      opt(argv, '--type', a.type);
      opt(argv, '--slug', a.slug);
      opt(argv, '--excerpt', a.excerpt);
      opt(argv, '--featured-image', a.featuredImage);
      opt(argv, '--category', a.categories);
      opt(argv, '--tag', a.tags);
      flag(argv, '--dry-run', a.dryRun);
      return runCliWithContent(argv, a.content, a.site as string | undefined);
    },
  );

  server.registerTool(
    'posts_update',
    {
      title: 'Update a post or page',
      description: 'Update an existing WordPress post or page. Only provided fields are changed.',
      inputSchema: {
        ...commonSiteArg,
        id: z.number().int().positive().describe('Post or page ID to update'),
        title: z.string().optional().describe('New title'),
        content: z.string().optional().describe('New content (HTML or Gutenberg blocks)'),
        status: z.enum(['publish', 'draft', 'pending', 'private', 'trash']).optional(),
        type: z
          .string()
          .optional()
          .describe('Post type slug: post, page, or any custom post type (default: post)'),
        slug: z.string().optional().describe('New URL slug'),
        excerpt: z.string().optional().describe('New excerpt'),
        featuredImage: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Featured image attachment ID'),
        categories: z.string().optional().describe('Comma-separated category IDs'),
        tags: z.string().optional().describe('Comma-separated tag IDs'),
        dryRun: z.boolean().optional().describe('Preview without executing'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const argv = ['posts', 'update', String(a.id)];
      opt(argv, '--title', a.title);
      opt(argv, '--status', a.status);
      opt(argv, '--type', a.type);
      opt(argv, '--slug', a.slug);
      opt(argv, '--excerpt', a.excerpt);
      opt(argv, '--featured-image', a.featuredImage);
      opt(argv, '--category', a.categories);
      opt(argv, '--tag', a.tags);
      flag(argv, '--dry-run', a.dryRun);
      return runCliWithContent(argv, a.content, a.site as string | undefined);
    },
  );

  server.registerTool(
    'posts_delete',
    {
      title: 'Delete a post or page',
      description:
        'Move a post/page to trash, or permanently delete with force=true (also requires confirm=true).',
      inputSchema: {
        ...commonSiteArg,
        id: z.number().int().positive().describe('Post or page ID'),
        type: z
          .string()
          .optional()
          .describe('Post type slug: post, page, or any custom post type (default: post)'),
        force: z.boolean().optional().describe('Permanently delete (skip trash)'),
        confirm: z
          .boolean()
          .optional()
          .describe('Required alongside `force: true` to acknowledge permanent deletion.'),
        dryRun: z.boolean().optional().describe('Preview without executing'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      if (a.force === true && a.confirm !== true && a.dryRun !== true) {
        return {
          isError: true as const,
          content: [
            {
              type: 'text' as const,
              text: 'Refusing to permanently delete: pass `confirm: true` alongside `force: true` to acknowledge this is irreversible.',
            },
          ],
        };
      }
      const argv = ['posts', 'delete', String(a.id)];
      opt(argv, '--type', a.type);
      flag(argv, '--force', a.force);
      flag(argv, '--dry-run', a.dryRun);
      return runCli(argv, a.site as string | undefined);
    },
  );

  // ---------------------------------------------------------------------------
  // Composite / agent-convenience tools
  // ---------------------------------------------------------------------------

  server.registerTool(
    'search_by_url',
    {
      title: 'Find attachment by URL',
      description:
        'Given a WordPress media URL (e.g. from post content), resolve it to the full attachment details. Extracts the filename from the URL and searches the library.',
      inputSchema: {
        ...commonSiteArg,
        url: z.string().describe('The full WordPress media URL to look up'),
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const url = a.url as string;
      // Extract filename from URL path (last segment, without query params)
      let filename: string;
      try {
        const parsed = new URL(url);
        const segments = parsed.pathname.split('/').filter(Boolean);
        filename = segments[segments.length - 1] ?? '';
        // Remove file extension for broader matching
        filename = filename.replace(/\.[^.]+$/, '');
      } catch {
        filename =
          url
            .split('/')
            .pop()
            ?.replace(/\.[^.]+$/, '') ?? url;
      }
      if (!filename) {
        return {
          isError: true as const,
          content: [{ type: 'text' as const, text: 'Could not extract filename from URL' }],
        };
      }
      return runCli(['list', '--search', filename, '--limit', '5'], a.site as string | undefined);
    },
  );

  server.registerTool(
    'health_check',
    {
      title: 'Library health check (combined)',
      description:
        'Combined health status: connection check (doctor), processing stats, and missing-alt-text count — all in one call. Useful for agents that want a quick overview without multiple round-trips.',
      inputSchema: {
        ...commonSiteArg,
      },
    },
    async (args) => {
      const a = args as ArgMap;
      const site = a.site as string | undefined;

      // Run all three in parallel for speed.
      const [doctorResult, statsResult, auditResult] = await Promise.all([
        invokeCli({ args: ['doctor'], site }),
        invokeCli({ args: ['stats'], site }),
        invokeCli({ args: ['audit', '--missing-alt'], site }),
      ]);

      const combined = {
        doctor: doctorResult.ok ? doctorResult.stdout : { error: doctorResult.stderr },
        stats: statsResult.ok ? statsResult.stdout : { error: statsResult.stderr },
        audit: auditResult.ok ? auditResult.stdout : { error: auditResult.stderr },
      };

      return {
        content: [{ type: 'text' as const, text: JSON.stringify(combined, null, 2) }],
        structuredContent: combined as Record<string, unknown>,
      };
    },
  );
}
