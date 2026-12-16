import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface MapEntry {
  python: string;
  disposition: string;
  typescript: Array<{ file: string; test: string }>;
  notes: string;
}

const DISPOSITIONS = new Set([
  "ported",
  "consolidated",
  "intentional-equivalent",
  "not-applicable",
]);

function loadMap(): { entries: MapEntry[] } {
  return JSON.parse(readFileSync("tests/server/python-parity-map.json", "utf8"));
}

describe("python parity map", () => {
  it("covers exactly 168 unique collected Python cases", () => {
    const { entries } = loadMap();
    expect(entries).toHaveLength(168);
    const ids = entries.map((entry) => entry.python);
    expect(new Set(ids).size).toBe(168);
    const collected = JSON.parse(
      readFileSync("tests/server/python-collected-ids.json", "utf8"),
    ) as { ids: string[] };
    expect([...ids].sort()).toEqual([...collected.ids].sort());
  });

  it("every entry has a valid disposition, notes, and real TypeScript tests", () => {
    const { entries } = loadMap();
    const fileCache = new Map<string, string>();
    for (const entry of entries) {
      expect(DISPOSITIONS.has(entry.disposition), entry.python).toBe(true);
      expect(entry.notes.trim().length, entry.python).toBeGreaterThan(0);
      if (
        entry.disposition === "ported" ||
        entry.disposition === "consolidated"
      ) {
        expect(entry.typescript.length, entry.python).toBeGreaterThan(0);
      }
      for (const target of entry.typescript) {
        expect(existsSync(target.file), `${entry.python} -> ${target.file}`).toBe(
          true,
        );
        if (!fileCache.has(target.file)) {
          fileCache.set(target.file, readFileSync(target.file, "utf8"));
        }
        expect(
          fileCache.get(target.file),
          `${entry.python} -> ${target.file}: ${target.test}`,
        ).toContain(target.test);
      }
    }
  });

  it("flaky Python scheduler test maps to the deterministic TypeScript equivalent", () => {
    const { entries } = loadMap();
    const entry = entries.find((candidate) =>
      candidate.python.includes("test_failed_refill_thread_start_hands_the_mark_back"),
    );
    expect(entry?.disposition).toBe("intentional-equivalent");
    expect(entry?.typescript[0].test).toContain("injected scheduler throws");
  });
});
