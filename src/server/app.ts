/** HTTP API composition root: Node built-ins, no framework. */

import { existsSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSettings, type Settings } from "./config.js";
import { applyCorsHeaders, handleCorsPreflight } from "./http/cors.js";
import { HttpError } from "./http/errors.js";
import {
  consoleLogger,
  newRequestId,
  runWithRequestId,
  usableRequestId,
  type Logger,
} from "./http/request-context.js";
import { matchRoute } from "./http/router.js";
import { createStaticHandler } from "./http/static-files.js";
import { Metrics } from "./metrics.js";
import {
  FeedSessionExpiredError,
  FeedSessionManager,
  SaucePicker,
} from "./picker.js";
import { buildHealth } from "./routes/meta.js";
import {
  parseBatchQuery,
  parseFeedCardsRequest,
  parseFeedCreateRequest,
  parseFeedDeleteRequest,
  parseNextQuery,
  parsePagesPath,
} from "./routes/sauce.js";
import { DetailCache, monotonicSeconds, RecentServedStore, type Clock } from "./stores.js";
import { MediaUrlBuilder } from "./upstream/cdn.js";
import { NhentaiClient, type UpstreamClient } from "./upstream/client.js";
import { JsonHttpClient } from "./upstream/http-client.js";
import { SearchPool } from "./upstream/pools.js";
import { HanimePicker } from "./upstream/hanime.js";
import { HentaiHavenPicker } from "./upstream/hentaihaven.js";
import { CatalogueIndex } from "./upstream/catalogue-index.js";
import { handleImageRequest } from "./img/index.js";
import { clientIpForCounting, VisitorCounter } from "./visitors.js";

export interface CreateAppOptions {
  settings?: Partial<Settings>;
  client?: UpstreamClient;
  picker?: SaucePicker;
  hanimePicker?: HanimePicker;
  hentaihavenPicker?: HentaiHavenPicker;
  catalogue?: CatalogueIndex | null;
  feedSessions?: FeedSessionManager;
  metrics?: Metrics | null;
  visitors?: VisitorCounter;
  frontendDist?: string | null;
  warmUp?: boolean;
  logger?: Logger;
  clock?: Clock;
}

export interface SauceApp {
  server: Server;
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  settings: Settings;
  client: UpstreamClient;
  picker: SaucePicker;
  hanimePicker: HanimePicker;
  hentaihavenPicker: HentaiHavenPicker;
  catalogue: CatalogueIndex | null;
  feedSessions: FeedSessionManager;
  metrics: Metrics | null;
  visitors: VisitorCounter;
  warmUpPromise: Promise<void>;
  close: () => Promise<void>;
}

function defaultFrontendDist(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/server.mjs -> dist/client; src/server/app.ts -> dist/client.
  const candidates = [
    path.resolve(here, "client"),
    path.resolve(here, "../../dist/client"),
    path.resolve(process.cwd(), "dist/client"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": String(body.length),
    ...headers,
  });
  res.end(req.method === "HEAD" ? undefined : body);
}

export function createApp(options: CreateAppOptions = {}): SauceApp {
  const settings = createSettings(options.settings);
  const logger = options.logger ?? consoleLogger;
  const clock = options.clock ?? monotonicSeconds;
  const metrics =
    options.metrics !== undefined
      ? options.metrics
      : settings.metricsEnabled
        ? new Metrics(clock)
        : null;

  const recent = new RecentServedStore(settings.recentMax);
  let catalogue = options.catalogue ?? null;
  let client = options.client;
  if (!client) {
    const http = new JsonHttpClient({
      cooldownDefaultSeconds: settings.upstreamCooldownDefaultSeconds,
      forbiddenCooldownSeconds: settings.upstreamForbiddenCooldownSeconds,
      budgetRatePerMinute: settings.globalBudgetRatePerMinute,
      budgetBurst: settings.globalBudgetBurst,
      metrics,
      logger,
      clock,
    });
    catalogue ??= new CatalogueIndex(http, {
      enabled: settings.catalogueIndexEnabled,
      randomTarget: settings.catalogueRandomTarget,
      popularTarget: settings.cataloguePopularTarget,
      randomTtlSeconds: settings.catalogueRandomTtlSeconds,
      popularTtlSeconds: settings.cataloguePopularTtlSeconds,
      samplerMaxPerMinute: settings.catalogueSamplerMaxPerMinute,
      samplerMinBucketLevel: settings.catalogueSamplerMinBucketLevel,
      samplerColdMaxPerMinute: settings.catalogueSamplerColdMaxPerMinute,
      samplerColdTargetEntries: settings.catalogueSamplerColdTargetEntries,
      minEntries: settings.catalogueMinEntries,
      metrics,
      logger,
      clock,
      isReserved: (id) => recent.has(id),
    });
    client = new NhentaiClient({
      http,
      media: new MediaUrlBuilder(http, {
        configTtlSeconds: settings.cdnConfigTtlSeconds,
        clock,
      }),
      pool: new SearchPool(http, {
        lowWaterMark: settings.poolLowWaterMark,
        metrics,
        logger,
        clock,
      }),
      catalogue,
    });
  }

  const picker =
    options.picker ??
    new SaucePicker({
      client,
      catalogue,
      recent,
      details: new DetailCache(
        settings.detailTtlSeconds,
        settings.detailCacheMax,
        clock,
      ),
      settings,
      metrics,
      logger,
      clock,
    });

  // Hanime catalogue source: its own JsonHttpClient so cooldown and
  // budget are fully isolated from nhentai (research-hanime-backend).
  const hanimePicker =
    options.hanimePicker ??
    new HanimePicker({
      http: new JsonHttpClient({
        cooldownDefaultSeconds: settings.upstreamCooldownDefaultSeconds,
        forbiddenCooldownSeconds: settings.upstreamForbiddenCooldownSeconds,
        budgetRatePerMinute: settings.hanimeBudgetRatePerMinute,
        budgetBurst: settings.hanimeBudgetBurst,
        metrics,
        logger,
        clock,
      }),
      indexUrl: settings.hanimeIndexUrl,
      cacheTtlSeconds: settings.hanimeCacheTtlSeconds,
      recentMax: settings.recentMax,
      enabled: settings.hanimeEnabled,
      feedQualityEnabled: settings.feedQualityEnabled,
      upstream502Text: settings.upstream502Text,
      metrics,
      logger,
      clock,
    });

  // HentaiHaven catalogue source: isolated client/budget/cooldown.
  const hentaihavenPicker =
    options.hentaihavenPicker ??
    new HentaiHavenPicker({
      http: new JsonHttpClient({
        cooldownDefaultSeconds: settings.upstreamCooldownDefaultSeconds,
        forbiddenCooldownSeconds: settings.upstreamForbiddenCooldownSeconds,
        budgetRatePerMinute: settings.hentaihavenBudgetRatePerMinute,
        budgetBurst: settings.hentaihavenBudgetBurst,
        metrics,
        logger,
        clock,
      }),
      baseUrl: settings.hentaihavenBaseUrl,
      listingPages: settings.hentaihavenListingPages,
      cacheTtlSeconds: settings.hentaihavenCacheTtlSeconds,
      recentMax: settings.recentMax,
      enabled: settings.hentaihavenEnabled,
      feedQualityEnabled: settings.feedQualityEnabled,
      upstream502Text: settings.upstream502Text,
      metrics,
      logger,
      clock,
    });

  const feedSessions =
    options.feedSessions ??
    new FeedSessionManager({
      nhentai: picker,
      hanime: hanimePicker,
      hentaihaven: hentaihavenPicker,
      settings,
      metrics,
      logger,
      clock,
    });

  const visitors =
    options.visitors ??
    new VisitorCounter({ enabled: settings.visitorCountingEnabled });

  const frontendDist =
    options.frontendDist === undefined
      ? process.env.FRONTEND_DIST ?? defaultFrontendDist()
      : options.frontendDist;
  const staticDist =
    frontendDist && existsSync(frontendDist) ? frontendDist : null;
  const serveStatic = createStaticHandler(staticDist);

  // Health fast path: exact-path check before URL parsing and
  // AsyncLocalStorage; body cached as a template keyed by the
  // health fields (status flips ok->stale with time, so the key
  // includes the computed status). Headers/CORS/request-ID are
  // identical to the routed path; contract tests pin the shape.
  let healthCache: { key: string; body: Buffer } | null = null;
  const healthBody = (): Buffer => {
    const health = buildHealth(
      client.upstreamLastSuccessAt(),
      settings.healthFreshSeconds,
      Date.now() / 1000,
      client.upstreamCooldownUntil(),
    );
    const key = JSON.stringify(health);
    if (healthCache?.key !== key) {
      healthCache = { key, body: Buffer.from(key) };
    }
    return healthCache.body;
  };

  const handler = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const incomingHeader = req.headers["x-request-id"];
    const incoming = Array.isArray(incomingHeader) ? incomingHeader[0] : incomingHeader;
    const requestId = usableRequestId(incoming) ? incoming : newRequestId();
    res.setHeader("X-Request-ID", requestId);
    const rawPath = (req.url ?? "/").split("?", 1)[0];
    // GET only: HEAD /api/health is a 404 in the Python oracle.
    if (req.method === "GET" && rawPath === "/api/health") {
      applyCorsHeaders(req, res, settings.corsOrigins);
      const body = healthBody();
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(body.length),
      });
      res.end(body);
      return;
    }
    await runWithRequestId(requestId, async () => {
      try {
        if (handleCorsPreflight(req, res, settings.corsOrigins)) return;
        applyCorsHeaders(req, res, settings.corsOrigins);
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const route = matchRoute(req.method ?? "GET", url.pathname);
        switch (route.kind) {
          case "health":
            sendJson(
              req,
              res,
              200,
              buildHealth(
                client.upstreamLastSuccessAt(),
                settings.healthFreshSeconds,
                Date.now() / 1000,
                client.upstreamCooldownUntil(),
              ),
            );
            return;
          case "metrics":
            if (!metrics) {
              sendJson(req, res, 404, { detail: "Not found." });
            } else {
              sendJson(req, res, 200, metrics.snapshot());
            }
            return;
          case "visitors":
            sendJson(req, res, 200, visitors.snapshot(), {
              "Cache-Control": "no-store",
            });
            return;
          case "next": {
            const { mode, source, window } = parseNextQuery(
              url.searchParams,
              { feedQualityEnabled: settings.feedQualityEnabled },
            );
            sendJson(
              req,
              res,
              200,
              source === "hanime"
                ? await hanimePicker.nextSingle(mode, window)
                : source === "hentaihaven"
                  ? await hentaihavenPicker.nextSingle(mode, window)
                  : await picker.nextSingle(mode, window),
            );
            return;
          }
          case "batch": {
            const { n, mode, source, window } = parseBatchQuery(
              url.searchParams,
              { feedQualityEnabled: settings.feedQualityEnabled },
            );
            const batch =
              source === "hanime"
                ? await hanimePicker.batch(n, mode, { window })
                : source === "hentaihaven"
                  ? await hentaihavenPicker.batch(n, mode, { window })
                  : await picker.batch(n, mode, { window });
            // Internal exhausted flag never leaks into the legacy
            // BatchOut shape.
            sendJson(req, res, 200, {
              items: batch.items,
              errors: batch.errors,
            });
            return;
          }
          case "feed-create": {
            const request = await parseFeedCreateRequest(
              req,
              settings.feedBodyMaxBytes,
            );
            sendJson(req, res, 201, await feedSessions.create(request));
            return;
          }
          case "feed-cards": {
            const { feedId, after, n } = parseFeedCardsRequest(
              route.feedId,
              url.searchParams,
            );
            sendJson(req, res, 200, feedSessions.page(feedId, after, n));
            return;
          }
          case "feed-delete": {
            feedSessions.delete(parseFeedDeleteRequest(route.feedId));
            res.writeHead(204);
            res.end();
            return;
          }
          case "img":
            await handleImageRequest(req, res, route);
            return;
          case "pages": {
            const galleryId = parsePagesPath(route.galleryId);
            sendJson(req, res, 200, await picker.pages(galleryId));
            return;
          }
          case "api-not-found":
            sendJson(req, res, 404, { detail: "Not found." });
            return;
          case "static":
            // Count real page loads only: GET / (not assets, API,
            // health, or bots — filtered inside the counter).
            if (req.method === "GET" && url.pathname === "/") {
              visitors.record(
                clientIpForCounting(req),
                req.headers["user-agent"],
              );
            }
            await serveStatic(req, res, url.pathname, url.search);
            return;
        }
      } catch (error) {
        if (res.headersSent) {
          res.destroy(error instanceof Error ? error : undefined);
          return;
        }
        if (error instanceof FeedSessionExpiredError) {
          sendJson(req, res, 410, {
            detail: "Feed session expired.",
            code: "feed_session_expired",
          });
          return;
        }
        if (error instanceof HttpError) {
          sendJson(
            req,
            res,
            error.statusCode,
            { detail: error.detail },
            error.headers,
          );
          return;
        }
        logger.error("Unhandled request failure.", error);
        const body = Buffer.from("Internal Server Error");
        res.writeHead(500, {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Length": String(body.length),
        });
        res.end(req.method === "HEAD" ? undefined : body);
      }
    });
  };

  const server = createServer((req, res) => {
    void handler(req, res);
  });
  // Match uvicorn's TCP_NODELAY: small API responses must not wait
  // on Nagle/delayed-ACK interaction under concurrency.
  server.on("connection", (socket) => socket.setNoDelay(true));
  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 80_000;

  const warmUpPromise =
    options.warmUp === false
      ? Promise.resolve()
      : (async () => {
          try {
            await client.warmUp(clock() + settings.warmUpDeadlineSeconds);
          } catch (error) {
            logger.warn(
              `Startup warm-up failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        })();

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        server.closeAllConnections?.();
      }, 20_000);
      timer.unref();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
      server.closeIdleConnections?.();
    });
    catalogue?.close();
    await client.close?.();
    await hanimePicker.close();
    await hentaihavenPicker.close();
  };

  return {
    server,
    handler,
    settings,
    client,
    picker,
    hanimePicker,
    hentaihavenPicker,
    catalogue,
    feedSessions,
    metrics,
    visitors,
    warmUpPromise,
    close,
  };
}
