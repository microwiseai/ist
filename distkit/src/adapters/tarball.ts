/**
 * TarballPort adapter — deterministic in-memory tar.gz + sha256 digest.
 *
 * ★ Owner decision (P4b, 2026-08-08): tar handling = HAND-ROLLED ustar writer +
 * `node:zlib` gzip, using ONLY Node built-ins (`node:zlib`, `node:crypto`). The
 * internal `@glpkg/tarball` was investigated for reuse but is a poor fit for this
 * port's contract (it is disk/glob-based, returns a tmpdir PATH not bytes, emits
 * NO content digest, and `tar.create` is non-deterministic by default — mtime /
 * uid / gid / mode leak in). Standard `node-tar` fits equally awkwardly (file /
 * stream oriented → needs temp-dir staging + explicit mtime control + a `glob`
 * transitive dep). Hand-rolling keeps the `.` entry zero-dep AND adds zero
 * runtime deps to `./adapters`, while giving full control over determinism.
 *
 * Determinism guarantees (identical `files` content ⇒ byte-identical output ⇒
 * identical digest): entries are sorted by path; every header field that could
 * carry host/time state is pinned — mtime=0, mode=0644, uid/gid=0, empty
 * uname/gname. The gzip layer is `zlib.gzipSync` (Node writes mtime=0 in the
 * gzip header), so the whole `.tgz` is reproducible.
 *
 * The output is a standard POSIX `ustar` tar, gzip-compressed — extractable by
 * any conforming `tar` (verified by the round-trip test).
 */
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import type { TarballInput, TarballPort, TarballResult } from '../ports.js';

const BLOCK = 512;
const REGULAR_FILE = '0';

/**
 * A tarball entry declared an unsafe path. Refusing these fail-loud prevents a
 * crafted archive from writing OUTSIDE its extraction root (path traversal) or
 * carrying host-specific / ambiguous forms into the deterministic output.
 */
export class TarballPathError extends Error {
  readonly code = 'TARBALL_UNSAFE_PATH' as const;
  readonly path: string;
  constructor(path: string, reason: string) {
    super(
      `tarball: refusing unsafe entry path ${JSON.stringify(path)} — ${reason}. ` +
        `Only relative POSIX paths (no leading "/", no "." or ".." segments, ` +
        `no backslashes, no NUL) are allowed.`,
    );
    this.name = 'TarballPathError';
    this.path = path;
    Object.setPrototypeOf(this, TarballPathError.prototype);
  }
}

/**
 * Fail-loud validation of a tar entry path. Rejects anything that is not a plain
 * relative POSIX path, closing off path-traversal (`..`), absolute writes (`/…`),
 * and host/ambiguous forms (backslash, drive letter, UNC, NUL).
 */
function validateEntryPath(path: string): void {
  if (path.length === 0) throw new TarballPathError(path, 'path is empty');
  if (path.includes('\0')) throw new TarballPathError(path, 'path contains a NUL byte');
  if (path.includes('\\')) throw new TarballPathError(path, 'path contains a backslash');
  if (path.startsWith('/')) throw new TarballPathError(path, 'path is absolute (leading "/")');
  // Windows drive letter (`C:\…`, `C:/…`) or bare drive-relative form.
  if (/^[A-Za-z]:/.test(path)) throw new TarballPathError(path, 'path has a Windows drive letter');
  for (const seg of path.split('/')) {
    if (seg === '') throw new TarballPathError(path, 'path has an empty segment (leading/trailing/double slash)');
    if (seg === '.') throw new TarballPathError(path, 'path has a "." (current-dir) segment');
    if (seg === '..') throw new TarballPathError(path, 'path has a ".." (parent-dir) segment — traversal');
  }
}

/** Pinned metadata for reproducible headers (no host/time state). */
const FIXED_MODE = 0o644;
const FIXED_MTIME = 0;

/** Write an octal numeric field: zero-padded to `len-1` digits, then a NUL. */
function writeOctal(buf: Buffer, offset: number, value: number, len: number): void {
  const digits = len - 1;
  const octal = value.toString(8).padStart(digits, '0');
  buf.write(octal, offset, digits, 'ascii');
  buf.writeUInt8(0, offset + digits);
}

/** Build one 512-byte ustar header block for a regular file. */
function buildHeader(path: string, size: number): Buffer {
  // Fail loud on unsafe paths (traversal / absolute / host-ambiguous) BEFORE any
  // byte is emitted — a bad entry must never reach the archive.
  validateEntryPath(path);

  const nameBytes = Buffer.from(path, 'utf8');
  if (nameBytes.length > 100) {
    // ustar `prefix` splitting is not needed for our short manifest/lock paths;
    // fail loud rather than silently truncate a long name.
    throw new RangeError(
      `tarball: entry path "${path}" exceeds the 100-byte ustar name limit ` +
        `(${nameBytes.length} bytes). Use a shorter path.`,
    );
  }

  const h = Buffer.alloc(BLOCK, 0);
  nameBytes.copy(h, 0); // name        [0,100)
  writeOctal(h, 100, FIXED_MODE, 8); // mode        [100,108)
  writeOctal(h, 108, 0, 8); // uid         [108,116)
  writeOctal(h, 116, 0, 8); // gid         [116,124)
  writeOctal(h, 124, size, 12); // size        [124,136)
  writeOctal(h, 136, FIXED_MTIME, 12); // mtime       [136,148)
  // chksum   [148,156) — filled with spaces for the checksum computation.
  h.write('        ', 148, 8, 'ascii');
  h.write(REGULAR_FILE, 156, 1, 'ascii'); // typeflag    [156,157)
  // linkname [157,257) — zeros.
  h.write('ustar\0', 257, 6, 'ascii'); // magic       [257,263)
  h.write('00', 263, 2, 'ascii'); // version     [263,265)
  // uname/gname/devmajor/devminor/prefix — all zeros (deterministic, no host).

  // Checksum = unsigned sum of every header byte (chksum field = spaces above).
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i];
  // Written as 6 octal digits + NUL + space (the classic ustar convention).
  const chk = sum.toString(8).padStart(6, '0');
  h.write(chk, 148, 6, 'ascii');
  h.writeUInt8(0, 154);
  h.write(' ', 155, 1, 'ascii');

  return h;
}

/** Round `n` up to the next multiple of 512. */
function padTo512(n: number): number {
  return Math.ceil(n / BLOCK) * BLOCK;
}

/**
 * Build a deterministic tar.gz from in-memory files and its `sha256:<hex>`
 * digest. Pure/synchronous — no filesystem access.
 */
export function buildTarball(input: TarballInput): TarballResult {
  // Sort by path so the member order is independent of input order.
  const files = [...input.files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );

  const chunks: Buffer[] = [];
  for (const f of files) {
    const content = Buffer.from(f.content);
    chunks.push(buildHeader(f.path, content.length));
    const padded = Buffer.alloc(padTo512(content.length), 0);
    content.copy(padded, 0);
    chunks.push(padded);
  }
  // Two trailing zero blocks mark end-of-archive.
  chunks.push(Buffer.alloc(BLOCK * 2, 0));

  const tar = Buffer.concat(chunks);
  // gzipSync is deterministic (Node writes mtime=0 in the gzip header).
  const gz = gzipSync(tar);
  const digest = 'sha256:' + createHash('sha256').update(gz).digest('hex');

  return { bytes: new Uint8Array(gz), digest };
}

/**
 * Concrete {@link TarballPort} backed by {@link buildTarball}. Stateless;
 * a single instance can be shared across releases.
 */
export class DeterministicTarballAdapter implements TarballPort {
  build(input: TarballInput): TarballResult {
    return buildTarball(input);
  }
}
