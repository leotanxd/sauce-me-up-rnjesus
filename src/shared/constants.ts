/** Constants shared by client and server. */

export const FEED_MODES = ["random", "popular"] as const;
export const FEED_SOURCES = ["nhentai", "hanime", "hentaihaven"] as const;
export const DEFAULT_BATCH_SIZE = 5;
export const MIN_BATCH_SIZE = 1;
export const MAX_BATCH_SIZE = 10;
export const MAX_GALLERY_ID = 100_000_000;
export const UPSTREAM_USER_AGENT =
  "SauceMeUpRNJesus/1.0 (https://github.com/leotanxd/sauce-me-up-rnjesus)";
