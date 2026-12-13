/**
 * `localpress doctor` — show backend availability and capability matrix.
 *
 * In --json mode, emits a structured capability report — exactly what the
 * skill consumes to decide which operations the agent can attempt.
 *
 * --fix: attempt to auto-remediate detected issues (test connection, guide
 *        through SSH setup, etc.)
 */

import type { Command } from 'commander';
import { AdapterResolver } from '../../adapters/resolver.ts';
import { WpApiError } from '../../adapters/types.ts';
import { ExitCode, type SiteConfig } from '../../types.ts';
import { loadConfig, resolveActiveSite } from '../utils/config.ts';
import { error, info, printJson, warn } from '../utils/output.ts';

/**
 * Plugins that localpress can detect and that affect capability availability.
 * We probe for these via the WP REST API's plugin endpoint (requires
 * `manage_options` capability — available with Application Passwords).
 */
const KNOWN_PLUGINS: Array<{
  slug: string;
  name: string;
  capability: string;
  description: string;
}> = [
  {
    slug: 'enable-media-replace',
    name: 'Enable Media Replace',
    capability: 'replace-in-place (REST fallback)',
    description: 'Enables in-place file replacement without WP-CLI',
  },
  {
    slug: 'wp-cli',
    name: 'WP-CLI (server-side)',
    capability: 'replace-in-place, regenerate-thumbnails, prune-orphans, full-references',
    description: 'Full capability set via SSH — configure SSH in `localpress init`',
  },
  {
    slug: 'jetpack',
    name: 'Jetpack',
    capability: 'CDN awareness',
    description: 'Jetpack CDN may serve different URLs — localpress will use the source URL',
  },
  {
    slug: 'wp-smush-pro',
    name: 'Smush Pro',
    capability: 'conflict awareness',
    description:
      'Smush may re-process images after localpress uploads — consider disabling auto-smush',
  },
  {
    slug: 'shortpixel-image-optimiser',
    name: 'ShortPixel',
    capability: 'conflict awareness',
    description: 'ShortPixel may re-process images after localpress uploads',
  },
  {
    slug: 'ewww-image-optimizer',
    name: 'EWWW Image Optimizer',
    capability: 'conflict awareness',
    description: 'EWWW may re-process images after localpress uploads',
  },
];

interface PluginStatus {
  slug: string;
  name: string;
  active: boolean;
  capability: string;
  description: string;
  version?: string;
}

interface DoctorIssue {
  severity: 'error' | 'warning' | 'info';
  message: string;
  fix?: string;
  /**
   * Structured classification for error-severity issues, used to pick an
   * exit code. Set this explicitly at each push site rather than pattern-
   * matching `message` later — message text is for humans and can change.
   */
  code?: 'auth' | 'network' | 'generic';
}

/**
 * Classify a REST connection-check failure into a single DoctorIssue.
 *
 * WpApiError means the server responded (with a structured HTTP status) — so
 * this is an application-level error, not a connectivity failure. Anything
 * else means fetch() itself never got a response (DNS failure, connection
 * refused, timeout, etc.) — and the exact rejection varies by runtime (e.g.
 * Bun's fetch() doesn't include Node-style codes like ECONNREFUSED/ENOTFOUND
 * in its error messages), so we key off the WpApiError type rather than
 * pattern-matching message text, which would be runtime-specific and brittle.
 */
export function classifyConnectionError(err: unknown, siteUrl: string): DoctorIssue {
  if (err instanceof WpApiError) {
    if (err.status === 401) {
      return {
        severity: 'error',
        message: 'Authentication failed — Application Password rejected',
        fix: 'Run `localpress sites remove <name>` then `localpress init` to re-enter credentials',
        code: 'auth',
      };
    }

    if (err.status === 403) {
      // A 403 can mean the Application Password user lacks the required
      // capability, or that a firewall/WAF is blocking the request — either
      // way it isn't necessarily bad credentials, so don't route it through
      // the auth exit code (that would send users to re-enter credentials
      // that were fine).
      return {
        severity: 'error',
        message: `REST API error: ${err.message}`,
        fix: 'Confirm the Application Password user has administrator privileges, and check for a firewall/WAF blocking API requests',
        code: 'generic',
      };
    }

    if (err.status === 404 || err.status === undefined) {
      // A 404 (or a response with no structured status, which the type
      // allows) most often means the REST API isn't reachable at that URL —
      // wrong site URL, REST API disabled, or a proxy swallowing the
      // request. Treat this like unreachable rather than a generic app
      // error, since "verify the URL" is the right next step either way.
      return {
        severity: 'error',
        message: `Cannot reach the WordPress REST API at ${siteUrl} — check the URL and that the REST API is enabled`,
        fix: 'Verify the site URL with `localpress sites` and update if needed',
        code: 'network',
      };
    }

    return {
      severity: 'error',
      message: `REST API error: ${err.message}`,
      fix: 'Check that the site is up and try again — if this persists, verify the REST API is enabled and not blocked by a security plugin',
      code: 'generic',
    };
  }

  return {
    severity: 'error',
    message: `Cannot reach ${siteUrl} — check the URL and your network connection`,
    fix: 'Verify the site URL with `localpress sites` and update if needed',
    code: 'network',
  };
}

export function registerDoctorCommand(program: Command): void {
  program
    .command('doctor')
    .description('Show backend availability and capability matrix for a site')
    .option('--all-sites', 'show capabilities for every configured site (not just the active one)')
    .option('--plugins', 'probe for relevant WordPress plugins and report their status')
    .option(
      '--fix',
      'attempt to auto-remediate detected issues (test connection, prompt for missing config)',
    )
    .action(async (options) => {
      const parentOpts = program.opts();
      const config = await loadConfig();

      const siteNames = options.allSites
        ? Object.keys(config.sites)
        : [resolveActiveSite(config, parentOpts.site).name];

      if (siteNames.length === 0) {
        error('No sites configured. Run `localpress init` to add one.');
        process.exit(ExitCode.ConfigError);
      }

      let worstExit: number = ExitCode.Success;

      for (const name of siteNames) {
        const site = config.sites[name];
        if (!site) continue;

        const resolver = new AdapterResolver(site);
        const availability = resolver.availability();
        const report = resolver.capabilityReport();

        // -- Connection test ---------------------------------------------------
        const issues: DoctorIssue[] = [];
        let connectionOk = false;

        try {
          const restAdapter = resolver.getAdapter('rest');
          if (restAdapter) {
            // Quick connectivity check — list 1 item. Timeout after 10s so
            // doctor always produces output even against slow/unreachable sites.
            let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                restAdapter.listMedia({ perPage: 1, page: 1 }),
                new Promise<never>((_, reject) => {
                  timeoutHandle = setTimeout(
                    () => reject(new Error('Connection check timed out after 10s')),
                    10_000,
                  );
                }),
              ]);
              connectionOk = true;
            } finally {
              clearTimeout(timeoutHandle);
            }
          }
        } catch (err) {
          issues.push(classifyConnectionError(err, site.url));
        }

        if (!availability.wpCli) {
          issues.push({
            severity: 'info',
            message:
              'WP-CLI (SSH) not configured — replace-in-place and full reference scanning unavailable',
            fix: `Run \`localpress init --site ${name}\` and add SSH config to unlock these capabilities`,
          });
        }

        // -- Sharp availability check -----------------------------------------
        let sharpAvailable = false;
        try {
          const { loadSharp } = await import('../../engine/image/sharp-loader.ts');
          await loadSharp();
          sharpAvailable = true;
        } catch {
          // If --fix is passed, try to auto-install.
          if (options.fix) {
            info('sharp is not installed. Installing now...');
            const { installSharpGlobally } = await import('../utils/sharp-install.ts');
            const { loadSharp } = await import('../../engine/image/sharp-loader.ts');
            const ok = await installSharpGlobally();
            if (ok) {
              try {
                await loadSharp();
                sharpAvailable = true;
                info('  ✓ sharp installed successfully');
              } catch {
                issues.push({
                  severity: 'error',
                  message:
                    'sharp installation completed but module still not found. Try restarting your shell.',
                  code: 'generic',
                });
              }
            } else {
              issues.push({
                severity: 'error',
                message: 'Auto-install failed. Neither bun nor npm is available.',
                fix: 'Install bun or npm, then run `localpress doctor --fix` again',
                code: 'generic',
              });
            }
          } else {
            issues.push({
              severity: 'error',
              message:
                'sharp is not installed — optimize, convert, resize, and remove-bg will not work',
              fix: 'Run `localpress doctor --fix` to auto-install, or manually: `bun install -g sharp`',
              code: 'generic',
            });
          }
        }

        // -- jSquash encoder availability --------------------------------------
        let jsquashAvailable = false;
        let jsquashFormats: Array<{ format: string; ok: boolean; error?: string }> = [];
        try {
          const { preflightJsquashEncoder } = await import('../../engine/image/jsquash.ts');
          const { ALL_JSQUASH_FORMATS } = await import('../../engine/image/encoder-preflight.ts');
          const preflight = await preflightJsquashEncoder(ALL_JSQUASH_FORMATS);
          jsquashAvailable = preflight.ok;
          jsquashFormats = preflight.formats.map((f) => ({
            format: f.format,
            ok: f.ok,
            error: f.error,
          }));
          if (!jsquashAvailable) {
            issues.push({
              severity: 'info',
              message: `jSquash WASM encoder unavailable for: ${preflight.formats
                .filter((f) => !f.ok)
                .map((f) => f.format)
                .join(', ')} — \`optimize --encoder jsquash\` will fall back to sharp`,
              fix: 'Use `--encoder sharp` (the default) or reinstall dependencies',
            });
          }
        } catch {
          // Never let a probe failure break doctor itself.
        }

        // -- Plugin detection --------------------------------------------------
        let plugins: PluginStatus[] = [];
        if (options.plugins || options.fix) {
          plugins = await detectPlugins(site);
        }

        // Check for conflicting optimizer plugins.
        const conflictPlugins = plugins.filter(
          (p) =>
            p.active &&
            ['wp-smush-pro', 'shortpixel-image-optimiser', 'ewww-image-optimizer'].includes(p.slug),
        );
        for (const p of conflictPlugins) {
          issues.push({
            severity: 'warning',
            message: `${p.name} is active — it may re-process images after localpress uploads`,
            fix: `Consider disabling auto-optimization in ${p.name} settings to avoid conflicts`,
          });
        }

        const enableMediaReplace = plugins.find(
          (p) => p.slug === 'enable-media-replace' && p.active,
        );
        if (enableMediaReplace) {
          issues.push({
            severity: 'info',
            message: 'Enable Media Replace is active — REST replace-in-place is available',
          });
        }

        // -- --fix: attempt auto-remediation -----------------------------------
        if (options.fix && issues.length > 0) {
          info('\nAttempting auto-remediation...\n');
          for (const issue of issues) {
            if (issue.severity === 'error' && issue.fix) {
              warn(`  ${issue.message}`);
              info(`  → ${issue.fix}`);
            }
          }
          // For auth errors, offer to re-test with updated credentials.
          const authIssue = issues.find((i) => i.severity === 'error' && i.code === 'auth');
          if (authIssue && connectionOk === false) {
            info('\n  To update credentials, run:');
            info(`    localpress sites remove ${name}`);
            info('    localpress init');
          }
        }

        // -- Exit code accumulation --------------------------------------------
        // Map this site's error-severity issues to an exit code and track the
        // worst code seen across all sites (for --all-sites). The exit codes
        // this loop can produce (Success=0, GenericError=1, NetworkError=4,
        // AuthError=5) are numbered by increasing severity, so a plain max
        // is correct — no need for an explicit precedence chain.
        const siteExitCode = issueListToExitCode(issues);
        worstExit = Math.max(worstExit, siteExitCode);

        // -- Output ------------------------------------------------------------
        if (parentOpts.json) {
          printJson({
            site: name,
            url: site.url,
            connectionOk,
            sharpAvailable,
            encoders: {
              jsquash: { available: jsquashAvailable, formats: jsquashFormats },
            },
            adapters: availability,
            capabilities: report,
            issues,
            ...(options.plugins || options.fix ? { plugins } : {}),
          });
        } else {
          info(`\nSite: ${name} (${site.url})`);
          info(`  ${connectionOk ? '✓' : '✗'} REST API connection`);
          info(`  ${availability.wpCli ? '✓' : '✗'} WP-CLI (SSH)`);
          info(`  ${availability.mcp ? '✓' : '✗'} MCP`);
          info(`  ${sharpAvailable ? '✓' : '✗'} sharp (image processing)`);
          info(`  ${jsquashAvailable ? '✓' : '✗'} jSquash WASM codecs (--encoder jsquash)`);
          info('');
          info('  Capabilities:');
          for (const cap of report) {
            const status = cap.preferredAdapter ? '✓' : '✗';
            const via = cap.preferredAdapter ? ` (via ${cap.preferredAdapter})` : '';
            info(`    ${status} ${cap.capability}${via}`);
          }

          if (plugins.length > 0) {
            info('');
            info('  Plugins:');
            for (const p of plugins) {
              const status = p.active ? '✓' : '○';
              const ver = p.version ? ` v${p.version}` : '';
              info(`    ${status} ${p.name}${ver}`);
              info(`      ${p.description}`);
            }
          }

          if (issues.length > 0) {
            info('');
            info('  Issues:');
            for (const issue of issues) {
              const icon =
                issue.severity === 'error' ? '✗' : issue.severity === 'warning' ? '⚠' : 'ℹ';
              info(`    ${icon} ${issue.message}`);
              if (issue.fix) {
                info(`      → ${issue.fix}`);
              }
            }
          }

          if (issues.filter((i) => i.severity === 'error').length === 0 && connectionOk) {
            info('');
            info('  Everything looks good!');
          }
        }
      }

      // Set process.exitCode after the loop so --all-sites finishes all sites.
      if (worstExit !== ExitCode.Success) {
        process.exitCode = worstExit;
      }
    });
}

// -- Exit code helpers --------------------------------------------------------

/**
 * Map a site's issue list to the appropriate ExitCode, keyed off each
 * issue's structured `code` (not message text — see DoctorIssue.code).
 * Priority: Auth(5) > Network(4) > Generic(1) > Success(0).
 */
function issueListToExitCode(issues: DoctorIssue[]): number {
  const errorIssues = issues.filter((i) => i.severity === 'error');

  if (errorIssues.some((i) => i.code === 'auth')) {
    return ExitCode.AuthError;
  }

  if (errorIssues.some((i) => i.code === 'network')) {
    return ExitCode.NetworkError;
  }

  if (errorIssues.length > 0) {
    // Any other error (e.g. sharp missing, or an uncategorized REST error).
    return ExitCode.GenericError;
  }

  return ExitCode.Success;
}

// -- Plugin detection ---------------------------------------------------------

interface WpPluginResponse {
  plugin: string;
  name: string;
  status: 'active' | 'inactive' | 'network-active';
  version: string;
}

async function detectPlugins(site: SiteConfig): Promise<PluginStatus[]> {
  const baseUrl = site.url.replace(/\/+$/, '');
  const credentials = `${site.username}:${site.appPassword}`;
  const authHeader = `Basic ${btoa(credentials)}`;

  let rawPlugins: WpPluginResponse[] = [];

  try {
    const response = await fetch(`${baseUrl}/wp-json/wp/v2/plugins?per_page=100`, {
      headers: { Authorization: authHeader },
    });

    if (response.status === 401 || response.status === 403) {
      warn(
        'Plugin detection requires the `manage_options` capability. ' +
          'Ensure your Application Password user has administrator privileges.',
      );
      return [];
    }

    if (!response.ok) {
      // Plugin endpoint may not be available on all WP versions — fail silently.
      return [];
    }

    rawPlugins = (await response.json()) as WpPluginResponse[];
  } catch {
    // Network error or endpoint not available — skip plugin detection.
    return [];
  }

  // Map known plugins against what's installed.
  return KNOWN_PLUGINS.map((known) => {
    const installed = rawPlugins.find(
      (p) =>
        p.plugin.startsWith(`${known.slug}/`) ||
        p.plugin === known.slug ||
        p.name.toLowerCase().includes(known.name.toLowerCase()),
    );

    return {
      slug: known.slug,
      name: known.name,
      active: installed
        ? installed.status === 'active' || installed.status === 'network-active'
        : false,
      capability: known.capability,
      description: known.description,
      version: installed?.version,
    };
  }).filter((p) => p.active || p.slug === 'enable-media-replace');
  // Always show Enable Media Replace status since it directly affects capabilities.
}
