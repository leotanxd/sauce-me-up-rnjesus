/**
 * Privacy-respecting unique-visitor counting.
 *
 * A visitor is identified only by an HMAC-SHA256 hash of
 * (client IP + user-agent) keyed with a secret that rotates daily
 * (secret + UTC date), so hashes cannot be linked across days and
 * raw IPs / user-agents are never stored or logged. Only hashes
 * live in memory (capped); counts reset when the process restarts
 * (Render free tier sleeps/restarts), which `bootAt` exposes so a
 * poller can tell a reset from a real drop.
 *
 * Client IP choice (documented): Render terminates TLS at its
 * proxy, so the socket address is Render's, not the visitor's —
 * using it would collapse everyone into one "visitor". We take
 * the first X-Forwarded-For entry when present, else the socket
 * address. Forwarded headers are spoofable, but this value is
 * used ONLY for counting (never auth, never rate limiting — the
 * standing ruling against trusting them there is untouched);
 * worst case a spoofed header inflates the count by one hash.
 */

import { createHmac } from "node:crypto";
import type { IncomingMessage } from "node:http";

export interface VisitorSnapshot {
  enabled: boolean;
  /** Unique visitors (hashes) seen this UTC day. */
  totalUniqueToday: number;
  /** Sum of daily uniques since process boot (a returning visitor
   * on a later day counts again — hashes rotate daily by design). */
  totalUniqueSinceBoot: number;
  /** New uniques first seen in the trailing hour. */
  newLastHour: number;
  /** ISO timestamp of process boot; changes on every restart. */
  bootAt: string;
}

const BOT_UA =
  /bot|crawl|spider|slurp|headless|lighthouse|pingdom|uptimerobot|statuscake|health|monitor|curl|wget|python-requests|go-http-client|facebookexternalhit|twitterbot|slackbot|discordbot|telegram|whatsapp|preview|prerender|scrapy|httpclient|okhttp|axios|node-fetch/i;

export function isBotUserAgent(ua: string | undefined): boolean {
  if (!ua || ua.trim().length < 8) return true;
  return BOT_UA.test(ua);
}

/** First X-Forwarded-For entry, else socket address. Counting only. */
export function clientIpForCounting(req: IncomingMessage): string {
  const xff = req.headers["x-forwarded-for"];
  const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
  if (first && first.length <= 64 && /^[0-9a-fA-F.:]+$/.test(first)) {
    return first;
  }
  return req.socket?.remoteAddress ?? "unknown";
}

export interface VisitorCounterOptions {
  enabled?: boolean;
  secret?: string;
  maxHashes?: number;
  now?: () => number;
}

export class VisitorCounter {
  private readonly enabled: boolean;
  private readonly secret: string;
  private readonly maxHashes: number;
  private readonly now: () => number;
  private readonly bootAtMs: number;
  private dayKey: string;
  private hashesToday = new Set<string>();
  private totalSinceBoot = 0;
  private newEventsMs: number[] = [];

  constructor(options: VisitorCounterOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.secret =
      options.secret ??
      process.env.VISITOR_HASH_SECRET ??
      process.env.IMG_PROXY_SECRET ??
      "sauce-visitor-dev-secret";
    this.maxHashes = options.maxHashes ?? 50_000;
    this.now = options.now ?? Date.now;
    this.bootAtMs = this.now();
    this.dayKey = this.todayKey(this.bootAtMs);
  }

  private todayKey(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
  }

  private rollDay(ms: number): void {
    const key = this.todayKey(ms);
    if (key !== this.dayKey) {
      this.dayKey = key;
      this.hashesToday = new Set();
    }
  }

  /** Record a page load. Returns true if this is a new unique today. */
  record(ip: string, userAgent: string | undefined): boolean {
    if (!this.enabled || isBotUserAgent(userAgent)) return false;
    const ms = this.now();
    this.rollDay(ms);
    const hash = createHmac("sha256", `${this.secret}:${this.dayKey}`)
      .update(`${ip}\0${(userAgent ?? "").slice(0, 256)}`)
      .digest("hex");
    if (this.hashesToday.has(hash)) return false;
    if (this.hashesToday.size >= this.maxHashes) return false;
    this.hashesToday.add(hash);
    this.totalSinceBoot += 1;
    this.newEventsMs.push(ms);
    return true;
  }

  snapshot(): VisitorSnapshot {
    const ms = this.now();
    this.rollDay(ms);
    const cutoff = ms - 3_600_000;
    this.newEventsMs = this.newEventsMs.filter((t) => t > cutoff);
    return {
      enabled: this.enabled,
      totalUniqueToday: this.enabled ? this.hashesToday.size : 0,
      totalUniqueSinceBoot: this.enabled ? this.totalSinceBoot : 0,
      newLastHour: this.enabled ? this.newEventsMs.length : 0,
      bootAt: new Date(this.bootAtMs).toISOString(),
    };
  }
}
