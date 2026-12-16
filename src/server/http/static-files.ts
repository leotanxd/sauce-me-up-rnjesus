/** Static file serving with Starlette StaticFiles/FileResponse parity.
 *
 * Behaviour mirrored from the Python oracle (Starlette, html=True,
 * follow_symlink=False):
 * - realpath containment: symlinks escaping the dist root 404, while
 *   symlinks whose target stays inside dist are served;
 * - directory index.html, with a 307 redirect to add the trailing
 *   slash when a directory URL lacks it;
 * - a dist 404.html, when present, is served with status 404 for
 *   unknown paths; otherwise unknown paths are a JSON 404 (no SPA
 *   fallback);
 * - weak/list/star If-None-Match and If-Modified-Since conditional
 *   requests (304 carries only the ETag from this handler);
 * - complete Range support: single, suffix, open-ended, merged
 *   overlapping/adjacent, and multipart/byteranges responses,
 *   If-Range, Starlette's malformed (400) and unsatisfiable (416,
 *   empty body) shapes, and the >100 range-specs ignore rule.
 */

import { createHash, randomBytes } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import {
  open,
  readFile,
  readdir,
  realpath,
  stat,
  type FileHandle,
} from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { cacheControlFor } from "./cache-headers.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const MAX_RANGES = 100;

/** Precompressed variant encodings served from build-time sidecars
 * (`<file>.br` / `<file>.gz`, written by scripts/precompress.ts).
 * Ranges always serve identity; variants carry their own ETag. */
export type ContentEncoding = "br" | "gzip";

/** Pick a precompressed variant from Accept-Encoding (q-values
 * honoured, `*` matches any, explicit q=0 forbids). Brotli wins
 * ties. Returns null for identity. */
export function chooseEncoding(
  header: string | undefined,
  available: readonly ContentEncoding[],
): ContentEncoding | null {
  if (!header || available.length === 0) return null;
  const quality = new Map<string, number>();
  for (const part of header.split(",")) {
    const [name, ...params] = part.trim().split(";");
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(param);
      if (match) q = Number.parseFloat(match[1]);
    }
    quality.set(name.trim().toLowerCase(), q);
  }
  let best: ContentEncoding | null = null;
  let bestQ = 0;
  for (const encoding of ["br", "gzip"] as const) {
    if (!available.includes(encoding)) continue;
    const q = quality.get(encoding) ?? quality.get("*") ?? 0;
    if (q > bestQ) {
      best = encoding;
      bestQ = q;
    }
  }
  return best;
}

interface ManifestEntry {
  realPath: string;
  size: number;
  mtimeMs: number;
  etag: string;
  lastModified: string;
  contentType: string;
  body: Buffer | null;
  variants: Partial<Record<ContentEncoding, Buffer>>;
}

export interface ByteRange {
  start: number;
  endExclusive: number;
}

export type RangeParseResult =
  | { kind: "none" }
  | { kind: "ranges"; ranges: ByteRange[] }
  | { kind: "malformed"; message: string }
  | { kind: "unsatisfiable" };

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": String(body.length),
    ...extraHeaders,
  });
  res.end(req.method === "HEAD" ? undefined : body);
}

function sendPlain(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  message: string,
  extraHeaders: Record<string, string> = {},
): void {
  const body = Buffer.from(message);
  res.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(body.length),
    ...extraHeaders,
  });
  res.end(req.method === "HEAD" ? undefined : body);
}

function etagFor(size: number, mtimeMs: number): string {
  const digest = createHash("md5")
    .update(`${size}-${Math.trunc(mtimeMs)}`)
    .digest("hex");
  return `"${digest}"`;
}

export function isInsideDirectory(rootRealPath: string, candidateRealPath: string): boolean {
  return (
    candidateRealPath === rootRealPath ||
    candidateRealPath.startsWith(`${rootRealPath}${path.sep}`)
  );
}

/** Starlette StaticFiles.is_not_modified, exactly. Note a present but
 * whitespace-only If-None-Match still suppresses If-Modified-Since,
 * matching the oracle. */
export function isNotModified(
  headers: IncomingMessage["headers"],
  etag: string,
  mtimeMs: number,
): boolean {
  const ifNoneMatch = headers["if-none-match"];
  if (ifNoneMatch !== undefined && ifNoneMatch !== "") {
    if (ifNoneMatch.trim() === "*") return true;
    return ifNoneMatch
      .split(",")
      .map((tag) => tag.trim().replace(/^W\//, ""))
      .includes(etag);
  }
  const ifModifiedSince = headers["if-modified-since"];
  if (ifModifiedSince) {
    const parsed = Date.parse(ifModifiedSince);
    if (!Number.isNaN(parsed)) {
      return Math.floor(mtimeMs / 1000) <= Math.floor(parsed / 1000);
    }
  }
  return false;
}

/** Python int() accepts a sign and single underscores between digits. */
function parseRangeInteger(text: string): bigint | null {
  if (!/^[+-]?\d(?:_?\d)*$/.test(text)) return null;
  try {
    return BigInt(text.replaceAll("_", ""));
  } catch {
    return null;
  }
}

/** Starlette FileResponse._parse_range_header, exactly. */
export function parseRangeHeader(header: string | undefined, size: number): RangeParseResult {
  if (header === undefined) return { kind: "none" };
  const eq = header.indexOf("=");
  if (eq === -1) return { kind: "malformed", message: "Malformed range header." };
  const unit = header.slice(0, eq).trim().toLowerCase();
  if (unit !== "bytes") {
    return { kind: "malformed", message: "Only support bytes range" };
  }
  const rangeText = header.slice(eq + 1);
  const parts = rangeText.split(",");
  if (parts.length > MAX_RANGES) return { kind: "none" };

  const sizeBig = BigInt(size);
  const ranges: Array<{ start: bigint; endExclusive: bigint }> = [];
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (part === "" || part === "-") continue;
    const dash = part.indexOf("-");
    if (dash === -1) continue;
    const startText = part.slice(0, dash).trim();
    const endText = part.slice(dash + 1).trim();
    if (startText === "") {
      const suffix = parseRangeInteger(endText);
      if (suffix === null) continue;
      const start = sizeBig - suffix > 0n ? sizeBig - suffix : 0n;
      ranges.push({ start, endExclusive: sizeBig });
    } else {
      const start = parseRangeInteger(startText);
      if (start === null) continue;
      let endExclusive = sizeBig;
      if (endText !== "") {
        const end = parseRangeInteger(endText);
        if (end === null) continue;
        if (end < sizeBig) endExclusive = end + 1n;
      }
      ranges.push({ start, endExclusive });
    }
  }

  if (ranges.length === 0) {
    return { kind: "malformed", message: "Range header: range must be requested" };
  }
  if (ranges.some(({ start }) => start < 0n || start >= sizeBig)) {
    return { kind: "unsatisfiable" };
  }
  if (ranges.some(({ start, endExclusive }) => start >= endExclusive)) {
    return {
      kind: "malformed",
      message: "Range header: start must be less than end",
    };
  }

  const sorted = ranges
    .map(({ start, endExclusive }) => ({
      start: Number(start),
      endExclusive: Number(endExclusive),
    }))
    .sort((a, b) => a.start - b.start || a.endExclusive - b.endExclusive);
  const merged: ByteRange[] = [sorted[0]];
  for (const range of sorted.slice(1)) {
    const last = merged[merged.length - 1];
    if (range.start <= last.endExclusive) {
      last.endExclusive = Math.max(last.endExclusive, range.endExclusive);
    } else {
      merged.push({ ...range });
    }
  }
  return { kind: "ranges", ranges: merged };
}

function multipartPartHeader(
  range: ByteRange,
  boundary: string,
  contentType: string,
  size: number,
): string {
  return (
    `--${boundary}\r\n` +
    `Content-Type: ${contentType}\r\n` +
    `Content-Range: bytes ${range.start}-${range.endExclusive - 1}/${size}\r\n` +
    `\r\n`
  );
}

function multipartContentLength(
  ranges: ByteRange[],
  boundary: string,
  contentType: string,
  size: number,
): number {
  let total = Buffer.byteLength(`--${boundary}--`);
  for (const range of ranges) {
    total += Buffer.byteLength(multipartPartHeader(range, boundary, contentType, size));
    total += range.endExclusive - range.start;
    total += 2; // CRLF after each part's bytes
  }
  return total;
}

async function writeChunk(res: ServerResponse, chunk: Buffer | string): Promise<void> {
  if (res.destroyed || res.writableEnded) return;
  if (!res.write(chunk)) {
    await new Promise<void>((resolve) => {
      res.once("drain", resolve);
      res.once("close", resolve);
    });
  }
}

async function streamSlice(
  handle: FileHandle,
  range: ByteRange,
  res: ServerResponse,
): Promise<void> {
  // Positioned reads from the opened handle: streamed in chunks,
  // never the whole file, and safe to call repeatedly for
  // multipart ranges (unlike successive handle read streams).
  let position = range.start;
  while (position < range.endExclusive) {
    if (res.destroyed || res.writableEnded) return;
    const length = Math.min(256 * 1024, range.endExclusive - position);
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    if (bytesRead === 0) return; // file shrank under us; stop cleanly
    position += bytesRead;
    await writeChunk(res, buffer.subarray(0, bytesRead));
  }
}

/** Stream one slice via a path read stream (pipe backpressure). */
async function streamFileSlice(
  filePath: string,
  range: ByteRange,
  res: ServerResponse,
): Promise<void> {
  if (range.endExclusive <= range.start) return;
  const stream = createReadStream(filePath, {
    start: range.start,
    end: range.endExclusive - 1,
    highWaterMark: 256 * 1024,
  });
  await new Promise<void>((resolve, reject) => {
    stream.on("error", reject);
    res.on("finish", resolve);
    res.on("close", () => {
      stream.destroy();
      resolve();
    });
    stream.pipe(res);
  });
}

interface LookupResult {
  realPath: string;
  info: Stats;
}

class PermissionDenied extends Error {}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "EACCES" || code === "EPERM";
}

export type StaticHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  search?: string,
) => Promise<void>;

/** Create a static handler with the dist root realpath resolved once.
 *
 * Manifest cache (optimization slice A): dist is walked once at
 * first use; pathname → metadata/body/precompressed variants.
 * Hashed /assets/* entries are immutable and served with no
 * per-request fs ops. Non-hashed entries are validated with one
 * stat (size+mtime); a mismatch falls through to the full lookup
 * path, so rebuilds and symlink semantics are unchanged. Unknown
 * paths always take the full realpath-containment lookup. */
export function createStaticHandler(distDir: string | null): StaticHandler {
  const contentCache = new Map<
    string,
    { size: number; mtimeMs: number; body: Buffer }
  >();
  let rootRealPromise: Promise<string | null> | null = null;
  const rootReal = (): Promise<string | null> => {
    rootRealPromise ??= distDir
      ? realpath(distDir).catch(() => null)
      : Promise.resolve(null);
    return rootRealPromise;
  };

  let manifestPromise: Promise<Map<string, ManifestEntry>> | null = null;
  const manifest = (root: string): Promise<Map<string, ManifestEntry>> => {
    manifestPromise ??= (async () => {
      const entries = new Map<string, ManifestEntry>();
      const walk = async (dir: string, prefix: string): Promise<void> => {
        let names;
        try {
          names = await readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const name of names) {
          const full = path.join(dir, name.name);
          const key = `${prefix}/${name.name}`;
          if (name.isDirectory()) {
            await walk(full, key);
            continue;
          }
          if (name.name.endsWith(".br") || name.name.endsWith(".gz")) continue;
          let real: string;
          let info: Stats;
          try {
            real = await realpath(full);
            if (!isInsideDirectory(root, real)) continue;
            info = await stat(real);
          } catch {
            continue;
          }
          if (!info.isFile()) continue;
          const variants: ManifestEntry["variants"] = {};
          for (const [encoding, suffix] of [
            ["br", ".br"],
            ["gzip", ".gz"],
          ] as const) {
            try {
              variants[encoding] = await readFile(`${real}${suffix}`);
            } catch {
              // no sidecar for this file/encoding
            }
          }
          entries.set(key, {
            realPath: real,
            size: info.size,
            mtimeMs: info.mtimeMs,
            etag: etagFor(info.size, info.mtimeMs),
            lastModified: info.mtime.toUTCString(),
            contentType:
              MIME_TYPES[path.extname(real).toLowerCase()] ??
              "application/octet-stream",
            body:
              info.size <= 4 * 1024 * 1024
                ? await readFile(real).catch(() => null)
                : null,
            variants,
          });
        }
      };
      await walk(root, "");
      // Directory index aliases: "/" and "/sub/" serve index.html.
      for (const [key, entry] of [...entries]) {
        if (key.endsWith("/index.html")) {
          entries.set(key.slice(0, -"index.html".length), entry);
        }
      }
      return entries;
    })();
    return manifestPromise;
  };

  async function lookup(root: string, relativePath: string): Promise<LookupResult | null> {
    const joined = path.join(root, relativePath);
    let real: string;
    try {
      real = await realpath(joined);
    } catch (error) {
      if (isPermissionError(error)) throw new PermissionDenied();
      return null; // missing, not-a-directory, overlong, loop, ...
    }
    if (!isInsideDirectory(root, real)) return null;
    try {
      const info = await stat(real);
      return { realPath: real, info };
    } catch (error) {
      if (isPermissionError(error)) throw new PermissionDenied();
      return null;
    }
  }

  async function serveFile(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    found: LookupResult,
    statusOverride: number | null,
    entry: ManifestEntry | null = null,
  ): Promise<void> {
    let handle: FileHandle | null = null;
    try {
      const info = found.info;
      if (!info.isFile()) {
        sendJson(req, res, 404, { detail: "Not Found" });
        return;
      }
      const size = entry?.size ?? info.size;
      const etag = entry?.etag ?? etagFor(size, info.mtimeMs);
      const lastModified = entry?.lastModified ?? info.mtime.toUTCString();
      const contentType =
        entry?.contentType ??
        MIME_TYPES[path.extname(found.realPath).toLowerCase()] ??
        "application/octet-stream";

      // Precompressed variant: only for plain 200 GET/HEAD with no
      // Range header (ranges are identity-only). Variant ETags are
      // distinct, so conditionals never cross representations.
      const available = entry
        ? (Object.keys(entry.variants) as ContentEncoding[])
        : [];
      const encoding =
        statusOverride === null && req.headers.range === undefined
          ? chooseEncoding(req.headers["accept-encoding"], available)
          : null;
      const variantBody = encoding ? entry!.variants[encoding]! : null;
      const effectiveEtag = encoding
        ? `${etag.slice(0, -1)}-${encoding}"`
        : etag;
      const existingVary = res.getHeader("Vary");
      const varyHeaders: Record<string, string> =
        available.length > 0
          ? {
              Vary: existingVary
                ? `${existingVary}, Accept-Encoding`
                : "Accept-Encoding",
            }
          : {};

      // The 404.html fallback is a plain FileResponse(status_code=404):
      // no conditional handling and ranges are ignored.
      if (
        statusOverride === null &&
        isNotModified(req.headers, effectiveEtag, info.mtimeMs)
      ) {
        res.writeHead(304, {
          ETag: effectiveEtag,
          ...varyHeaders,
          ...(encoding ? { "Content-Encoding": encoding } : {}),
        });
        res.end();
        return;
      }

      let ranges: ByteRange[] | null = null;
      if (statusOverride === null && req.headers.range !== undefined) {
        const ifRange = req.headers["if-range"];
        const useRange =
          ifRange === undefined || ifRange === etag || ifRange === lastModified;
        if (useRange) {
          const parsed = parseRangeHeader(req.headers.range, size);
          if (parsed.kind === "malformed") {
            sendPlain(req, res, 400, parsed.message);
            return;
          }
          if (parsed.kind === "unsatisfiable") {
            res.writeHead(416, {
              "Content-Type": "text/plain; charset=utf-8",
              "Content-Length": "0",
              "Content-Range": `bytes */${size}`,
            });
            res.end();
            return;
          }
          if (parsed.kind === "ranges") ranges = parsed.ranges;
        }
      }

      const baseHeaders: Record<string, string> = {
        "Accept-Ranges": "bytes",
        "Last-Modified": lastModified,
        ETag: effectiveEtag,
        ...varyHeaders,
      };

      if (ranges !== null && ranges.length > 1) {
        const boundary = randomBytes(13).toString("hex");
        res.writeHead(206, {
          ...baseHeaders,
          "Content-Type": `multipart/byteranges; boundary=${boundary}`,
          "Content-Length": String(
            multipartContentLength(ranges, boundary, contentType, size),
          ),
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        if (entry?.body && entry.size === size) {
          const parts: Buffer[] = [];
          for (const range of ranges) {
            parts.push(
              Buffer.from(multipartPartHeader(range, boundary, contentType, size)),
              entry.body.subarray(range.start, range.endExclusive),
              Buffer.from("\r\n"),
            );
          }
          parts.push(Buffer.from(`--${boundary}--`));
          res.end(Buffer.concat(parts));
          return;
        }
        handle = await open(found.realPath, "r").catch((error: unknown) => {
          if (isPermissionError(error)) throw new PermissionDenied();
          throw error;
        });
        for (const range of ranges) {
          await writeChunk(res, multipartPartHeader(range, boundary, contentType, size));
          await streamSlice(handle, range, res);
          await writeChunk(res, "\r\n");
          if (res.destroyed) return;
        }
        res.end(`--${boundary}--`);
        return;
      }

      const single = ranges?.[0] ?? null;
      const statusCode = statusOverride ?? (single ? 206 : 200);
      const slice: ByteRange = single ?? { start: 0, endExclusive: size };
      const headers: Record<string, string> = {
        ...baseHeaders,
        "Content-Type": contentType,
        "Content-Length": String(
          variantBody ? variantBody.length : slice.endExclusive - slice.start,
        ),
        ...(encoding ? { "Content-Encoding": encoding } : {}),
      };
      if (single) {
        headers["Content-Range"] =
          `bytes ${single.start}-${single.endExclusive - 1}/${size}`;
      }
      const cacheControl = cacheControlFor(pathname, statusCode);
      if (cacheControl) headers["Cache-Control"] = cacheControl;
      if (req.method === "HEAD" || slice.endExclusive <= slice.start) {
        res.writeHead(statusCode, headers);
        res.end();
        return;
      }
      if (variantBody) {
        res.writeHead(statusCode, headers);
        res.end(variantBody);
        return;
      }
      // Buffered single write for the asset sizes this app ships
      // (JS/CSS/poster/MP4 all < 1 MB): manifest/cache body, one
      // res.end(payload), no chunk loop or stream machinery in
      // the tail. Larger files still stream.
      if (slice.endExclusive - slice.start <= 4 * 1024 * 1024) {
        let body: Buffer;
        const cached = contentCache.get(found.realPath);
        if (entry?.body && entry.size === size) {
          body = entry.body;
        } else if (
          cached &&
          cached.size === size &&
          cached.mtimeMs === info.mtimeMs
        ) {
          body = cached.body;
        } else {
          try {
            body = await readFile(found.realPath);
          } catch (error) {
            if (isPermissionError(error)) throw new PermissionDenied();
            sendJson(req, res, 404, { detail: "Not Found" });
            return;
          }
          if (body.length === size) {
            if (contentCache.size >= 64) contentCache.clear();
            contentCache.set(found.realPath, {
              size,
              mtimeMs: info.mtimeMs,
              body,
            });
          }
        }
        res.writeHead(statusCode, headers);
        res.end(body.subarray(slice.start, slice.endExclusive));
        return;
      }
      res.writeHead(statusCode, headers);
      await streamFileSlice(found.realPath, slice, res);
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  return async (req, res, pathname, search = "") => {
    const root = await rootReal();
    if (root === null) {
      sendJson(req, res, 404, { detail: "Not Found" });
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(req, res, 405, { detail: "Method Not Allowed" }, {
        Allow: "GET, HEAD",
      });
      return;
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendJson(req, res, 404, { detail: "Not Found" });
      return;
    }
    if (decoded.includes("\0")) {
      sendJson(req, res, 404, { detail: "Not Found" });
      return;
    }
    const relative = decoded.replace(/^\/+/, "");

    try {
      // Manifest fast path. Hashed assets: no fs ops at all.
      // Non-hashed: one stat validates size+mtime; mismatch (or a
      // vanished file) falls through to the full lookup below.
      const entry = (await manifest(root)).get(decoded);
      if (entry) {
        const hashed = decoded.startsWith("/assets/");
        let valid = hashed;
        let info: Stats | null = null;
        if (!hashed) {
          try {
            info = await stat(entry.realPath);
            valid =
              info.isFile() &&
              info.size === entry.size &&
              info.mtimeMs === entry.mtimeMs;
          } catch (error) {
            if (isPermissionError(error)) throw new PermissionDenied();
            valid = false;
          }
        }
        if (valid) {
          await serveFile(
            req,
            res,
            pathname,
            {
              realPath: entry.realPath,
              info: info ?? ({ isFile: () => true, size: entry.size, mtimeMs: entry.mtimeMs, mtime: new Date(entry.mtimeMs) } as Stats),
            },
            null,
            entry,
          );
          return;
        }
      }
      const found = await lookup(root, relative);
      if (found?.info.isFile()) {
        await serveFile(req, res, pathname, found, null);
        return;
      }
      if (found?.info.isDirectory()) {
        const index = await lookup(root, path.join(relative, "index.html"));
        if (index?.info.isFile()) {
          if (!pathname.endsWith("/")) {
            const host = req.headers.host ?? "127.0.0.1";
            res.writeHead(307, {
              Location: `http://${host}${pathname}/${search}`,
              "Content-Length": "0",
            });
            res.end();
            return;
          }
          await serveFile(req, res, pathname, index, null);
          return;
        }
      }
      const fallback = await lookup(root, "404.html");
      if (fallback?.info.isFile()) {
        await serveFile(req, res, pathname, fallback, 404);
        return;
      }
      sendJson(req, res, 404, { detail: "Not Found" });
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof PermissionDenied) {
        sendJson(req, res, 401, { detail: "Unauthorized" });
        return;
      }
      sendJson(req, res, 404, { detail: "Not Found" });
    }
  };
}

export async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  distDir: string | null,
  search = "",
): Promise<void> {
  await createStaticHandler(distDir)(req, res, pathname, search);
}
