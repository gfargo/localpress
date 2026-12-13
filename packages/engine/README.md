# @gfargo/localpress-engine

The image engine from [localpress](https://github.com/gfargo/localpress), as a plain Node library. Bytes go in, optimized bytes and before/after stats come out. It has no WordPress, CLI, config or network code.

It's the same code the `localpress optimize`/`convert`/`resize` commands run. With the default sharp encoder, the same sharp version and the same options, it produces the same bytes. The optional jSquash encoder gives stable bytes on Node; the CLI's x64 builds (Bun) can encode it differently.

## Install

```bash
npm install @gfargo/localpress-engine sharp
```

- Node 22 or newer, ESM only.
- `sharp` (>= 0.33) is a peer dependency. Install it yourself, or reuse the copy your build already has.
- The optional jSquash WASM encoders (`encoder: 'jsquash'`) need the matching `@jsquash/*` packages (`@jsquash/webp`, `@jsquash/jpeg`, `@jsquash/avif`, `@jsquash/png`, `@jsquash/oxipng`). They are optional peers, loaded only when you ask for that encoder.

## Use

```js
import { readFile, writeFile } from 'node:fs/promises';
import { optimizeImage, AnimatedImageError, UnsupportedFormatError } from '@gfargo/localpress-engine';

const input = await readFile('screenshot.png');
const { bytes, before, after } = await optimizeImage(input, 'image/png', { toFormat: 'webp', quality: 85 });
await writeFile('screenshot.webp', bytes);
console.log(`${before.sizeBytes} → ${after.sizeBytes} bytes`);
```

### Options (`OptimizeOptions`)

| Option | Default | Notes |
| --- | --- | --- |
| `toFormat` | source format | `'jpeg' \| 'png' \| 'webp' \| 'avif' \| 'gif'` |
| `quality` | 80 (AVIF 65) | 0–100, codec-specific |
| `mode` | lossless for PNG, else lossy | `'lossy' \| 'lossless'` |
| `maxWidth` / `maxHeight` | none | fit inside, never enlarges |
| `stripMetadata` | `true` | EXIF orientation is always applied first |
| `targetSizeBytes` | none | binary-searches quality (jpeg/webp/avif) |
| `encoder` | `'sharp'` | `'jsquash'` uses the WASM codecs |

### Errors to handle

- `AnimatedImageError`: the source is animated and the target can't hold animation (e.g. GIF → JPEG). Animated GIF → WebP stays animated.
- `UnsupportedFormatError`: the target isn't something the engine can encode (e.g. SVG). Skip the file.
- `SharpNotInstalledError`: sharp couldn't be loaded. The engine never prompts or installs anything.

Also exported: `mimeToFormat`, `mimeToExtension`, `formatToMime`, `loadSharp`, `isSharpAvailable`, and the `ImageFormat`, `ImageInfo`, `OptimizeOptions`, `OptimizeResult` and `CompressionMode` types.

## License

MIT
