/**
 * @jsquash/webp ships a SIMD and a scalar encoder build. JavaScriptCore (Bun)
 * on x64 runs the SIMD build to wrong bytes that vary from call to call, so
 * the engine uses the scalar build there (see `selectWebpBuild` in
 * src/engine/image/jsquash.ts). On every other runtime/arch the two builds
 * write identical bytes, and SIMD stays the default for speed.
 */

import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { selectWebpBuild } from '../../src/engine/image/jsquash.ts';
import { optimizeImage } from '../../src/engine/image/optimize.ts';

describe('selectWebpBuild', () => {
  test('Bun on x64 uses the scalar build even when SIMD is supported', () => {
    expect(selectWebpBuild({ simdSupported: true, isBun: true, arch: 'x64' })).toBe('scalar');
  });

  test('SIMD elsewhere when supported', () => {
    expect(selectWebpBuild({ simdSupported: true, isBun: true, arch: 'arm64' })).toBe('simd');
    expect(selectWebpBuild({ simdSupported: true, isBun: false, arch: 'x64' })).toBe('simd');
    expect(selectWebpBuild({ simdSupported: true, isBun: false, arch: 'arm64' })).toBe('simd');
  });

  test('scalar when SIMD is unsupported', () => {
    expect(selectWebpBuild({ simdSupported: false, isBun: false, arch: 'x64' })).toBe('scalar');
    expect(selectWebpBuild({ simdSupported: false, isBun: true, arch: 'arm64' })).toBe('scalar');
  });
});

describe('jSquash WebP output is deterministic', () => {
  test('the same input encodes to the same bytes on repeated calls', async () => {
    const sharp = (await import('sharp')).default;
    const width = 96;
    const height = 64;
    const raw = Buffer.alloc(width * height * 3);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 37) % 251;
    const png = await sharp(raw, { raw: { width, height, channels: 3 } })
      .png()
      .toBuffer();

    const hashes = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const result = await optimizeImage(png, 'image/png', {
        toFormat: 'webp',
        quality: 85,
        encoder: 'jsquash',
      });
      expect(result.appliedSteps).toContain('jsquash/webp');
      hashes.add(createHash('sha256').update(result.bytes).digest('hex'));
    }
    expect(hashes.size).toBe(1);
  });
});
