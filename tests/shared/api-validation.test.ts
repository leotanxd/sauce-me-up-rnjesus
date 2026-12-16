import { describe, expect, it } from "vitest";
import {
  isBatchOut,
  isPagesOut,
  isSauceOut,
  parseBatchSize,
  parseFeedMode,
  parseGalleryId,
} from "../../src/shared/api-validation.js";

describe("shared API validation", () => {
  it("defaults mode and batch size", () => {
    expect(parseFeedMode(null)).toEqual({ ok: true, value: "random" });
    expect(parseBatchSize(null)).toEqual({ ok: true, value: 5 });
    expect(parseBatchSize("10")).toEqual({ ok: true, value: 10 });
  });

  it("mirrors FastAPI 422 issue shapes", () => {
    expect(parseFeedMode("nope")).toEqual({
      ok: false,
      issues: [
        {
          type: "enum",
          loc: ["query", "mode"],
          msg: "Input should be 'random' or 'popular'",
          input: "nope",
          ctx: { expected: "'random' or 'popular'" },
        },
      ],
    });
    expect(parseBatchSize("0")).toMatchObject({
      ok: false,
      issues: [{ type: "greater_than_equal", loc: ["query", "n"], input: "0", ctx: { ge: 1 } }],
    });
    expect(parseBatchSize("abc")).toMatchObject({
      ok: false,
      issues: [{ type: "int_parsing", loc: ["query", "n"] }],
    });
    expect(parseGalleryId("100000001")).toMatchObject({
      ok: false,
      issues: [{ type: "less_than_equal", loc: ["path", "gallery_id"] }],
    });
  });

  it("response guards accept only the public shapes", () => {
    const sauce = { id: 1, title: "T", url: "u", firstImageUrl: null, pageCount: null };
    expect(isSauceOut(sauce)).toBe(true);
    expect(isBatchOut({ items: [sauce], errors: 0 })).toBe(true);
    expect(isPagesOut({ id: 1, count: 1, images: ["x"] })).toBe(true);
    expect(isSauceOut({ ...sauce, pageCount: "2" })).toBe(false);
  });
});
