/** Request IDs via AsyncLocalStorage, echoed and prefixed to logs. */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

const storage = new AsyncLocalStorage<string>();

export function newRequestId(): string {
  // 32 lowercase hex chars, generated directly (no UUID string
  // surgery allocation on every request).
  return randomBytes(16).toString("hex");
}

export function usableRequestId(value: string | undefined): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    [...value].every((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && code < 127;
    })
  );
}

export function runWithRequestId<T>(requestId: string, fn: () => T): T {
  return storage.run(requestId, fn);
}

export function getRequestId(): string | undefined {
  return storage.getStore();
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

function prefix(message: string): string {
  const requestId = getRequestId();
  return requestId ? `[request_id=${requestId}] ${message}` : message;
}

export const consoleLogger: Logger = {
  info(message) {
    console.log(prefix(message));
  },
  warn(message) {
    console.warn(prefix(message));
  },
  error(message, error) {
    if (error === undefined) console.error(prefix(message));
    else console.error(prefix(message), error);
  },
};

export const silentLogger: Logger = {
  info() {},
  warn() {},
  error() {},
};
