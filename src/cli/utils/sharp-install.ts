/**
 * Interactive sharp auto-install for the CLI.
 *
 * Kept out of `src/engine/image/sharp-loader.ts` so the engine never imports
 * CLI code (output, prompts): the engine is also published on its own as
 * `@gfargo/localpress-engine`.
 */

import {
  SharpNotInstalledError,
  loadSharp,
  resetSharpCache,
} from '../../engine/image/sharp-loader.ts';
import { info } from './output.ts';
import { promptYesNo } from './prompt.ts';

// biome-ignore lint/suspicious/noExplicitAny: sharp's type export varies by version
type SharpModule = any;

/**
 * Install sharp globally via bun or npm.
 * Returns true on success, false on failure.
 */
export async function installSharpGlobally(): Promise<boolean> {
  const { spawn } = await import('node:child_process');

  // Prefer bun if available, fall back to npm.
  const installer = await detectPackageManager();
  if (!installer) return false;

  return new Promise((resolve) => {
    const proc = spawn(installer, ['install', '-g', 'sharp'], { stdio: 'inherit' });
    proc.on('error', () => resolve(false));
    proc.on('close', (code) => {
      if (code === 0) {
        // Invalidate cache so next loadSharp() re-discovers it.
        resetSharpCache();
      }
      resolve(code === 0);
    });
  });
}

async function detectPackageManager(): Promise<'bun' | 'npm' | null> {
  const { spawnSync } = await import('node:child_process');

  // Check bun first (our preferred runtime).
  try {
    const result = spawnSync('bun', ['--version'], { stdio: 'ignore' });
    if (result.status === 0) return 'bun';
  } catch {
    // Not installed.
  }

  // Fall back to npm.
  try {
    const result = spawnSync('npm', ['--version'], { stdio: 'ignore' });
    if (result.status === 0) return 'npm';
  } catch {
    // Not installed.
  }

  return null;
}

/**
 * Load sharp, and if not installed, prompt the user to auto-install it.
 * Respects --yes and --quiet global flags.
 *
 * Returns the loaded sharp module, or throws if installation was declined/failed.
 */
export async function loadSharpWithPrompt(opts: {
  /** Skip the prompt and auto-install (e.g. from --yes flag). */
  autoYes?: boolean;
  /** Suppress prompts entirely — just throw if not found (e.g. from --json or --quiet). */
  noPrompt?: boolean;
}): Promise<SharpModule> {
  try {
    return await loadSharp();
  } catch (err) {
    if (!(err instanceof SharpNotInstalledError)) throw err;

    // --yes wins even when --json/--quiet also set noPrompt.
    let shouldInstall = opts.autoYes ?? false;
    if (!shouldInstall) {
      if (opts.noPrompt) throw err;
      shouldInstall = await promptYesNo(
        '\nsharp is not installed. Image processing requires it.\nInstall now? [y/N]',
      );
    }

    if (!shouldInstall) {
      throw err;
    }

    info('\nInstalling sharp (this may take a minute)...\n');
    const success = await installSharpGlobally();

    if (!success) {
      throw new Error(
        'Failed to install sharp automatically.\n' +
          'Please install manually: bun install -g sharp',
      );
    }

    info('\nSharp installed. Retrying operation...\n');
    return await loadSharp();
  }
}
