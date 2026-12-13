/**
 * Minimal GIF header reader: logical screen size and whether the file holds
 * more than one frame. It walks the block structure (no LZW decoding), so a
 * batch run can decide between the still and the video path for every GIF on
 * every run — including up-to-date checks — without decoding a single frame.
 */

export interface GifInfo {
  /** Logical screen width (what decoders, ffmpeg included, render at). */
  width: number;
  /** Logical screen height. */
  height: number;
  /** Number of image frames found, counted up to `stopAt`. */
  frames: number;
  /** True when the file holds two or more frames. */
  animated: boolean;
}

const HEADER_87A = 'GIF87a';
const HEADER_89A = 'GIF89a';

/**
 * Read a GIF's logical size and frame count. Returns `null` when `bytes` is
 * not a GIF. A truncated or malformed file reports the frames found before
 * the damage, so a broken animation still counts as animated if two frames
 * were readable.
 *
 * @param stopAt stop counting once this many frames are seen (default 2:
 *   enough to tell still from animated without walking a long animation).
 */
export function readGifInfo(bytes: Uint8Array, stopAt = 2): GifInfo | null {
  if (bytes.length < 13) return null;
  const sig = String.fromCharCode(...bytes.subarray(0, 6));
  if (sig !== HEADER_87A && sig !== HEADER_89A) return null;

  const width = bytes[6] | (bytes[7] << 8);
  const height = bytes[8] | (bytes[9] << 8);
  const packed = bytes[10];
  let pos = 13;
  if (packed & 0x80) pos += 3 * (1 << ((packed & 0x07) + 1));

  let frames = 0;
  const skipSubBlocks = (): boolean => {
    while (pos < bytes.length) {
      const size = bytes[pos];
      pos += 1;
      if (size === 0) return true;
      pos += size;
    }
    return false;
  };

  while (pos < bytes.length && frames < stopAt) {
    const introducer = bytes[pos];
    if (introducer === 0x3b) break; // trailer
    if (introducer === 0x21) {
      // Extension: introducer, label, then data sub-blocks.
      pos += 2;
      if (!skipSubBlocks()) break;
    } else if (introducer === 0x2c) {
      // Image descriptor (10 bytes incl. introducer), optional local color
      // table, LZW minimum code size byte, then image data sub-blocks.
      if (pos + 10 > bytes.length) break;
      const imgPacked = bytes[pos + 9];
      pos += 10;
      if (imgPacked & 0x80) pos += 3 * (1 << ((imgPacked & 0x07) + 1));
      pos += 1;
      if (!skipSubBlocks()) {
        frames++;
        break;
      }
      frames++;
    } else {
      break; // unknown block: stop rather than guess
    }
  }

  return { width, height, frames, animated: frames > 1 };
}
