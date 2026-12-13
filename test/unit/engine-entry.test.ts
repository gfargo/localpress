/**
 * Guards for the standalone engine package (@gfargo/localpress-engine).
 *
 * The package is built from src/engine/image/index.ts, so anything that file
 * reaches ends up in a Node project's build. These tests walk the import
 * graph statically (static and dynamic imports) and fail if it reaches CLI,
 * site-config, logging, MCP or ONNX code, or a package the engine package
 * doesn't declare.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..', '..');
const engineDir = join(root, 'src', 'engine', 'image');
const entry = join(engineDir, 'index.ts');

const IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function walk(): { files: Set<string>; bare: Set<string> } {
  const files = new Set<string>();
  const bare = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (files.has(file)) continue;
    files.add(file);
    const src = readFileSync(file, 'utf8');
    for (const match of src.matchAll(IMPORT_RE)) {
      const spec = match[1] ?? match[2];
      if (!spec) continue;
      if (spec.startsWith('.')) {
        queue.push(resolve(dirname(file), spec));
      } else {
        bare.add(spec);
      }
    }
  }
  return { files, bare };
}

function packageName(spec: string): string {
  if (spec.startsWith('node:')) return 'node:';
  const parts = spec.split('/');
  return spec.startsWith('@') ? `${parts[0]}/${parts[1]}` : (parts[0] as string);
}

describe('engine entry import graph', () => {
  const { files, bare } = walk();

  test('stays inside src/engine/image', () => {
    const outside = [...files].filter((f) => !f.startsWith(`${engineDir}/`));
    expect(outside.map((f) => relative(root, f))).toEqual([]);
  });

  test('only imports packages the engine package declares', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'packages', 'engine', 'package.json'), 'utf8'));
    const declared = new Set([
      'node:',
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
    ]);
    const undeclared = [...bare].map(packageName).filter((name) => !declared.has(name));
    expect(undeclared).toEqual([]);
  });

  test('never reaches pino, ink, commander, MCP or onnxruntime', () => {
    const banned = [
      'pino',
      'ink',
      'react',
      'commander',
      '@modelcontextprotocol/sdk',
      'onnxruntime-node',
    ];
    expect([...bare].map(packageName).filter((name) => banned.includes(name))).toEqual([]);
  });
});

describe('engine package manifest', () => {
  const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const enginePkg = JSON.parse(
    readFileSync(join(root, 'packages', 'engine', 'package.json'), 'utf8'),
  );

  test('version tracks the root package (release-please bumps both)', () => {
    expect(enginePkg.version).toBe(rootPkg.version);
  });

  test('is scoped (the unscoped `localpress` name on npm is someone else’s)', () => {
    expect(enginePkg.name).toBe('@gfargo/localpress-engine');
  });

  test('takes sharp as a peer, not a dependency', () => {
    expect(enginePkg.peerDependencies?.sharp).toBeDefined();
    expect(enginePkg.dependencies?.sharp).toBeUndefined();
  });
});

describe('engine entry exports', () => {
  test('exposes the documented surface', async () => {
    const mod = await import('../../src/engine/image/index.ts');
    for (const name of [
      'optimizeImage',
      'mimeToFormat',
      'AnimatedImageError',
      'UnsupportedFormatError',
      'SharpNotInstalledError',
      'optimizeLocalFiles',
      'localOutputRelativePath',
      'LocalBatchUsageError',
    ]) {
      expect(mod).toHaveProperty(name);
    }
  });
});
