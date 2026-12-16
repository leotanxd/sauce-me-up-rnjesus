/** Cache-Control policy for the single-service deployment. */

export const ASSETS_PREFIX = "/assets/";
export const API_PREFIX = "/api/";
export const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
export const REVALIDATE_CACHE = "no-cache";

export function cacheControlFor(pathname: string, statusCode: number): string | null {
  if (statusCode !== 200 || pathname.startsWith(API_PREFIX)) return null;
  return pathname.startsWith(ASSETS_PREFIX) ? IMMUTABLE_CACHE : REVALIDATE_CACHE;
}
