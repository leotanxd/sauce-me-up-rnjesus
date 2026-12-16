/** Builds absolute image URLs from API-provided CDN configuration. */

import { createHash } from "node:crypto";
import { monotonicSeconds, type Clock } from "../stores.js";
import { UpstreamTransientError } from "./errors.js";
import type { JsonHttpClient } from "./http-client.js";

export const CDN_URL = "https://nhentai.net/api/v2/cdn";
export const DEFAULT_CDN_CONFIG_TTL_SECONDS = 3600;
export const REFRESH_BACKOFF_SECONDS = 60;

type CdnConfig = Record<string, unknown>;

function isRecord(value: unknown): value is CdnConfig {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function pickServer(servers: unknown[], relativeMediaPath: string): string {
  const digest = createHash("sha256").update(relativeMediaPath, "utf8").digest();
  const index = Number(digest.readBigUInt64BE(0) % BigInt(servers.length));
  const server = servers[index];
  if (typeof server !== "string" || !server) {
    throw new Error("The API returned an invalid CDN server.");
  }
  return server;
}

function hasUsableServers(config: CdnConfig): boolean {
  return ["image_servers", "thumb_servers"].some((key) => {
    const value = config[key];
    return Array.isArray(value) && value.length > 0;
  });
}

interface Flight {
  promise: Promise<CdnConfig>;
  resolve: (config: CdnConfig) => void;
  reject: (error: unknown) => void;
}

function createFlight(): Flight {
  let resolve!: (config: CdnConfig) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<CdnConfig>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // The owner does not await its own flight; this handler prevents an
  // unhandled rejection when there are no waiters. Waiters still see
  // the rejection through the original promise.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

export interface MediaUrlBuilderOptions {
  configTtlSeconds?: number;
  clock?: Clock;
  cdnUrl?: string;
}

export class MediaUrlBuilder {
  readonly #http: Pick<JsonHttpClient, "getJson">;
  readonly #ttl: number;
  readonly #clock: Clock;
  readonly #cdnUrl: string;
  #cdnData: CdnConfig | null = null;
  #fetchedAt = 0;
  #lastFailedAttemptAt = 0;
  #refreshFlight: Flight | null = null;

  constructor(
    http: Pick<JsonHttpClient, "getJson">,
    options: MediaUrlBuilderOptions = {},
  ) {
    this.#http = http;
    this.#ttl = options.configTtlSeconds ?? DEFAULT_CDN_CONFIG_TTL_SECONDS;
    this.#clock = options.clock ?? monotonicSeconds;
    this.#cdnUrl = options.cdnUrl ?? CDN_URL;
  }

  async #config(deadline: number | null): Promise<CdnConfig> {
    if (
      this.#cdnData !== null &&
      this.#clock() - this.#fetchedAt < this.#ttl
    ) {
      return this.#cdnData;
    }
    if (
      this.#cdnData !== null &&
      this.#lastFailedAttemptAt > 0 &&
      this.#clock() - this.#lastFailedAttemptAt < REFRESH_BACKOFF_SECONDS
    ) {
      return this.#cdnData;
    }
    if (this.#refreshFlight) {
      return this.#awaitRefresh(this.#refreshFlight, deadline);
    }
    const flight = createFlight();
    this.#refreshFlight = flight;
    return this.#refresh(flight, deadline);
  }

  async #refresh(flight: Flight, deadline: number | null): Promise<CdnConfig> {
    try {
      const raw = await this.#http.getJson(this.#cdnUrl, deadline);
      if (!isRecord(raw) || !hasUsableServers(raw)) {
        throw new Error("The API did not provide an available CDN server.");
      }
      this.#cdnData = raw;
      this.#fetchedAt = this.#clock();
      this.#lastFailedAttemptAt = 0;
      flight.resolve(raw);
      return raw;
    } catch (error) {
      flight.reject(error);
      this.#lastFailedAttemptAt = this.#clock();
      if (this.#cdnData !== null) return this.#cdnData;
      throw error;
    } finally {
      if (this.#refreshFlight === flight) this.#refreshFlight = null;
    }
  }

  async #awaitRefresh(
    flight: Flight,
    deadline: number | null,
  ): Promise<CdnConfig> {
    try {
      if (deadline === null) return await flight.promise;
      const remainingMs = Math.max(0, (deadline - this.#clock()) * 1000);
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          flight.promise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error("__cdn_wait_deadline__")),
              remainingMs,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (error) {
      if (error instanceof Error && error.message === "__cdn_wait_deadline__") {
        if (this.#cdnData !== null) return this.#cdnData;
        throw new UpstreamTransientError(
          "Timed out waiting for the in-flight CDN config fetch.",
          "deadline",
        );
      }
      if (this.#cdnData !== null) return this.#cdnData;
      throw error;
    }
  }

  async fetchConfig(deadline: number | null = null): Promise<void> {
    await this.#config(deadline);
  }

  async urlFor(
    relativeMediaPath: string,
    deadline: number | null = null,
  ): Promise<string> {
    if (!relativeMediaPath) {
      throw new Error("The API did not provide a media path.");
    }
    const cdnData = await this.#config(deadline);
    const filename = relativeMediaPath.split("/").at(-1) ?? "";
    const stem = filename.split(".")[0] ?? "";
    const isThumbnail =
      filename.includes("thumb") ||
      (stem.endsWith("t") && /^\d+$/.test(stem.slice(0, -1)));
    const candidates = isThumbnail
      ? [cdnData.thumb_servers, cdnData.image_servers]
      : [cdnData.image_servers, cdnData.thumb_servers];
    const servers = candidates.find(
      (candidate): candidate is unknown[] =>
        Array.isArray(candidate) && candidate.length > 0,
    );
    if (!servers) {
      throw new Error("The API did not provide an available CDN server.");
    }
    const server = pickServer(servers, relativeMediaPath);
    return `${server.replace(/\/+$/, "")}/${relativeMediaPath.replace(/^\/+/, "")}`;
  }
}
