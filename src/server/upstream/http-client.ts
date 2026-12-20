/** Retrying JSON-over-HTTP client for the upstream API.
 *
 * Owns transport policy: descriptive User-Agent, per-attempt timeout,
 * exponential backoff with jitter, Retry-After, hard deadlines,
 * status-to-error mapping, process-wide 403/429 cooldown, and the
 * global waiting token bucket (one token per attempt).
 */

import { Agent, fetch as undiciFetch } from "undici";
import { UPSTREAM_USER_AGENT } from "../../shared/constants.js";
import type { Metrics } from "../metrics.js";
import { monotonicSeconds, type Clock } from "../stores.js";
import { consoleLogger, type Logger } from "../http/request-context.js";
import {
  ResourceNotFoundError,
  UpstreamBlocked,
  UpstreamTransientError,
} from "./errors.js";

export const USER_AGENT = UPSTREAM_USER_AGENT;
export const REQUEST_TIMEOUT_SECONDS = 10;
export const MAX_RETRIES = 3;
export const INITIAL_RETRY_DELAY_SECONDS = 2;
export const MAX_JITTER_SECONDS = 1;
export const DEFAULT_COOLDOWN_SECONDS = 30;
export const DEFAULT_FORBIDDEN_COOLDOWN_SECONDS = 60;
export const MAX_COOLDOWN_SECONDS = 300;
export const DEFAULT_BUDGET_RATE_PER_MINUTE = 15;
export const DEFAULT_BUDGET_BURST = 5;

export interface TransportResponse {
  statusCode: number;
  headers: Headers | Record<string, string | string[] | undefined>;
  content: Uint8Array | string;
}

export interface UpstreamTransport {
  get(
    url: string,
    headers: Record<string, string>,
    timeoutSeconds: number,
  ): Promise<TransportResponse>;
  close?: () => Promise<void>;
}

export class UndiciTransport implements UpstreamTransport {
  readonly #agent: Agent;

  constructor(agent?: Agent) {
    this.#agent =
      agent ??
      new Agent({
        // Undici pools per origin. `connections` is therefore the
        // per-origin ceiling; keep-alive is on by default and the
        // timeouts below bound idle sockets. No proxy environment is
        // consulted (that requires EnvHttpProxyAgent explicitly).
        connections: 20,
        pipelining: 1,
        keepAliveTimeout: 30_000,
        keepAliveMaxTimeout: 60_000,
      });
  }

  async get(
    url: string,
    headers: Record<string, string>,
    timeoutSeconds: number,
  ): Promise<TransportResponse> {
    const response = await undiciFetch(url, {
      method: "GET",
      headers,
      redirect: "follow",
      dispatcher: this.#agent,
      signal: AbortSignal.timeout(Math.max(1, timeoutSeconds * 1000)),
    });
    return {
      statusCode: response.status,
      headers: response.headers,
      content: new Uint8Array(await response.arrayBuffer()),
    };
  }

  async close(): Promise<void> {
    await this.#agent.close();
  }
}

export function createDefaultTransport(): UpstreamTransport {
  return new UndiciTransport();
}

export interface JsonHttpClientOptions {
  cooldownDefaultSeconds?: number;
  forbiddenCooldownSeconds?: number;
  budgetRatePerMinute?: number | null;
  budgetBurst?: number;
  clock?: Clock;
  wallClock?: () => number; // epoch seconds
  sleep?: (seconds: number) => Promise<void>;
  random?: () => number;
  transport?: UpstreamTransport;
  metrics?: Metrics | null;
  logger?: Logger;
}

const defaultSleep = (seconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000));

export class JsonHttpClient {
  lastSuccessAt: number | null = null;

  readonly #metrics: Metrics | null;
  readonly #logger: Logger;
  readonly #clock: Clock;
  readonly #wallClock: () => number;
  readonly #sleep: (seconds: number) => Promise<void>;
  readonly #random: () => number;
  readonly #cooldownDefaultSeconds: number;
  readonly #forbiddenCooldownSeconds: number;
  readonly #budgetRatePerMinute: number | null;
  readonly #budgetBurst: number;

  #transport: UpstreamTransport | null;
  #defaultTransport: UpstreamTransport | null = null;
  #cooldownUntil = 0;
  #budgetTokens: number;
  #budgetUpdatedAt: number;
  /** Last time a caller had to wait for a budget token (the
   * catalogue sampler stays out of the way for 60s after). */
  #lastBudgetWaitAt = -Infinity;

  constructor(options: JsonHttpClientOptions = {}) {
    this.#metrics = options.metrics ?? null;
    this.#logger = options.logger ?? consoleLogger;
    this.#clock = options.clock ?? monotonicSeconds;
    this.#wallClock = options.wallClock ?? (() => Date.now() / 1000);
    this.#sleep = options.sleep ?? defaultSleep;
    this.#random = options.random ?? Math.random;
    this.#cooldownDefaultSeconds =
      options.cooldownDefaultSeconds ?? DEFAULT_COOLDOWN_SECONDS;
    this.#forbiddenCooldownSeconds =
      options.forbiddenCooldownSeconds ?? DEFAULT_FORBIDDEN_COOLDOWN_SECONDS;
    this.#budgetRatePerMinute =
      options.budgetRatePerMinute === undefined
        ? DEFAULT_BUDGET_RATE_PER_MINUTE
        : options.budgetRatePerMinute;
    this.#budgetBurst = options.budgetBurst ?? DEFAULT_BUDGET_BURST;
    this.#transport = options.transport ?? null;
    this.#budgetTokens = this.#budgetBurst;
    this.#budgetUpdatedAt = this.#clock();
  }

  #getTransport(): UpstreamTransport {
    if (this.#transport) return this.#transport;
    this.#defaultTransport ??= createDefaultTransport();
    return this.#defaultTransport;
  }

  async close(): Promise<void> {
    await this.#transport?.close?.();
    await this.#defaultTransport?.close?.();
  }

  #setCooldown(seconds: number): void {
    const newUntil = this.#clock() + seconds;
    const activated = newUntil > this.#cooldownUntil;
    this.#cooldownUntil = Math.max(this.#cooldownUntil, newUntil);
    if (activated) this.#metrics?.cooldownActivated();
  }

  #clearCooldown(): void {
    this.#cooldownUntil = 0;
  }

  #checkCooldown(): void {
    const remaining = this.#cooldownUntil - this.#clock();
    if (remaining > 0) throw new UpstreamBlocked(remaining);
  }

  /** Seconds of cooldown remaining (0 when none). */
  cooldownRemaining(): number {
    return Math.max(0, this.#cooldownUntil - this.#clock());
  }

  #refillBudget(): void {
    const rate = this.#budgetRatePerMinute;
    if (rate === null || rate <= 0) return;
    const now = this.#clock();
    const elapsed = now - this.#budgetUpdatedAt;
    this.#budgetUpdatedAt = now;
    this.#budgetTokens = Math.min(
      this.#budgetBurst,
      this.#budgetTokens + (elapsed * rate) / 60,
    );
  }

  /** Peek at the waiting token bucket without consuming: the
   * catalogue sampler only spends spare budget (level >= 3).
   * Infinity when the budget is disabled. */
  budgetLevel(): number {
    if (this.#budgetRatePerMinute === null || this.#budgetRatePerMinute <= 0) {
      return Infinity;
    }
    this.#refillBudget();
    return this.#budgetTokens;
  }

  /** Monotonic seconds when a caller last waited on the bucket. */
  lastBudgetWaitAt(): number {
    return this.#lastBudgetWaitAt;
  }

  cooldownUntil(): number | null {
    const remaining = this.#cooldownUntil - this.#clock();
    if (remaining <= 0) return null;
    return this.#wallClock() + remaining;
  }

  async #consumeBudgetToken(deadline: number | null): Promise<void> {
    const rate = this.#budgetRatePerMinute;
    if (rate === null || rate <= 0) return;
    for (;;) {
      this.#refillBudget();
      if (this.#budgetTokens >= 1 - 1e-9) {
        this.#budgetTokens = Math.max(0, this.#budgetTokens - 1);
        return;
      }
      this.#lastBudgetWaitAt = this.#clock();
      const wait = ((1 - this.#budgetTokens) * 60) / rate;
      if (deadline !== null && this.#clock() + wait > deadline) {
        this.#metrics?.budgetExhausted();
        throw new UpstreamBlocked(wait);
      }
      await this.#sleep(Math.min(wait, 1));
    }
  }

  #retryDelay(attempt: number): number {
    return (
      INITIAL_RETRY_DELAY_SECONDS * 2 ** (attempt - 1) +
      this.#random() * MAX_JITTER_SECONDS
    );
  }

  static retryAfterSeconds(
    headers: TransportResponse["headers"] | null | undefined,
    wallClock: () => number = () => Date.now() / 1000,
  ): number | null {
    if (!headers) return null;
    let raw: string | null | undefined;
    if (typeof Headers !== "undefined" && headers instanceof Headers) {
      raw = headers.get("Retry-After");
    } else {
      const record = headers as Record<string, string | string[] | undefined>;
      const key = Object.keys(record).find(
        (candidate) => candidate.toLowerCase() === "retry-after",
      );
      const value = key ? record[key] : undefined;
      raw = Array.isArray(value) ? value[0] : value;
    }
    if (!raw) return null;
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && raw.trim() !== "") {
      return Math.max(0, numeric);
    }
    const parsed = Date.parse(raw);
    if (Number.isNaN(parsed)) return null;
    return Math.max(0, parsed / 1000 - wallClock());
  }

  static endpointClass(url: string): string {
    if (url.includes("/api/v2/search")) return "search";
    if (url.includes("/api/v2/galleries/")) return "detail";
    if (url.includes("/api/v2/cdn")) return "cdn";
    if (url.includes("search_hvs")) return "hanime-index";
    if (url.includes("hentaihaven.")) return "hentaihaven-listing";
    return "other";
  }

  async getJson(url: string, deadline: number | null = null): Promise<unknown> {
    this.#checkCooldown();
    const endpointClass = JsonHttpClient.endpointClass(url);
    const remaining = () =>
      deadline === null ? null : deadline - this.#clock();

    const sleepBeforeRetry = async (
      attempt: number,
      headers: TransportResponse["headers"] | null,
    ): Promise<void> => {
      let delay = this.#retryDelay(attempt);
      const retryAfter = JsonHttpClient.retryAfterSeconds(headers, this.#wallClock);
      if (retryAfter !== null) delay = Math.max(delay, retryAfter);
      const left = remaining();
      if (left !== null && delay > left) {
        throw new UpstreamTransientError(
          "Upstream request deadline exceeded.",
          "deadline",
        );
      }
      await this.#sleep(delay);
    };

    let lastError: unknown = null;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
      if (attempt > 1) this.#metrics?.upstreamRetry();
      const left = remaining();
      if (left !== null && left <= 0) {
        throw new UpstreamTransientError(
          "Upstream request deadline exceeded.",
          "deadline",
        );
      }
      await this.#consumeBudgetToken(deadline);
      const timeout =
        left === null
          ? REQUEST_TIMEOUT_SECONDS
          : Math.min(REQUEST_TIMEOUT_SECONDS, left);
      const headers = {
        "User-Agent": USER_AGENT,
        Accept: "application/json",
        "Accept-Encoding": "gzip",
      };

      let response: TransportResponse;
      try {
        response = await this.#getTransport().get(url, headers, timeout);
      } catch (error) {
        this.#metrics?.upstreamCall(endpointClass, "network_error");
        lastError = error;
        if (attempt < MAX_RETRIES) {
          this.#logger.warn(`Network issue on attempt ${attempt}; retrying.`);
          await sleepBeforeRetry(attempt, null);
          continue;
        }
        throw new UpstreamTransientError(
          `Could not connect to the API: ${error instanceof Error ? error.message : String(error)}`,
          "transport",
        );
      }

      const statusCode = response.statusCode;
      this.#metrics?.upstreamCall(
        endpointClass,
        `${Math.floor(statusCode / 100)}xx`,
      );
      if (statusCode === 429) this.#metrics?.upstreamRateLimited();

      if (statusCode === 200) {
        let payload: unknown;
        try {
          const text =
            typeof response.content === "string"
              ? response.content
              : new TextDecoder("utf-8", { fatal: true }).decode(response.content);
          payload = JSON.parse(text) as unknown;
        } catch {
          throw new Error("The API returned data that could not be understood.");
        }
        this.lastSuccessAt = this.#wallClock();
        this.#clearCooldown();
        return payload;
      }
      if (statusCode === 404) {
        throw new ResourceNotFoundError(
          "The requested API resource could not be found.",
        );
      }
      if (statusCode === 401) {
        throw new Error(
          "The API rejected the request because authentication is required for this endpoint.",
        );
      }
      if (statusCode === 403) {
        this.#setCooldown(this.#forbiddenCooldownSeconds);
        this.#logger.warn(
          `Upstream returned 403; entering a ${this.#forbiddenCooldownSeconds}s cooldown during which new upstream calls fail fast.`,
        );
        throw new UpstreamBlocked(this.#forbiddenCooldownSeconds);
      }
      if (statusCode === 429) {
        const retryAfter = JsonHttpClient.retryAfterSeconds(
          response.headers,
          this.#wallClock,
        );
        const cooldown = Math.min(
          MAX_COOLDOWN_SECONDS,
          Math.max(
            retryAfter ?? 0,
            this.#retryDelay(attempt),
            this.#cooldownDefaultSeconds,
          ),
        );
        this.#setCooldown(cooldown);
        this.#logger.warn(
          `Upstream returned 429; pausing upstream calls for ${Math.trunc(cooldown)}s.`,
        );
        throw new UpstreamBlocked(cooldown);
      }
      if (statusCode >= 500 && statusCode < 600 && attempt < MAX_RETRIES) {
        this.#logger.warn(
          `Upstream HTTP ${statusCode} on attempt ${attempt}; retrying.`,
        );
        await sleepBeforeRetry(attempt, response.headers);
        continue;
      }
      if (statusCode >= 500 && statusCode < 600) {
        throw new UpstreamTransientError(
          `Could not retrieve data from the API: HTTP ${statusCode}`,
          "http_5xx",
        );
      }
      throw new Error(
        `Could not retrieve data from the API: HTTP ${statusCode}`,
      );
    }
    throw new Error(
      `Could not retrieve data after retries: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  /** GET HTML/text with the same cooldown + budget isolation as
   * getJson. One retry on 5xx/network only; 403/429 enter cooldown
   * immediately (Cloudflare challenges must never be hammered). */
  async getText(url: string): Promise<string> {
    this.#checkCooldown();
    const endpointClass = JsonHttpClient.endpointClass(url);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await this.#consumeBudgetToken(null);
      let response: TransportResponse;
      try {
        response = await this.#getTransport().get(
          url,
          {
            "User-Agent": USER_AGENT,
            Accept: "text/html,application/xhtml+xml",
            "Accept-Encoding": "gzip",
          },
          REQUEST_TIMEOUT_SECONDS,
        );
      } catch (error) {
        this.#metrics?.upstreamCall(endpointClass, "network_error");
        if (attempt < 2) {
          await this.#sleep(this.#retryDelay(attempt));
          continue;
        }
        throw new UpstreamTransientError(
          `Could not connect to the site: ${error instanceof Error ? error.message : String(error)}`,
          "transport",
        );
      }
      const statusCode = response.statusCode;
      this.#metrics?.upstreamCall(
        endpointClass,
        `${Math.floor(statusCode / 100)}xx`,
      );
      const text =
        typeof response.content === "string"
          ? response.content
          : new TextDecoder("utf-8").decode(response.content);
      if (statusCode === 200) {
        this.lastSuccessAt = this.#wallClock();
        this.#clearCooldown();
        return text;
      }
      if (statusCode === 403) {
        this.#setCooldown(this.#forbiddenCooldownSeconds);
        throw new UpstreamBlocked(this.#forbiddenCooldownSeconds);
      }
      if (statusCode === 429) {
        this.#metrics?.upstreamRateLimited();
        const retryAfter = JsonHttpClient.retryAfterSeconds(
          response.headers,
          this.#wallClock,
        );
        const cooldown = Math.min(
          MAX_COOLDOWN_SECONDS,
          Math.max(retryAfter ?? 0, this.#cooldownDefaultSeconds),
        );
        this.#setCooldown(cooldown);
        throw new UpstreamBlocked(cooldown);
      }
      if (statusCode >= 500 && attempt < 2) {
        await this.#sleep(this.#retryDelay(attempt));
        continue;
      }
      if (statusCode >= 500) {
        throw new UpstreamTransientError(
          `Could not retrieve data from the site: HTTP ${statusCode}`,
          "http_5xx",
        );
      }
      throw new Error(
        `Could not retrieve data from the site: HTTP ${statusCode}`,
      );
    }
    throw new Error("Could not retrieve data from the site.");
  }
}
