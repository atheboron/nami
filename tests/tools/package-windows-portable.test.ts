import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  buildZipBuffer,
  defaultPortableOutPath,
  packageWindowsPortable,
  parseCliArgs,
  PORTABLE_MARKER_CONTENT,
  REQUIRED_OCR_MODELS,
} from '../../tools/package-windows-portable.ts';

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nami-portable-test-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

interface ParsedZipEntry {
  readonly data: Buffer;
  readonly method: number;
  readonly flags: number;
}

/** Strict PKZIP reader verifying Central Directory, Local File Header parity, UTF-8 bit, and CRC-32. */
function readZipEntries(buf: Buffer): Map<string, ParsedZipEntry> {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  expect(eocdOffset).toBeGreaterThanOrEqual(0);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);

  const result = new Map<string, ParsedZipEntry>();
  let cursor = centralOffset;
  for (let i = 0; i < entryCount; i++) {
    expect(buf.readUInt32LE(cursor)).toBe(0x02014b50);
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const nameBytes = buf.subarray(cursor + 46, cursor + 46 + nameLen);
    const name = nameBytes.toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    // Local File Header must match Central Directory fields exactly.
    expect(buf.readUInt32LE(localHeaderOffset)).toBe(0x04034b50);
    expect(buf.readUInt16LE(localHeaderOffset + 6)).toBe(flags);
    expect(flags & 0x0800).toBe(0x0800);
    expect(buf.readUInt16LE(localHeaderOffset + 8)).toBe(method);
    expect(buf.readUInt32LE(localHeaderOffset + 14)).toBe(expectedCrc);
    expect(buf.readUInt32LE(localHeaderOffset + 18)).toBe(compressedSize);
    expect(buf.readUInt32LE(localHeaderOffset + 22)).toBe(uncompressedSize);
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    expect(localNameLen).toBe(nameLen);
    const localName = buf
      .subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLen)
      .toString('utf8');
    expect(localName).toBe(name);

    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawPayload = buf.subarray(dataStart, dataStart + compressedSize);
    const decoded = method === 8 ? zlib.inflateRawSync(rawPayload) : rawPayload;
    expect(decoded.length).toBe(uncompressedSize);
    expect(zlib.crc32(decoded) >>> 0).toBe(expectedCrc);
    result.set(name, { data: Buffer.from(decoded), method, flags });
  }
  return result;
}

describe('tools/package-windows-portable.ts', () => {
  it('packages exe, portable marker, notices, sidecar/extra DLLs, and OCR models while skipping dotfiles and deduplicating DLLs case-insensitively', () => {
    withTempDir((tmpDir) => {
      const releaseDir = path.join(tmpDir, 'release');
      const ocrDir = path.join(tmpDir, 'ocr-models');
      const crtDir = path.join(tmpDir, 'crt');
      fs.mkdirSync(releaseDir, { recursive: true });
      fs.mkdirSync(ocrDir, { recursive: true });
      fs.mkdirSync(crtDir, { recursive: true });

      const exePath = path.join(releaseDir, 'nami.exe');
      const dmlPath = path.join(releaseDir, 'DirectML.dll');
      const dupDmlPath = path.join(crtDir, 'directml.dll');
      const vcPath = path.join(crtDir, 'vcruntime140.dll');
      const noticesPath = path.join(tmpDir, 'THIRD_PARTY_NOTICES.md');
      const outPath = path.join(tmpDir, 'out', 'Nami_1.0.0_x64-portable.zip');

      const exeBytes = Buffer.from('MZ-fake-nami-binary-'.repeat(200), 'utf8');
      const dmlBytes = Buffer.from('MZ-fake-directml-dll', 'utf8');
      const vcBytes = Buffer.from('MZ-fake-vcruntime-dll', 'utf8');
      const noticesBytes = Buffer.from('# Third-Party Notices\nMIT\n', 'utf8');

      fs.writeFileSync(exePath, exeBytes);
      fs.writeFileSync(dmlPath, dmlBytes);
      fs.writeFileSync(dupDmlPath, Buffer.from('duplicate-should-be-ignored', 'utf8'));
      fs.writeFileSync(vcPath, vcBytes);
      fs.writeFileSync(noticesPath, noticesBytes);
      fs.writeFileSync(path.join(ocrDir, '.gitkeep'), '', 'utf8');
      for (const model of REQUIRED_OCR_MODELS) {
        fs.writeFileSync(path.join(ocrDir, model), Buffer.from(`model:${model}`, 'utf8'));
      }

      const logs: string[] = [];
      const result = packageWindowsPortable({
        root: tmpDir,
        exePath,
        ocrDir,
        noticesPath,
        outPath,
        version: '1.0.0',
        requireOcr: true,
        extraDlls: [vcPath, dupDmlPath],
        log: (msg) => logs.push(msg),
      });

      expect(result.outPath).toBe(outPath);
      expect(fs.existsSync(outPath)).toBe(true);
      expect(logs.some((line) => line.includes('Nami_1.0.0_x64-portable.zip'))).toBe(true);

      const extracted = readZipEntries(fs.readFileSync(outPath));
      expect([...extracted.keys()].sort()).toEqual([
        'Nami/DirectML.dll',
        'Nami/Nami.exe',
        'Nami/THIRD_PARTY_NOTICES.md',
        'Nami/models/ocr/PP-OCRv5_mobile_det.onnx',
        'Nami/models/ocr/PP-OCRv5_server_rec_fp16.keys.txt',
        'Nami/models/ocr/PP-OCRv5_server_rec_fp16.onnx',
        'Nami/portable',
        'Nami/vcruntime140.dll',
      ]);
      expect(extracted.get('Nami/Nami.exe')?.data).toEqual(exeBytes);
      expect(extracted.get('Nami/DirectML.dll')?.data).toEqual(dmlBytes);
      expect(extracted.get('Nami/vcruntime140.dll')?.data).toEqual(vcBytes);
      expect(extracted.get('Nami/THIRD_PARTY_NOTICES.md')?.data).toEqual(noticesBytes);
      expect(extracted.get('Nami/portable')?.data.toString('utf8')).toBe(PORTABLE_MARKER_CONTENT);
      expect(extracted.has('Nami/models/ocr/.gitkeep')).toBe(false);
    });
  });

  it('switches between Store and Deflate and preserves non-ASCII UTF-8 entry names', () => {
    const empty = Buffer.alloc(0);
    const tinyIncompressible = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
    const compressible = Buffer.from('Nami portable payload '.repeat(200), 'utf8');

    const zip = buildZipBuffer([
      { name: 'Nami/空文件.txt', data: empty },
      { name: 'Nami/tiny.bin', data: tinyIncompressible },
      { name: 'Nami/说明/readme.txt', data: compressible },
    ]);

    const entries = readZipEntries(zip);
    expect(entries.get('Nami/空文件.txt')).toEqual({ data: empty, method: 0, flags: 0x0800 });
    expect(entries.get('Nami/tiny.bin')).toEqual({
      data: tinyIncompressible,
      method: 0,
      flags: 0x0800,
    });
    expect(entries.get('Nami/说明/readme.txt')).toEqual({
      data: compressible,
      method: 8,
      flags: 0x0800,
    });
  });

  it('rejects missing OCR models when --require-ocr is enabled', () => {
    withTempDir((tmpDir) => {
      const exePath = path.join(tmpDir, 'nami.exe');
      const ocrDir = path.join(tmpDir, 'ocr-models');
      const noticesPath = path.join(tmpDir, 'THIRD_PARTY_NOTICES.md');
      fs.mkdirSync(ocrDir, { recursive: true });
      fs.writeFileSync(exePath, Buffer.from('MZ', 'utf8'));
      fs.writeFileSync(noticesPath, Buffer.from('notices', 'utf8'));
      fs.writeFileSync(path.join(ocrDir, '.gitkeep'), '', 'utf8');

      expect(() =>
        packageWindowsPortable({
          root: tmpDir,
          exePath,
          ocrDir,
          noticesPath,
          outPath: path.join(tmpDir, 'out.zip'),
          version: '1.0.0',
          requireOcr: true,
          log: () => {},
        }),
      ).toThrow(/Offline OCR models mismatch/);
    });
  });

  it('rejects duplicate entries and path traversal in ZIP builder', () => {
    expect(() =>
      buildZipBuffer([
        { name: 'Nami/DirectML.dll', data: Buffer.from('a') },
        { name: 'Nami/directml.dll', data: Buffer.from('b') },
      ]),
    ).toThrow(/Duplicate ZIP entry/);

    expect(() =>
      buildZipBuffer([{ name: 'Nami/../escape.txt', data: Buffer.from('x') }]),
    ).toThrow(/Invalid ZIP entry name/);
  });

  it('parses CLI flags, rejects incomplete arguments, and computes standard release filename', () => {
    expect(
      parseCliArgs([
        '--build',
        '--require-ocr',
        '--exe',
        'dist/nami.exe',
        '--out',
        'out/Nami.zip',
        '--extra-dll',
        'a.dll,b.dll',
        '--extra-dll',
        'c.dll',
      ]),
    ).toEqual({
      build: true,
      requireOcr: true,
      exePath: 'dist/nami.exe',
      ocrDir: undefined,
      outPath: 'out/Nami.zip',
      extraDlls: ['a.dll', 'b.dll', 'c.dll'],
    });

    expect(() => parseCliArgs(['--exe'])).toThrow(/Unknown or incomplete argument/);
    expect(() => parseCliArgs(['--unknown'])).toThrow(/Unknown or incomplete argument/);
    expect(path.basename(defaultPortableOutPath('1.2.3'))).toBe('Nami_1.2.3_x64-portable.zip');
  });
});
