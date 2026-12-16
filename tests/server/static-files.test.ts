import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, type SauceApp } from "../../src/server/app.js";
import { silentLogger } from "../../src/server/http/request-context.js";
import {
  chooseEncoding,
  parseRangeHeader,
} from "../../src/server/http/static-files.js";
import { FakeClient } from "./helpers.js";

const DATA = Buffer.from(Array.from({ length: 1024 }, (_unused, i) => i % 256));

let app: SauceApp | null = null;
let base = "";
let port = 0;

function makeDist(options: { notFoundPage?: boolean } = {}): string {
  const dist = mkdtempSync(path.join(tmpdir(), "sauce-static-"));
  const outside = mkdtempSync(path.join(tmpdir(), "sauce-outside-"));
  mkdirSync(path.join(dist, "assets"));
  mkdirSync(path.join(dist, "sub"));
  mkdirSync(path.join(dist, "sub2"));
  writeFileSync(path.join(dist, "index.html"), "<h1>root</h1>");
  writeFileSync(path.join(dist, "assets", "app.js"), DATA);
  writeFileSync(path.join(dist, "empty.txt"), "");
  writeFileSync(path.join(dist, "sub", "index.html"), "subindex");
  writeFileSync(path.join(outside, "secret.txt"), "SECRET");
  writeFileSync(path.join(outside, "index.html"), "OUTINDEX");
  symlinkSync(path.join(outside, "secret.txt"), path.join(dist, "linked.txt"));
  symlinkSync(outside, path.join(dist, "linkeddir"));
  symlinkSync(
    path.join(outside, "index.html"),
    path.join(dist, "sub2", "index.html"),
  );
  symlinkSync(path.join(dist, "assets", "app.js"), path.join(dist, "inner.js"));
  if (options.notFoundPage) {
    writeFileSync(path.join(dist, "404.html"), "custom404");
  }
  return dist;
}

async function start(dist: string) {
  app = createApp({
    client: new FakeClient(),
    frontendDist: dist,
    warmUp: false,
    logger: silentLogger,
  });
  await new Promise<void>((resolve) => app!.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  port = address.port;
  base = `http://127.0.0.1:${port}`;
}

/** Raw request: fetch/URL would normalize encoded traversal away. */
function raw(
  rawPath: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: rawPath,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: Object.fromEntries(
              Object.entries(res.headers).map(([key, value]) => [
                key,
                Array.isArray(value) ? value.join(",") : (value ?? ""),
              ]),
            ),
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

afterEach(async () => {
  await app?.close();
  app = null;
});

describe("static realpath containment", () => {
  it("serves index, nested index, assets; redirects directory without slash", async () => {
    await start(makeDist());
    expect((await raw("/")).body.toString()).toBe("<h1>root</h1>");
    expect((await raw("/sub/")).body.toString()).toBe("subindex");
    const redirect = await raw("/sub?x=1");
    expect(redirect.status).toBe(307);
    expect(redirect.headers.location).toBe(`${base}/sub/?x=1`);
    expect(redirect.body.length).toBe(0);
    const asset = await raw("/assets/app.js");
    expect(asset.status).toBe(200);
    expect(asset.body.equals(DATA)).toBe(true);
    expect(asset.headers["cache-control"]).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  it("symlink file/dir/index escaping dist 404s without outside bytes", async () => {
    await start(makeDist());
    for (const target of [
      "/linked.txt",
      "/linkeddir/",
      "/linkeddir/index.html",
      "/linkeddir/secret.txt",
      "/sub2/",
      "/sub2/index.html",
    ]) {
      const res = await raw(target);
      expect(res.status, target).toBe(404);
      expect(res.body.toString()).toBe('{"detail":"Not Found"}');
      expect(res.body.toString()).not.toContain("SECRET");
      expect(res.body.toString()).not.toContain("OUTINDEX");
    }
  });

  it("symlink staying inside dist is served; dist root via symlink works", async () => {
    const dist = makeDist();
    await start(dist);
    const inner = await raw("/inner.js");
    expect(inner.status).toBe(200);
    expect(inner.body.equals(DATA)).toBe(true);
    await app?.close();
    app = null;

    const linkParent = mkdtempSync(path.join(tmpdir(), "sauce-rootlink-"));
    const rootLink = path.join(linkParent, "dist-link");
    symlinkSync(dist, rootLink);
    await start(rootLink);
    expect((await raw("/assets/app.js")).status).toBe(200);
    expect((await raw("/linked.txt")).status).toBe(404);
  });

  it("traversal, malformed encoding, NUL, overlong, unknown all 404 JSON", async () => {
    await start(makeDist());
    for (const target of [
      "/../package.json",
      "/%2e%2e/package.json",
      "/assets/../../package.json",
      "/%252e%252e/package.json",
      "/%zz",
      "/%00.txt",
      `/${"a".repeat(300)}.txt`,
      "/nope",
      "/assets",
      "/assets/",
    ]) {
      const res = await raw(target);
      expect(res.status, target).toBe(404);
      expect(res.body.toString(), target).toBe('{"detail":"Not Found"}');
    }
  });

  it("non-regular file (FIFO) 404s without hanging", async () => {
    const dist = makeDist();
    execFileSync("mkfifo", [path.join(dist, "fifo")]);
    await start(dist);
    const res = await raw("/fifo");
    expect(res.status).toBe(404);
  });

  it("dist 404.html is served with 404 status, ranges ignored", async () => {
    await start(makeDist({ notFoundPage: true }));
    const res = await raw("/nope", { headers: { Range: "bytes=0-2" } });
    expect(res.status).toBe(404);
    expect(res.body.toString()).toBe("custom404");
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.headers["cache-control"]).toBeUndefined();
  });

  it("non-GET/HEAD static requests are 405 with Allow", async () => {
    await start(makeDist());
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await raw("/", { method });
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe("GET, HEAD");
      expect(res.body.toString()).toBe('{"detail":"Method Not Allowed"}');
    }
  });
});

describe("static conditional requests", () => {
  it("exact/weak/list/star If-None-Match and IMS precedence", async () => {
    await start(makeDist());
    const first = await raw("/assets/app.js");
    const etag = first.headers.etag;
    const lastModified = first.headers["last-modified"];
    expect(etag).toBeTruthy();

    for (const value of [etag, `W/${etag}`, `"other", ${etag}`, `"other", W/${etag}`, "*"]) {
      const res = await raw("/assets/app.js", {
        headers: { "If-None-Match": value },
      });
      expect(res.status, value).toBe(304);
      expect(res.body.length).toBe(0);
      expect(res.headers.etag).toBe(etag);
      expect(res.headers["cache-control"]).toBeUndefined();
      expect(res.headers["last-modified"]).toBeUndefined();
    }

    // Non-matching If-None-Match must not fall back to a fresh IMS.
    const nonMatch = await raw("/assets/app.js", {
      headers: {
        "If-None-Match": '"nope"',
        "If-Modified-Since": lastModified,
      },
    });
    expect(nonMatch.status).toBe(200);
    // A star inside a list is not a star validator (oracle parity).
    expect(
      (await raw("/assets/app.js", { headers: { "If-None-Match": '"x", *' } }))
        .status,
    ).toBe(200);

    expect(
      (await raw("/assets/app.js", { headers: { "If-Modified-Since": lastModified } }))
        .status,
    ).toBe(304);
    expect(
      (
        await raw("/assets/app.js", {
          headers: { "If-Modified-Since": "Wed, 01 Jan 2020 00:00:00 GMT" },
        })
      ).status,
    ).toBe(200);
    expect(
      (await raw("/assets/app.js", { headers: { "If-Modified-Since": "garbage" } }))
        .status,
    ).toBe(200);

    // Conditional wins over Range; HEAD conditional is bodyless 304.
    const condRange = await raw("/assets/app.js", {
      headers: { "If-None-Match": "*", Range: "bytes=0-9" },
    });
    expect(condRange.status).toBe(304);
    const head = await raw("/assets/app.js", {
      method: "HEAD",
      headers: { "If-None-Match": `W/${etag}` },
    });
    expect(head.status).toBe(304);
    expect(head.body.length).toBe(0);
  });
});

describe("static range requests", () => {
  it("single closed/open/suffix/clamped ranges return exact slices", async () => {
    await start(makeDist());
    const cases: Array<[string, number, number]> = [
      ["bytes=0-9", 0, 10],
      ["bytes=10-", 10, 1024],
      ["bytes=-10", 1014, 1024],
      ["bytes=-99999", 0, 1024],
      ["bytes=1000-9999", 1000, 1024],
      ["BYTES=0-9", 0, 10],
      ["bytes = 0 - 9", 0, 10],
      ["bytes=abc,0-9,-,x-y", 0, 10],
    ];
    for (const [range, start, endExclusive] of cases) {
      const res = await raw("/assets/app.js", { headers: { Range: range } });
      expect(res.status, range).toBe(206);
      expect(res.headers["content-range"], range).toBe(
        `bytes ${start}-${endExclusive - 1}/1024`,
      );
      expect(res.body.equals(DATA.subarray(start, endExclusive)), range).toBe(true);
      expect(res.headers["cache-control"]).toBeUndefined();
      expect(res.headers["accept-ranges"]).toBe("bytes");
    }
  });

  it("overlapping and adjacent ranges merge to a single 206", async () => {
    await start(makeDist());
    for (const [range, cr] of [
      ["bytes=0-99,50-149", "bytes 0-149/1024"],
      ["bytes=0-99,100-199", "bytes 0-199/1024"],
      ["bytes=100-199,0-99", "bytes 0-199/1024"],
    ] as const) {
      const res = await raw("/assets/app.js", { headers: { Range: range } });
      expect(res.status, range).toBe(206);
      expect(res.headers["content-range"]).toBe(cr);
      expect(res.headers["content-type"]).toContain("text/javascript");
    }
  });

  it("disjoint ranges return exact multipart/byteranges", async () => {
    await start(makeDist());
    const res = await raw("/assets/app.js", {
      headers: { Range: "bytes=0-9,20-29,100-100" },
    });
    expect(res.status).toBe(206);
    const match = /^multipart\/byteranges; boundary=([0-9a-f]{26})$/.exec(
      res.headers["content-type"],
    );
    expect(match).toBeTruthy();
    const boundary = match![1];
    expect(Number(res.headers["content-length"])).toBe(res.body.length);
    expect(res.headers["content-range"]).toBeUndefined();
    expect(res.headers["cache-control"]).toBeUndefined();

    const text = res.body.toString("latin1");
    expect(text.endsWith(`--${boundary}--`)).toBe(true);
    const parts = text.split(`--${boundary}`).slice(1, -1);
    expect(parts).toHaveLength(3);
    const expected: Array<[number, number]> = [
      [0, 10],
      [20, 30],
      [100, 101],
    ];
    parts.forEach((part, index) => {
      const [start, endExclusive] = expected[index];
      const headerEnd = part.indexOf("\r\n\r\n");
      const header = part.slice(0, headerEnd);
      expect(header).toContain("Content-Type: text/javascript; charset=utf-8");
      expect(header).toContain(
        `Content-Range: bytes ${start}-${endExclusive - 1}/1024`,
      );
      const payload = Buffer.from(
        part.slice(headerEnd + 4, -2),
        "latin1",
      );
      expect(payload.equals(DATA.subarray(start, endExclusive))).toBe(true);
    });

    const head = await raw("/assets/app.js", {
      method: "HEAD",
      headers: { Range: "bytes=0-9,20-29,100-100" },
    });
    expect(head.status).toBe(206);
    expect(head.body.length).toBe(0);
    expect(Number(head.headers["content-length"])).toBe(res.body.length);
  });

  it("malformed ranges are 400 with oracle messages; unsatisfiable 416 empty", async () => {
    await start(makeDist());
    const malformed: Array<[string, string]> = [
      ["items=0-9", "Only support bytes range"],
      ["bytes0-9", "Malformed range header."],
      ["bytes=", "Range header: range must be requested"],
      ["bytes=-", "Range header: range must be requested"],
      ["bytes=abc", "Range header: range must be requested"],
      ["bytes=abc,def", "Range header: range must be requested"],
      ["bytes=50-40", "Range header: start must be less than end"],
      ["bytes=50-49", "Range header: start must be less than end"],
    ];
    for (const [range, message] of malformed) {
      const res = await raw("/assets/app.js", { headers: { Range: range } });
      expect(res.status, range).toBe(400);
      expect(res.body.toString()).toBe(message);
      expect(res.headers["content-type"]).toBe("text/plain; charset=utf-8");
      expect(Number(res.headers["content-length"])).toBe(message.length);
    }
    for (const range of ["bytes=1024-", "bytes=999999-", "bytes=0-9,99999-", "bytes=-0"]) {
      const res = await raw("/assets/app.js", { headers: { Range: range } });
      expect(res.status, range).toBe(416);
      expect(res.headers["content-range"]).toBe("bytes */1024");
      expect(res.body.length).toBe(0);
      expect(res.headers["content-length"]).toBe("0");
    }
    const headBad = await raw("/assets/app.js", {
      method: "HEAD",
      headers: { Range: "items=0-9" },
    });
    expect(headBad.status).toBe(400);
    expect(headBad.body.length).toBe(0);
    expect(headBad.headers["content-length"]).toBe("24");
  });

  it("If-Range exact etag/last-modified honours, weak/stale ignores", async () => {
    await start(makeDist());
    const first = await raw("/assets/app.js");
    const etag = first.headers.etag;
    const lastModified = first.headers["last-modified"];
    for (const [value, status] of [
      [etag, 206],
      [lastModified, 206],
      [`W/${etag}`, 200],
      ['"stale"', 200],
      ["Wed, 01 Jan 2020 00:00:00 GMT", 200],
    ] as const) {
      const res = await raw("/assets/app.js", {
        headers: { Range: "bytes=0-9", "If-Range": value },
      });
      expect(res.status, value).toBe(status);
      if (status === 200) {
        expect(res.body.equals(DATA)).toBe(true);
        expect(res.headers["cache-control"]).toBe(
          "public, max-age=31536000, immutable",
        );
      }
    }
    // Stale If-Range ignores even a malformed Range.
    const ignored = await raw("/assets/app.js", {
      headers: { Range: "items=0-9", "If-Range": '"stale"' },
    });
    expect(ignored.status).toBe(200);
  });

  it("more than 100 range specs are ignored; huge numbers classify safely", async () => {
    await start(makeDist());
    const many = `bytes=${Array.from({ length: 101 }, (_u, i) => `${i * 10}-${i * 10 + 1}`).join(",")}`;
    const res = await raw("/assets/app.js", { headers: { Range: many } });
    expect(res.status).toBe(200);
    expect(res.body.equals(DATA)).toBe(true);

    const hugeStart = await raw("/assets/app.js", {
      headers: { Range: "bytes=99999999999999999999999-" },
    });
    expect(hugeStart.status).toBe(416);
    const hugeEnd = await raw("/assets/app.js", {
      headers: { Range: "bytes=0-99999999999999999999999" },
    });
    expect(hugeEnd.status).toBe(206);
    expect(hugeEnd.headers["content-range"]).toBe("bytes 0-1023/1024");
    const hugeSuffix = await raw("/assets/app.js", {
      headers: { Range: "bytes=-99999999999999999999999" },
    });
    expect(hugeSuffix.status).toBe(206);
    expect(hugeSuffix.body.equals(DATA)).toBe(true);
  });

  it("empty file: plain 200 length 0, any range 416", async () => {
    await start(makeDist());
    const plain = await raw("/empty.txt");
    expect(plain.status).toBe(200);
    expect(plain.body.length).toBe(0);
    for (const range of ["bytes=0-", "bytes=-5"]) {
      const res = await raw("/empty.txt", { headers: { Range: range } });
      expect(res.status).toBe(416);
      expect(res.headers["content-range"]).toBe("bytes */0");
    }
  });

  it("parseRangeHeader unit edges", () => {
    expect(parseRangeHeader(undefined, 10)).toEqual({ kind: "none" });
    expect(parseRangeHeader("bytes=+5-9", 1024)).toEqual({
      kind: "ranges",
      ranges: [{ start: 5, endExclusive: 10 }],
    });
    expect(parseRangeHeader("bytes=5--1", 1024)).toEqual({
      kind: "malformed",
      message: "Range header: start must be less than end",
    });
  });
});

describe("precompressed variants + manifest cache", () => {
  it("chooseEncoding honours q-values and forbids", () => {
    expect(chooseEncoding("gzip, deflate, br", ["br", "gzip"])).toBe("br");
    expect(chooseEncoding("br;q=0, gzip", ["br", "gzip"])).toBe("gzip");
    expect(chooseEncoding("identity", ["br", "gzip"])).toBeNull();
    expect(chooseEncoding("*;q=0.5", ["gzip"])).toBe("gzip");
    expect(chooseEncoding(undefined, ["br"])).toBeNull();
  });

  it("serves brotli/gzip sidecars with variant ETags; ranges stay identity", async () => {
    const dist = makeDist();
    writeFileSync(path.join(dist, "assets", "app.js.br"), "BROTLI-BYTES");
    writeFileSync(path.join(dist, "assets", "app.js.gz"), "GZIP-BYTES");
    await start(dist);

    const br = await raw("/assets/app.js", {
      headers: { "Accept-Encoding": "gzip, br" },
    });
    expect(br.status).toBe(200);
    expect(br.body.toString()).toBe("BROTLI-BYTES");
    expect(br.headers["content-encoding"]).toBe("br");
    expect(br.headers.vary).toBe("Origin, Accept-Encoding");
    expect(br.headers.etag).toContain("-br\"");
    expect(br.headers["content-length"]).toBe("12");

    const gz = await raw("/assets/app.js", {
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(gz.body.toString()).toBe("GZIP-BYTES");
    expect(gz.headers["content-encoding"]).toBe("gzip");

    const identity = await raw("/assets/app.js");
    expect(identity.body.equals(DATA)).toBe(true);
    expect(identity.headers["content-encoding"]).toBeUndefined();
    expect(identity.headers.vary).toBe("Origin, Accept-Encoding");

    // Conditional with the variant ETag 304s; identity ETag does not
    // match the brotli representation.
    const cond = await raw("/assets/app.js", {
      headers: { "Accept-Encoding": "br", "If-None-Match": br.headers.etag },
    });
    expect(cond.status).toBe(304);
    const cross = await raw("/assets/app.js", {
      headers: {
        "Accept-Encoding": "br",
        "If-None-Match": identity.headers.etag,
      },
    });
    expect(cross.status).toBe(200);

    const range = await raw("/assets/app.js", {
      headers: { "Accept-Encoding": "br", Range: "bytes=0-9" },
    });
    expect(range.status).toBe(206);
    expect(range.headers["content-encoding"]).toBeUndefined();
    expect(range.body.equals(DATA.subarray(0, 10))).toBe(true);

    const head = await raw("/assets/app.js", {
      method: "HEAD",
      headers: { "Accept-Encoding": "br" },
    });
    expect(head.status).toBe(200);
    expect(head.headers["content-length"]).toBe("12");
    expect(head.body.length).toBe(0);
  });

  it("non-hashed manifest entry reflects file changes (stat validation)", async () => {
    const dist = makeDist();
    await start(dist);
    expect((await raw("/")).body.toString()).toBe("<h1>root</h1>");
    writeFileSync(path.join(dist, "index.html"), "<h1>changed root!!</h1>");
    expect((await raw("/")).body.toString()).toBe("<h1>changed root!!</h1>");
  });
});
