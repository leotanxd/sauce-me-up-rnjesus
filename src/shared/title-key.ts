/** Normalized title/group dedupe keys (feed quality).
 *
 * Near-duplicates are different IDs of the same work (re-uploads,
 * other scanlators, decensored/colorized versions). Their titles
 * share a core and differ in bracketed metadata:
 *   "[Group (Artist)] Title (Parody) [English] [Scanlator]"
 * vs "[OtherGroup] Title [English]".
 *
 * coreKey  — work identity: bracket/parody metadata stripped,
 *            chapter/volume/part markers KEPT (distinct chapters
 *            are distinct cards), explicit version noise stripped.
 * groupKey — leading-bracket group/artist (or a caller hint such
 *            as hanime brand), a soft signal only.
 * dedupeKey — the hard-dedupe key: coreKey alone when the core is
 *            long enough to be identifying (>= 12 chars or >= 3
 *            words); short generic cores ("Summer", "First Love")
 *            dedupe only when groupKey also matches; otherwise
 *            null (dedupe by ID only — never collapse untitled or
 *            generic titles into one).
 */

export interface TitleKeys {
  coreKey: string | null;
  groupKey: string | null;
  dedupeKey: string | null;
}

/** Version-noise tokens: merging these variants is the point of
 * dedupe. Keep this list short — every word is a false-merge risk. */
const VERSION_NOISE = new Set([
  "complete",
  "decensored",
  "colorized",
  "colourised",
  "colorised",
  "colourized",
  "uncensored",
  "reprint",
  "fixed",
]);

/** Chapter-ish markers normalized to one spelling so "Chapter 2"
 * and "Ch. 2" of the same work merge, while ch 2 vs ch 3 do not. */
const MARKER_ALIASES: Record<string, string> = {
  chapter: "ch",
  chapters: "ch",
  volume: "vol",
  volumes: "vol",
  episode: "ep",
  episodes: "ep",
};

function stripDiacritics(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "");
}

/** Lowercase, diacritic-free, punctuation collapsed to spaces. */
export function normalizeTitleText(value: string): string {
  return stripDiacritics(value.normalize("NFKC"))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function normalizeCore(value: string): string {
  const tokens = normalizeTitleText(value)
    .split(" ")
    .filter((token) => token.length > 0)
    .filter((token) => !VERSION_NOISE.has(token))
    // Revision suffixes: v2, ver2, version2 (but not a bare "v").
    .filter((token) => !/^(?:v|ver|version)\d+$/.test(token))
    .map((token) => MARKER_ALIASES[token] ?? token);
  return tokens.join(" ");
}

/** A bracket/paren group carrying a chapter marker or a bare
 * number is identity, not metadata — keep it in the core. */
function carriesChapterMarker(content: string): boolean {
  const normalized = normalizeTitleText(content);
  return (
    /^\d+$/.test(normalized) ||
    /(?:^|\s)(?:ch|chapter|vol|volume|part|ep|episode)\s*\d/.test(normalized)
  );
}

export function titleKeys(
  title: string | null | undefined,
  groupHint?: string | null,
): TitleKeys {
  const hintKey =
    groupHint && normalizeTitleText(groupHint)
      ? normalizeTitleText(groupHint)
      : null;
  if (!title || !title.trim()) {
    return { coreKey: null, groupKey: hintKey, dedupeKey: null };
  }
  let rest = stripDiacritics(title.normalize("NFKC")).trim();

  // Leading bracket groups: [Group (Artist)] [Scanlator] Title...
  // The first one is the group/artist signal.
  let groupKey: string | null = null;
  for (;;) {
    const match = /^\[([^\]]*)\]\s*/.exec(rest);
    if (!match) break;
    if (groupKey === null) {
      const normalized = normalizeTitleText(match[1]);
      if (normalized) groupKey = normalized;
    }
    rest = rest.slice(match[0].length);
  }
  if (groupKey === null) groupKey = hintKey;

  // Trailing bracket/paren groups: Title (Parody) [English] [v2]
  // — metadata, except chapter markers which stay in the core.
  const keptSuffixes: string[] = [];
  for (;;) {
    const match = /\s*(?:\[([^\]]*)\]|\(([^)]*)\))\s*$/.exec(rest);
    if (!match) break;
    const content = match[1] ?? match[2] ?? "";
    // Never strip the whole title away.
    if (rest.slice(0, match.index).trim().length === 0) break;
    if (carriesChapterMarker(content)) {
      keptSuffixes.unshift(content);
    }
    rest = rest.slice(0, match.index).trimEnd();
  }

  const core = normalizeCore([rest, ...keptSuffixes].join(" "));
  if (!core) return { coreKey: null, groupKey, dedupeKey: null };

  const words = core.split(" ").length;
  const identifying = core.length >= 12 || words >= 3;
  const dedupeKey = identifying
    ? core
    : groupKey
      ? `${core}|${groupKey}`
      : null;
  return { coreKey: core, groupKey, dedupeKey };
}

/** Hard-dedupe key for a title (null = dedupe by ID only). */
export function dedupeKeyForTitle(
  title: string | null | undefined,
  groupHint?: string | null,
): string | null {
  return titleKeys(title, groupHint).dedupeKey;
}
