/** Generative fake upstream + image/control server for local/E2E runs. */

import { deflateSync } from "node:zlib";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createApp } from "../src/server/app.js";
import { silentLogger } from "../src/server/http/request-context.js";
import { MediaUrlBuilder } from "../src/server/upstream/cdn.js";
import { NhentaiClient } from "../src/server/upstream/client.js";
import {
  JsonHttpClient,
  type TransportResponse,
  type UpstreamTransport,
} from "../src/server/upstream/http-client.js";
import { SearchPool } from "../src/server/upstream/pools.js";
import { HanimePicker } from "../src/server/upstream/hanime.js";
import { HentaiHavenPicker } from "../src/server/upstream/hentaihaven.js";
import { CatalogueIndex } from "../src/server/upstream/catalogue-index.js";

const APP_PORT = Number(process.env.E2E_APP_PORT ?? "8901");
const IMG_PORT = Number(process.env.E2E_IMG_PORT ?? "8902");
const PAGE_SIZE = 25;
const NUM_PAGES = 400; // 10k stub galleries: feed sessions prefill 12/channel
const FIRST_ID = 101;
let failSearch = process.env.E2E_FAIL_SEARCH === "1";
let failHanime = process.env.E2E_FAIL_HANIME === "1";
let hanimePickerRef: HanimePicker | null = null;

function galleryIdForIndex(index: number): number {
  return FIRST_ID + index;
}

function mediaDir(galleryId: number): number {
  return 9000 + galleryId;
}

// Deterministic feed-quality metadata (tags/pages/language) so
// e2e can prove filtering, popular windows and more-like-this.
// Detail page count stays 6 (existing e2e asserts "Page N of 6");
// `pages` here is search metadata the pages: filter honours.
const TAG_POOL = [
  "full color",
  "sole female",
  "schoolgirl uniform",
  "glasses",
  "maid",
  "sister",
  "teacher",
  "office lady",
];

interface StubMeta {
  language: string;
  pages: number;
  tags: string[];
  artist: string;
  group: string;
  parody: string;
  character: string;
  category: string;
}

function stubMeta(galleryId: number): StubMeta {
  const tags = [
    TAG_POOL[galleryId % TAG_POOL.length],
    TAG_POOL[(galleryId * 3 + 1) % TAG_POOL.length],
    TAG_POOL[(galleryId * 7 + 2) % TAG_POOL.length],
  ];
  return {
    language: galleryId % 10 === 0 ? "japanese" : "english",
    pages: 6 + ((galleryId * 7) % 35),
    tags: [...new Set(tags)],
    artist: `artist ${galleryId % 20}`,
    group: `group ${galleryId % 10}`,
    parody: `parody ${galleryId % 15}`,
    character: `character ${galleryId % 25}`,
    category: "doujinshi",
  };
}

function searchItem(galleryId: number): Record<string, unknown> {
  const meta = stubMeta(galleryId);
  return {
    id: galleryId,
    media_id: String(mediaDir(galleryId)),
    english_title: `Stub Gallery ${galleryId}`,
    thumbnail: `galleries/${mediaDir(galleryId)}/thumb.jpg`,
    // Cover in the search payload: the catalogue index serves
    // revealed cards from it before lazy detail loads.
    cover: `galleries/${mediaDir(galleryId)}/cover.jpg`,
    // Feed-quality catalogue metadata (stub-only extras; the real
    // search payload is thin, the server must not rely on these).
    tags: meta.tags,
    pages: meta.pages,
    language: meta.language,
  };
}

/** Parse an upstream search query into matchable terms:
 * namespace:"quoted value", namespace:value, -namespace:"x",
 * pages:>=N / pages:<=N / pages:>N / pages:<N / pages:N. */
function matchesQuery(galleryId: number, query: string): boolean {
  const meta = stubMeta(galleryId);
  const termPattern = /(-)?(\w+):(?:"([^"]*)"|(\S+))/g;
  let match: RegExpExecArray | null;
  while ((match = termPattern.exec(query)) !== null) {
    const negated = match[1] === "-";
    const namespace = match[2].toLowerCase();
    const value = (match[3] ?? match[4] ?? "").toLowerCase();
    let hit: boolean;
    switch (namespace) {
      case "language":
        hit = meta.language === value;
        break;
      case "tag":
        hit = meta.tags.includes(value);
        break;
      case "artist":
        hit = meta.artist === value;
        break;
      case "group":
        hit = meta.group === value;
        break;
      case "parody":
        hit = meta.parody === value;
        break;
      case "character":
        hit = meta.character === value;
        break;
      case "category":
        hit = meta.category === value;
        break;
      case "pages": {
        const pagesMatch = /^(>=|<=|>|<)?(\d+)$/.exec(value);
        if (!pagesMatch) return false;
        const bound = Number(pagesMatch[2]);
        hit =
          pagesMatch[1] === ">="
            ? meta.pages >= bound
            : pagesMatch[1] === "<="
              ? meta.pages <= bound
              : pagesMatch[1] === ">"
                ? meta.pages > bound
                : pagesMatch[1] === "<"
                  ? meta.pages < bound
                  : meta.pages === bound;
        break;
      }
      default:
        return false;
    }
    if (negated ? hit : !hit) return false;
  }
  return true;
}

/** Deterministic per-window popularity ordering: each sort gets a
 * different pseudo-score so window charts visibly differ. */
function sortScore(galleryId: number, sort: string): number {
  const prime =
    sort === "popular-today"
      ? 2654435761
      : sort === "popular-month"
        ? 2246822519
        : sort === "popular"
          ? 3266489917
          : 668265263; // popular-week
  return (galleryId * prime) % 4294967296;
}

function detail(galleryId: number): Record<string, unknown> {
  const pages = Array.from({ length: 6 }, (_unused, index) => {
    const page = index + 1;
    const filename = page === 3 ? "strip-3.jpg" : `${page}.jpg`;
    return {
      number: page,
      path: `galleries/${mediaDir(galleryId)}/${filename}`,
    };
  });
  return {
    id: galleryId,
    title: {
      english: `Stub Gallery ${galleryId}`,
      japanese: `Stub Gallery ${galleryId}`,
      pretty: `Stub Gallery ${galleryId}`,
    },
    pages,
    cover: { path: `galleries/${mediaDir(galleryId)}/cover.jpg` },
    thumbnail: { path: `galleries/${mediaDir(galleryId)}/thumb.jpg` },
    tags: [
      { type: "language", name: stubMeta(galleryId).language },
      ...(stubMeta(galleryId).language === "english"
        ? [{ type: "language", name: "translated" }]
        : []),
      ...stubMeta(galleryId).tags.map((name) => ({ type: "tag", name })),
      { type: "artist", name: stubMeta(galleryId).artist },
      { type: "group", name: stubMeta(galleryId).group },
      { type: "parody", name: stubMeta(galleryId).parody },
      { type: "character", name: stubMeta(galleryId).character },
      { type: "category", name: stubMeta(galleryId).category },
    ],
  };
}

function jsonResponse(payload: unknown): TransportResponse {
  return {
    statusCode: 200,
    headers: { "content-type": "application/json" },
    content: new TextEncoder().encode(JSON.stringify(payload)),
  };
}

class StubTransport implements UpstreamTransport {
  async get(url: string): Promise<TransportResponse> {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/v2/cdn") {
      return jsonResponse({
        image_servers: [`http://127.0.0.1:${IMG_PORT}`],
        thumb_servers: [`http://127.0.0.1:${IMG_PORT}`],
      });
    }
    if (parsed.pathname === "/api/v2/search") {
      if (failSearch) throw new Error("stub: search endpoint down");
      const query = parsed.searchParams.get("query") ?? "language:english";
      const sort = parsed.searchParams.get("sort");
      const total = NUM_PAGES * PAGE_SIZE;
      const matching: number[] = [];
      for (let index = 0; index < total; index += 1) {
        const id = galleryIdForIndex(index);
        if (matchesQuery(id, query)) matching.push(id);
      }
      if (sort) {
        matching.sort((a, b) => sortScore(b, sort) - sortScore(a, sort));
      }
      const numPages = Math.ceil(matching.length / PAGE_SIZE);
      const page = Math.max(
        1,
        Number(parsed.searchParams.get("page") ?? "1") || 1,
      );
      const start = (page - 1) * PAGE_SIZE;
      const result = matching
        .slice(start, start + PAGE_SIZE)
        .map((id) => searchItem(id));
      return jsonResponse({ result, num_pages: numPages });
    }
    const match = /^\/api\/v2\/galleries\/(\d+)$/.exec(parsed.pathname);
    if (match) {
      const id = Number(match[1]);
      if (id < FIRST_ID || id >= FIRST_ID + NUM_PAGES * PAGE_SIZE) {
        return {
          statusCode: 404,
          headers: {},
          content: new TextEncoder().encode("not found"),
        };
      }
      return jsonResponse(detail(id));
    }
    return {
      statusCode: 404,
      headers: {},
      content: new TextEncoder().encode("not found"),
    };
  }
}

const CRC_TABLE = Array.from({ length: 256 }, (_unused, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function makePng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 3] = rgb[0];
    row[2 + x * 3] = rgb[1];
    row[3 + x * 3] = rgb[2];
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const pngCache = new Map<string, Buffer>();
function imageFor(pathname: string): Buffer {
  let key: string;
  let png: Buffer;
  if (pathname.includes("strip-3")) {
    key = "strip";
    png = pngCache.get(key) ?? makePng(120, 3600, [80, 40, 120]);
  } else if (pathname.endsWith("/thumb.jpg") || pathname.endsWith("/cover.jpg")) {
    key = "thumb";
    png = pngCache.get(key) ?? makePng(300, 420, [40, 90, 140]);
  } else {
    key = "page";
    png = pngCache.get(key) ?? makePng(800, 1100, [50, 70, 110]);
  }
  pngCache.set(key, png);
  return png;
}

function send(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  content: Buffer,
  contentType: string,
): void {
  res.writeHead(statusCode, {
    "Content-Type": contentType,
    "Content-Length": String(content.length),
    "Access-Control-Allow-Origin": "*",
  });
  res.end(req.method === "HEAD" ? undefined : content);
}

const imageServer = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/__control/fail-search/on") {
    failSearch = true;
    send(req, res, 200, Buffer.from(JSON.stringify({ fail_search: failSearch })), "application/json");
    return;
  }
  if (url.pathname === "/__control/fail-search/off") {
    failSearch = false;
    send(req, res, 200, Buffer.from(JSON.stringify({ fail_search: failSearch })), "application/json");
    return;
  }
  if (url.pathname === "/__control/fail-hanime/on") {
    failHanime = true;
    hanimePickerRef?.clearCache();
    send(req, res, 200, Buffer.from(JSON.stringify({ fail_hanime: failHanime })), "application/json");
    return;
  }
  if (url.pathname === "/__control/fail-hanime/off") {
    failHanime = false;
    send(req, res, 200, Buffer.from(JSON.stringify({ fail_hanime: failHanime })), "application/json");
    return;
  }
  if (
    url.pathname === "/__control/state" ||
    url.pathname === "/__control/fail-search/state"
  ) {
    send(req, res, 200, Buffer.from(JSON.stringify({ fail_search: failSearch, fail_hanime: failHanime })), "application/json");
    return;
  }
  if (url.pathname.startsWith("/hentaihaven/")) {
    send(req, res, 200, imageFor("/thumb.jpg"), "image/png");
    return;
  }
  if (url.pathname.startsWith("/hanime/")) {
    send(req, res, 200, imageFor("/thumb.jpg"), "image/png");
    return;
  }
  if (url.pathname.startsWith("/galleries/")) {
    send(req, res, 200, imageFor(url.pathname), "image/png");
    return;
  }
  send(req, res, 404, Buffer.from("not found"), "text/plain; charset=utf-8");
});

const http = new JsonHttpClient({
  transport: new StubTransport(),
  budgetRatePerMinute: 100_000,
  budgetBurst: 10_000,
  logger: silentLogger,
});
const catalogue = new CatalogueIndex(http, { logger: silentLogger });
const client = new NhentaiClient({
  http,
  media: new MediaUrlBuilder(http),
  pool: new SearchPool(http, { logger: silentLogger }),
  catalogue,
});
class HanimeStubTransport implements UpstreamTransport {
  async get(url: string): Promise<TransportResponse> {
    if (url.includes("search_hvs")) {
      if (failHanime)
        return {
          statusCode: 404,
          headers: {},
          content: new TextEncoder().encode("stub: hanime index down"),
        };
      const data = Array.from({ length: 60 }, (_unused, index) => {
        const id = 5001 + index;
        return {
          id,
          name: `Stub Video ${id} Extra Words Here`,
          slug: `stub-video-${id}`,
          views: 1_000_000 - index * 1000,
          likes: 500 - index,
          poster_url: `http://127.0.0.1:${IMG_PORT}/hanime/${id}-poster.jpg`,
          cover_url: `http://127.0.0.1:${IMG_PORT}/hanime/${id}-cover.jpg`,
          brand: ["Stub Studio", "Other Studio", "Third Studio"][index % 3],
          tags: [
            "stub",
            ["test", "maid", "glasses", "sister"][index % 4],
            ["full color", "schoolgirl uniform", "teacher"][index % 3],
          ],
        };
      });
      return jsonResponse({ data });
    }
    return {
      statusCode: 404,
      headers: {},
      content: new TextEncoder().encode("not found"),
    };
  }
}

const hanimePicker = new HanimePicker({
  http: new JsonHttpClient({
    transport: new HanimeStubTransport(),
    budgetRatePerMinute: 100_000,
    budgetBurst: 10_000,
    logger: silentLogger,
  }),
  indexUrl: "https://guest.freeanimehentai.net/api/v11/search_hvs",
  logger: silentLogger,
});

hanimePickerRef = hanimePicker;

class HentaiHavenStubTransport implements UpstreamTransport {
  async get(url: string): Promise<TransportResponse> {
    const page = Number(/\/page\/(\d+)\//.exec(url)?.[1] ?? "1");
    const cards = Array.from({ length: 25 }, (_unused, index) => {
      const n = (page - 1) * 25 + index + 1;
      return `<div class="page-item-detail video"><div class="item-thumb"><a href="https://hentaihaven.xxx/watch/stub-haven-${n}/" title="Stub Haven ${n} Extra Words Here"><img src="http://127.0.0.1:${IMG_PORT}/hentaihaven/${n}.jpg" alt="Stub Haven ${n}"></a></div><div class="post-title"><h3><a href="https://hentaihaven.xxx/watch/stub-haven-${n}/">Stub Haven ${n} Extra Words Here</a></h3></div><span>${(100000 - n * 100).toLocaleString()} views</span><a href="https://hentaihaven.xxx/series/stub/">stub</a><a href="https://hentaihaven.xxx/studio/stub-studio/">Stub Studio</a></div>`;
    }).join("");
    return {
      statusCode: 200,
      headers: {},
      content: new TextEncoder().encode(`<html><body>${cards}</body></html>`),
    };
  }
}

const hentaihavenPicker = new HentaiHavenPicker({
  http: new JsonHttpClient({
    transport: new HentaiHavenStubTransport(),
    budgetRatePerMinute: 100_000,
    budgetBurst: 10_000,
    logger: silentLogger,
  }),
  baseUrl: "https://hentaihaven.xxx",
  listingPages: 2,
  pageDelayMs: 0,
  logger: silentLogger,
});
const app = createApp({
  hanimePicker,
  hentaihavenPicker,
  client,
  catalogue,
  settings: {
    // Test-only: the dev-frontend smoke runs Vite on an alternate
    // loopback port, whose origin must be CORS-allowed explicitly.
    corsOrigins: [
      "http://localhost:5173",
      "http://127.0.0.1:5173",
      ...(process.env.E2E_CORS_ORIGINS?.split(",").filter(Boolean) ?? []),
    ],
    pickBudgetSeconds: 5,
    batchBudgetSeconds: 8,
    warmUpDeadlineSeconds: 3,
    globalBudgetRatePerMinute: 100_000,
    globalBudgetBurst: 10_000,
  },
  logger: silentLogger,
});

await new Promise<void>((resolve) => imageServer.listen(IMG_PORT, "127.0.0.1", resolve));
await new Promise<void>((resolve) => app.server.listen(APP_PORT, "127.0.0.1", resolve));
console.log(`stub app http://127.0.0.1:${APP_PORT} images http://127.0.0.1:${IMG_PORT}`);

let shuttingDown = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    imageServer.close();
    void app.close().finally(() => process.exit(0));
  });
}
