import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  GalleryDetail,
  gallerySummaryFromSearchItem,
} from "../../src/server/upstream/models.js";

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(`tests/fixtures/${name}`, "utf8"));
}

describe("upstream models", () => {
  it("summary from search fixture", () => {
    const search = fixture("search_page.json") as { result: unknown[] };
    const summaries = search.result.map(gallerySummaryFromSearchItem);
    expect(summaries.map((s) => s?.id)).toEqual([101, 102, 103]);
    expect(summaries[0]?.thumbnailPath).toBeTruthy();
  });

  it("summary null title degrades to none", () => {
    const summary = gallerySummaryFromSearchItem({
      id: 5,
      english_title: null,
      thumbnail: "g/5/thumb.jpg",
    });
    expect(summary?.englishTitle).toBeNull();
    const search = fixture("search_page.json") as { result: unknown[] };
    expect(gallerySummaryFromSearchItem(search.result[2])?.englishTitle).toBeNull();
  });

  it("summary malformed items are dropped", () => {
    for (const raw of [null, 42, "x", [], {}, { id: "banana" }, { id: null }]) {
      expect(gallerySummaryFromSearchItem(raw)).toBeNull();
    }
    expect(gallerySummaryFromSearchItem({ id: "123" })?.id).toBe(123);
  });

  it("detail from fixture", () => {
    const parsed = GalleryDetail.fromDetail(fixture("gallery_detail.json"), 101);
    expect(parsed.id).toBe(101);
    expect(parsed.isEnglish).toBe(true);
    expect(parsed.pageCount).toBe(parsed.pagePaths.length);
    expect(parsed.pagePaths[0]).toContain("/1");
  });

  it("detail result wrapper is unwrapped", () => {
    const inner = fixture("gallery_detail.json");
    const parsed = GalleryDetail.fromDetail({ result: inner }, 101);
    expect(parsed.isEnglish).toBe(true);
    expect(parsed.pageCount).toBeGreaterThan(0);
  });

  it("detail strip gallery pages pass through verbatim and sorted", () => {
    const parsed = GalleryDetail.fromDetail(
      fixture("gallery_detail_strips.json"),
      491558,
    );
    expect(parsed.pagePaths).toEqual([
      "galleries/2798745/1.jpg",
      "galleries/2798745/2.jpg",
      "galleries/2798745/3.jpg",
      "galleries/2798745/4.jpg",
      "galleries/2798745/5.jpg",
      "galleries/2798745/6.jpg",
    ]);
  });

  it("is-english verdicts: english, other language, no language tags", () => {
    const make = (tags: unknown) =>
      GalleryDetail.fromDetail({ title: {}, pages: [], tags }, 1);
    expect(make([{ type: "language", name: "english" }]).isEnglish).toBe(true);
    expect(make([{ type: "language", name: "japanese" }]).isEnglish).toBe(false);
    expect(
      make([
        { type: "language", name: "japanese" },
        { type: "language", name: "english" },
      ]).isEnglish,
    ).toBe(true);
    expect(make([{ type: "tag", name: "english" }]).isEnglish).toBeNull();
    expect(make([]).isEnglish).toBeNull();
    expect(make(undefined).isEnglish).toBeNull();
  });

  it("display title priority: summary, english, pretty, untitled", () => {
    const detail = GalleryDetail.fromDetail(
      { title: { english: "English", pretty: "Pretty" }, pages: [] },
      1,
    );
    expect(
      detail.displayTitle({
        id: 1,
        englishTitle: "Summary",
        thumbnailPath: null,
        coverPath: null,
      }),
    ).toBe("Summary");
    expect(detail.displayTitle()).toBe("English");
    expect(
      GalleryDetail.fromDetail({ title: { pretty: "Pretty" }, pages: [] }, 1)
        .displayTitle(),
    ).toBe("Pretty");
    expect(GalleryDetail.empty(1).displayTitle()).toBe("Untitled");
  });

  it("first media path priority: page, cover, thumbnail, summary thumb/cover", () => {
    const summary = {
      id: 1,
      englishTitle: null,
      thumbnailPath: "sum/thumb.jpg",
      coverPath: "sum/cover.jpg",
    };
    const withPages = GalleryDetail.fromDetail(
      {
        title: {},
        pages: [{ number: 1, path: "g/1.jpg" }],
        cover: { path: "g/cover.jpg" },
        thumbnail: { path: "g/thumb.jpg" },
      },
      1,
    );
    expect(withPages.firstMediaPath(summary)).toBe("g/1.jpg");
    const noPages = GalleryDetail.fromDetail(
      {
        title: {},
        pages: [],
        cover: { path: "g/cover.jpg" },
        thumbnail: { path: "g/thumb.jpg" },
      },
      1,
    );
    expect(noPages.firstMediaPath(summary)).toBe("g/cover.jpg");
    const thumbOnly = GalleryDetail.fromDetail(
      { title: {}, pages: [], thumbnail: "g/thumb.jpg" },
      1,
    );
    expect(thumbOnly.firstMediaPath(summary)).toBe("g/thumb.jpg");
    expect(GalleryDetail.empty(1).firstMediaPath(summary)).toBe("sum/thumb.jpg");
    expect(
      GalleryDetail.empty(1).firstMediaPath({ ...summary, thumbnailPath: null }),
    ).toBe("sum/cover.jpg");
    expect(GalleryDetail.empty(1).firstMediaPath()).toBeNull();
  });

  it("detail malformed inputs degrade instead of raising", () => {
    for (const raw of [null, 42, "x", [], {}, { result: null }, { title: "x", pages: "y", tags: "z" }]) {
      const parsed = GalleryDetail.fromDetail(raw, 9);
      expect(parsed.id).toBe(9);
      expect(parsed.pagePaths).toEqual([]);
      expect(parsed.isEnglish).toBeNull();
    }
    const weirdPages = GalleryDetail.fromDetail(
      {
        title: { english: 42, pretty: null },
        pages: [null, { number: "1", path: "g/a.jpg" }, { number: 1 }, { url: "g/b.jpg" }],
        tags: [null, { type: "language" }, { type: "language", name: 3 }],
      },
      9,
    );
    expect(weirdPages.pagePaths).toEqual(["g/a.jpg", "g/b.jpg"]);
    expect(weirdPages.englishTitle).toBeNull();
    expect(weirdPages.pageCount).toBe(4);
  });

  it("detail empty factory", () => {
    const empty = GalleryDetail.empty(77);
    expect(empty.id).toBe(77);
    expect(empty.pageCount).toBeNull();
    expect(empty.pagePaths).toEqual([]);
    expect(empty.isEnglish).toBeNull();
    expect(empty.displayTitle()).toBe("Untitled");
  });

  it("fixtures load", () => {
    for (const name of [
      "search_page.json",
      "gallery_detail.json",
      "gallery_detail_strips.json",
    ]) {
      expect(fixture(name)).toBeTypeOf("object");
    }
  });
});
