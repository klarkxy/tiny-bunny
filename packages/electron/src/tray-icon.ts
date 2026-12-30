import { deflateSync } from 'node:zlib';
import { type NativeImage, nativeImage } from 'electron';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const lengthBytes = Buffer.alloc(4);
  lengthBytes.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBytes = Buffer.alloc(4);
  crcBytes.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lengthBytes, typeBytes, data, crcBytes]);
}

function renderBunnyPng(size: number): Buffer {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // PNG filter type 0 (None)
    for (let x = 0; x < size; x += 1) {
      const nx = (x - cx) / (size / 2);
      const ny = (y - cy) / (size / 2);
      const dist = Math.hypot(nx, ny);
      const idx = rowStart + 1 + x * 4;

      if (dist <= 0.92) {
        // Warm terracotta-cream badge with subtle bunny ear silhouette
        const inLeftEar =
          Math.hypot((nx + 0.28) * 2.4, (ny + 0.36) * 1.15) <= 0.45;
        const inRightEar =
          Math.hypot((nx - 0.28) * 2.4, (ny + 0.36) * 1.15) <= 0.45;
        const inFace = Math.hypot(nx * 1.15, (ny - 0.22) * 1.35) <= 0.54;
        if (inLeftEar || inRightEar || inFace) {
          raw[idx] = 252;
          raw[idx + 1] = 247;
          raw[idx + 2] = 240;
          raw[idx + 3] = 255;
        } else {
          raw[idx] = 199;
          raw[idx + 1] = 104;
          raw[idx + 2] = 69;
          raw[idx + 3] = 255;
        }
      } else {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function createTrayIcon(): NativeImage {
  const image = nativeImage.createFromBuffer(renderBunnyPng(32));
  return image.resize({ width: 16, height: 16 });
}
