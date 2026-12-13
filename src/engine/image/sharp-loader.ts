/**
 * Sharp loader with smart path discovery.
 *
 * Sharp is a native module (libvips bindings) that can't be bundled into
 * Bun's compiled single-file binaries. This loader finds sharp in two ways:
 *
 *   1. Standard module resolution (works in dev mode / local node_modules)
 *   2. Well-known global paths (Bun, npm, Homebrew, yarn globals)
 *
 * It never prompts or installs anything: this module is part of the
 * standalone engine package (`@gfargo/localpress-engine`), so it must not
 * import CLI code. The CLI's interactive auto-install lives in
 * `src/cli/utils/sharp-install.ts`.
 *
 * Results are cached — the module resolution only happens once per process.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// biome-ignore lint/suspicious/noExplicitAny: sharp's type export varies by version
type SharpModule = any;

let cachedSharp: SharpModule | null = null;

/**
 * Well-known global paths where sharp might be installed.
 * Ordered by likelihood of containing sharp.
 */
function globalNodeModulesPaths(): string[] {
  const home = homedir();
  return [
    // Bun globals (most likely for our users)
    join(home, '.bun', 'install', 'global', 'node_modules'),
    // npm globals (Homebrew and system npm)
    '/opt/homebrew/lib/node_modules',
    '/usr/local/lib/node_modules',
    join(home, '.npm-global', 'lib', 'node_modules'),
    // Yarn globals
    join(home, '.config', 'yarn', 'global', 'node_modules'),
    // Windows paths
    join(process.env.APPDATA ?? '', 'npm', 'node_modules'),
    join(home, 'AppData', 'Roaming', 'npm', 'node_modules'),
  ].filter((p) => p && p !== '/node_modules');
}

/**
 * Try to find sharp in one of the well-known global paths.
 * Returns the absolute path to the sharp package directory, or null.
 */
function findSharpInGlobals(): string | null {
  for (const basePath of globalNodeModulesPaths()) {
    const sharpPath = join(basePath, 'sharp');
    if (existsSync(join(sharpPath, 'package.json'))) {
      return sharpPath;
    }
  }
  return null;
}

/**
 * Load sharp, trying standard resolution first, then well-known global paths.
 * Does NOT prompt for install — the CLI's loadSharpWithPrompt()
 * (src/cli/utils/sharp-install.ts) does that.
 */
export async function loadSharp(): Promise<SharpModule> {
  if (cachedSharp) return cachedSharp;

  // Try 1: Standard module resolution (dev mode, local node_modules).
  try {
    const mod = await import('sharp');
    cachedSharp = mod.default;
    return cachedSharp;
  } catch {
    // Not in local node_modules — try global paths.
  }

  // Try 2: Well-known global paths.
  const globalPath = findSharpInGlobals();
  if (globalPath) {
    try {
      const mod = await import(globalPath);
      cachedSharp = mod.default;
      return cachedSharp;
    } catch {
      // Path exists but import failed — fall through to error.
    }
  }

  throw new SharpNotInstalledError();
}

/**
 * Forget the cached module so the next loadSharp() resolves again
 * (used after a global install).
 */
export function resetSharpCache(): void {
  cachedSharp = null;
}

/**
 * Check if sharp is available without throwing.
 */
export async function isSharpAvailable(): Promise<boolean> {
  try {
    await loadSharp();
    return true;
  } catch {
    return false;
  }
}

/**
 * Custom error class that commands can detect and offer auto-install.
 */
export class SharpNotInstalledError extends Error {
  constructor() {
    super(
      'sharp is not installed. Image processing requires sharp (libvips).\n\n' +
        'Quick fix:\n' +
        '  bun install -g sharp\n\n' +
        'Or with npm:\n' +
        '  npm install -g sharp\n\n' +
        'On macOS with Homebrew:\n' +
        '  brew install vips && bun install -g sharp\n\n' +
        'Or run `localpress doctor --fix` to install automatically.\n' +
        'See: https://sharp.pixelplumbing.com/install',
    );
    this.name = 'SharpNotInstalledError';
  }
}
