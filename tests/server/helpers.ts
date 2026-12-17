import { createSettings, type Settings } from "../../src/server/config.js";
import { silentLogger } from "../../src/server/http/request-context.js";
import { Metrics } from "../../src/server/metrics.js";
import { SaucePicker } from "../../src/server/picker.js";
import { DetailCache, RecentServedStore } from "../../src/server/stores.js";
import type { UpstreamClient } from "../../src/server/upstream/client.js";
import { GalleryDetail, type GallerySummary } from "../../src/server/upstream/models.js";

export class FakeClock {
  now = 1000;
  readonly clock = () => this.now;
  advance(seconds: number): void {
    this.now += seconds;
  }
}

export function summary(id: number): GallerySummary {
  return {
    id,
    englishTitle: `Gallery ${id}`,
    thumbnailPath: `galleries/${9000 + id}/thumb.jpg`,
    coverPath: `galleries/${9000 + id}/cover.jpg`,
  };
}

export function detail(
  id: number,
  languages: string[] = ["english"],
  pages = 2,
  typedTags: Array<{ type: string; name: string }> = [],
  title?: string,
): GalleryDetail {
  return GalleryDetail.fromDetail(
    {
      title: {
        english: title ?? `Detail ${id}`,
        pretty: title ?? `Pretty ${id}`,
      },
      pages: Array.from({ length: pages }, (_unused, index) => ({
        number: index + 1,
        path: `galleries/${9000 + id}/${index + 1}.jpg`,
      })),
      cover: { path: `galleries/${9000 + id}/cover.jpg` },
      thumbnail: { path: `galleries/${9000 + id}/thumb.jpg` },
      tags: [
        ...languages.map((name) => ({ type: "language", name })),
        ...typedTags,
      ],
    },
    id,
  );
}

export class FakeClient implements UpstreamClient {
  queue: Array<GallerySummary | Error> = [];
  /** Per-query candidate queues for filtered/similarity draws. */
  queryQueues = new Map<string, Array<GallerySummary | Error>>();
  queryCalls: string[] = [];
  windows: Array<string | undefined> = [];
  details = new Map<number, GalleryDetail | Error>();
  modes: string[] = [];
  lastSuccess: number | null = null;
  cooldown: number | null = null;
  mediaError: Error | null = null;

  async getRandomEnglishGallery(
    _deadline?: number | null,
    mode: "random" | "popular" = "random",
    window?: "today" | "week" | "month" | "all",
  ): Promise<GallerySummary> {
    this.modes.push(mode);
    this.windows.push(window);
    const next = this.queue.shift();
    if (!next) throw new Error("empty fake queue");
    if (next instanceof Error) throw next;
    return next;
  }

  async getGalleryForQuery(
    query: string,
    _deadline?: number | null,
    mode: "random" | "popular" = "random",
    window?: "today" | "week" | "month" | "all",
  ): Promise<GallerySummary> {
    this.modes.push(mode);
    this.windows.push(window);
    this.queryCalls.push(query);
    const queue = this.queryQueues.get(query) ?? this.queue;
    const next = queue.shift();
    if (!next) throw new Error("empty fake queue");
    if (next instanceof Error) throw next;
    return next;
  }

  async getGalleryDetails(galleryId: number): Promise<GalleryDetail> {
    const found = this.details.get(galleryId);
    if (found instanceof Error) throw found;
    return found ?? detail(galleryId);
  }

  async buildMediaUrl(path: string): Promise<string> {
    if (this.mediaError) throw this.mediaError;
    return `https://cdn.example/${path}`;
  }

  buildGalleryUrl(gallery: GallerySummary | number): string {
    const id = typeof gallery === "number" ? gallery : gallery.id;
    return `https://nhentai.net/g/${id}/`;
  }

  upstreamLastSuccessAt(): number | null {
    return this.lastSuccess;
  }

  upstreamCooldownUntil(): number | null {
    return this.cooldown;
  }

  async warmUp(): Promise<void> {}
}

export function makePicker(
  client: FakeClient,
  settings: Partial<Settings> = {},
  clock = new FakeClock(),
) {
  const metrics = new Metrics(clock.clock);
  const recent = new RecentServedStore(1000);
  const picker = new SaucePicker({
    client,
    recent,
    details: new DetailCache(300, 128, clock.clock),
    settings: createSettings(settings),
    metrics,
    clock: clock.clock,
    logger: silentLogger,
  });
  return { picker, metrics, recent, clock };
}

/** Deterministic deferred promise for concurrency tests. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let queued microtasks/timers settle without a real sleep. */
export async function flush(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
