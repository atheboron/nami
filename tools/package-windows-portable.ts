/**
 * Package a self-contained Windows portable ZIP archive for Nami.
 *
 * The resulting archive extracts into a single `Nami/` directory containing:
 *   - `Nami.exe`
 *   - `portable` (marker file that switches Nami to `<exe_dir>/data/`)
 *   - `THIRD_PARTY_NOTICES.md`
 *   - Optional sidecar DLLs next to `nami.exe` (such as `DirectML.dll`) and any `--extra-dll`
 *   - `models/ocr/*` offline PP-OCRv5 model files
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_EXE = path.join(ROOT, 'src-tauri', 'target', 'release', 'nami.exe');
export const DEFAULT_OCR_DIR = path.join(ROOT, 'src-tauri', 'resources', 'ocr-models');
export const DEFAULT_NOTICES = path.join(ROOT, 'docs', 'THIRD_PARTY_NOTICES.md');
export const PORTABLE_ROOT_DIR = 'Nami';
export const PORTABLE_MARKER_CONTENT =
  'This file enables Nami portable mode on Windows.\r\n'
  + 'All data, caches, and settings are stored in the adjacent "data" folder.\r\n'
  + 'Delete this file to switch back to standard system directories.\r\n';
export const REQUIRED_OCR_MODELS = [
  'PP-OCRv5_mobile_det.onnx',
  'PP-OCRv5_server_rec_fp16.keys.txt',
  'PP-OCRv5_server_rec_fp16.onnx',
] as const;

export interface ZipEntryInput {
  readonly name: string;
  readonly data: Buffer;
  readonly mtime?: Date;
}

export interface PackagePortableOptions {
  readonly root?: string;
  readonly exePath?: string;
  readonly ocrDir?: string;
  readonly noticesPath?: string;
  readonly outPath?: string;
  readonly version?: string;
  readonly requireOcr?: boolean;
  readonly extraDlls?: readonly string[];
  readonly log?: (message: string) => void;
}

export interface PackagePortableResult {
  readonly outPath: string;
  readonly entries: readonly string[];
  readonly zipBytes: number;
}

export function readAppVersion(root = ROOT): string {
  const confPath = path.join(root, 'src-tauri', 'tauri.conf.json');
  const parsed = JSON.parse(fs.readFileSync(confPath, 'utf8')) as { version?: unknown };
  if (typeof parsed.version !== 'string' || !parsed.version.trim()) {
    throw new Error(`Missing version in ${confPath}`);
  }
  return parsed.version.trim();
}

export function defaultPortableOutPath(version: string, root = ROOT): string {
  return path.join(
    root,
    'src-tauri',
    'target',
    'release',
    'bundle',
    'portable',
    `Nami_${version}_x64-portable.zip`,
  );
}

function encodeDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/** Builds a standard PKZIP archive (Deflate/Store, UTF-8 names) with zero external dependencies. */
export function buildZipBuffer(entries: readonly ZipEntryInput[]): Buffer {
  if (entries.length > 0xffff) {
    throw new Error(`Too many ZIP entries (${entries.length})`);
  }
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const seenLower = new Set<string>();
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of sorted) {
    const normalized = entry.name.replaceAll('\\', '/').replace(/^\/+/, '');
    if (!normalized || normalized.includes('..')) {
      throw new Error(`Invalid ZIP entry name: ${entry.name}`);
    }
    const lower = normalized.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`Duplicate ZIP entry (case-insensitive): ${normalized}`);
    }
    seenLower.add(lower);

    const nameBytes = Buffer.from(normalized, 'utf8');
    const raw = entry.data;
    if (raw.length > 0xffffffff) {
      throw new Error(`ZIP entry exceeds 4 GiB limit: ${normalized}`);
    }
    const crc = zlib.crc32(raw) >>> 0;
    const deflated = raw.length > 0 ? zlib.deflateRawSync(raw, { level: 6 }) : Buffer.alloc(0);
    const useDeflate = raw.length > 0 && deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const { dosTime, dosDate } = encodeDosDateTime(entry.mtime ?? new Date('2026-01-01T00:00:00Z'));

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBytes, payload);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by (MS-DOS / 2.0)
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0x20, 38); // external attrs (archive)
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + payload.length;
    if (offset > 0xffffffff) {
      throw new Error('ZIP archive exceeds 4 GiB ZIP32 offset limit');
    }
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function readRequiredNonEmptyFile(filePath: string, label: string): { data: Buffer; mtime: Date } {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required ${label}: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`Required ${label} must be a non-empty file: ${filePath}`);
  }
  return {
    data: fs.readFileSync(filePath),
    mtime: stat.mtime,
  };
}

export function packageWindowsPortable(options: PackagePortableOptions = {}): PackagePortableResult {
  const root = options.root ?? ROOT;
  const exePath = options.exePath ?? path.join(root, 'src-tauri', 'target', 'release', 'nami.exe');
  const ocrDir = options.ocrDir ?? path.join(root, 'src-tauri', 'resources', 'ocr-models');
  const noticesPath = options.noticesPath ?? path.join(root, 'docs', 'THIRD_PARTY_NOTICES.md');
  const version = options.version ?? readAppVersion(root);
  const outPath = options.outPath ?? defaultPortableOutPath(version, root);
  const requireOcr = options.requireOcr ?? false;
  const extraDlls = options.extraDlls ?? [];
  const log = options.log ?? ((msg: string) => console.log(msg));

  const entries: ZipEntryInput[] = [];
  const includedDllsLower = new Set<string>();

  const exeFile = readRequiredNonEmptyFile(exePath, 'Windows executable');
  entries.push({
    name: `${PORTABLE_ROOT_DIR}/Nami.exe`,
    data: exeFile.data,
    mtime: exeFile.mtime,
  });

  entries.push({
    name: `${PORTABLE_ROOT_DIR}/portable`,
    data: Buffer.from(PORTABLE_MARKER_CONTENT, 'utf8'),
    mtime: exeFile.mtime,
  });

  const noticesFile = readRequiredNonEmptyFile(noticesPath, 'third-party notices');
  entries.push({
    name: `${PORTABLE_ROOT_DIR}/THIRD_PARTY_NOTICES.md`,
    data: noticesFile.data,
    mtime: noticesFile.mtime,
  });

  // Include adjacent DirectML / ONNX Runtime sidecar DLLs next to nami.exe when present.
  const exeDir = path.dirname(exePath);
  if (fs.existsSync(exeDir)) {
    for (const entry of fs.readdirSync(exeDir).sort()) {
      if (!/^(onnxruntime.*|directml)\.dll$/i.test(entry)) continue;
      const fullPath = path.join(exeDir, entry);
      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || stat.size <= 0) continue;
      const lower = entry.toLowerCase();
      if (includedDllsLower.has(lower)) continue;
      includedDllsLower.add(lower);
      entries.push({
        name: `${PORTABLE_ROOT_DIR}/${entry}`,
        data: fs.readFileSync(fullPath),
        mtime: stat.mtime,
      });
    }
  }

  // Include explicitly requested extra runtime DLLs (e.g. app-local VC++ CRT DLLs when linked dynamically).
  for (const dllPath of extraDlls) {
    const trimmed = dllPath.trim();
    if (!trimmed) continue;
    const baseName = path.basename(trimmed);
    const lower = baseName.toLowerCase();
    if (includedDllsLower.has(lower)) continue;
    const dllFile = readRequiredNonEmptyFile(trimmed, `extra DLL (${baseName})`);
    includedDllsLower.add(lower);
    entries.push({
      name: `${PORTABLE_ROOT_DIR}/${baseName}`,
      data: dllFile.data,
      mtime: dllFile.mtime,
    });
  }

  // Include offline PP-OCRv5 models (skipping placeholder dotfiles such as .gitkeep).
  const ocrFiles: string[] = [];
  if (fs.existsSync(ocrDir)) {
    for (const entry of fs.readdirSync(ocrDir).sort()) {
      if (entry.startsWith('.')) continue;
      const fullPath = path.join(ocrDir, entry);
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      if (stat.size <= 0) {
        throw new Error(`OCR model file is empty: ${fullPath}`);
      }
      ocrFiles.push(entry);
      entries.push({
        name: `${PORTABLE_ROOT_DIR}/models/ocr/${entry}`,
        data: fs.readFileSync(fullPath),
        mtime: stat.mtime,
      });
    }
  }
  if (requireOcr) {
    const expected = [...REQUIRED_OCR_MODELS].sort().join(',');
    const actual = [...ocrFiles].sort().join(',');
    if (actual !== expected) {
      throw new Error(
        `Offline OCR models mismatch in ${ocrDir}: expected [${expected}], found [${actual || 'none'}]`,
      );
    }
  }

  const zipBuffer = buildZipBuffer(entries);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tempOut = `${outPath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tempOut, zipBuffer);
    fs.renameSync(tempOut, outPath);
  } catch (error) {
    fs.rmSync(tempOut, { force: true });
    throw error;
  }

  const entryNames = entries.map((e) => e.name).sort((a, b) => a.localeCompare(b));
  log(`Packaged Windows portable ZIP (${entryNames.length} entries, ${zipBuffer.length} bytes): ${outPath}`);
  return {
    outPath,
    entries: entryNames,
    zipBytes: zipBuffer.length,
  };
}

function runWindowsNoBundleBuild(root = ROOT): void {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(
    npmCmd,
    ['run', 'tauri', '--', 'build', '--config', 'src-tauri/tauri.windows.conf.json', '--no-bundle'],
    {
      cwd: root,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Windows build failed with exit code ${result.status}`);
  }
}

export function parseCliArgs(args: readonly string[]): {
  build: boolean;
  requireOcr: boolean;
  exePath?: string;
  ocrDir?: string;
  outPath?: string;
  extraDlls: string[];
} {
  let build = false;
  let requireOcr = false;
  let exePath: string | undefined;
  let ocrDir: string | undefined;
  let outPath: string | undefined;
  const extraDlls: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--build') {
      build = true;
    } else if (arg === '--require-ocr') {
      requireOcr = true;
    } else if (arg === '--exe' && i + 1 < args.length) {
      exePath = args[++i];
    } else if (arg === '--ocr-dir' && i + 1 < args.length) {
      ocrDir = args[++i];
    } else if (arg === '--out' && i + 1 < args.length) {
      outPath = args[++i];
    } else if (arg === '--extra-dll' && i + 1 < args.length) {
      const value = args[++i];
      for (const item of value.split(/[;,]/)) {
        if (item.trim()) extraDlls.push(item.trim());
      }
    } else {
      throw new Error(
        `Unknown or incomplete argument: ${arg}\n`
          + 'Usage: node tools/package-windows-portable.ts [--build] [--require-ocr] '
          + '[--exe <path>] [--ocr-dir <path>] [--out <path>] [--extra-dll <path>]',
      );
    }
  }
  return { build, requireOcr, exePath, ocrDir, outPath, extraDlls };
}

export function main(args: readonly string[] = process.argv.slice(2)): void {
  const parsed = parseCliArgs(args);
  if (parsed.build) {
    if (process.platform !== 'win32') {
      throw new Error('--build for Windows portable ZIP must be run on Windows.');
    }
    runWindowsNoBundleBuild(ROOT);
  }
  packageWindowsPortable({
    exePath: parsed.exePath,
    ocrDir: parsed.ocrDir,
    outPath: parsed.outPath,
    requireOcr: parsed.requireOcr,
    extraDlls: parsed.extraDlls,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
