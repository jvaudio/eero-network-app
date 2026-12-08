import { describe, expect, it } from "vitest";

import { placeSlug } from "@shared/places";
import { ROUTES } from "~/app/routes";
import { scanPlaces } from "../../../../../scripts/places";
import { type ArticleId, articleFor, articleIdFor, articles } from "./articles";
import { initTour, parseTour, TOUR_KEY, tourSteps } from "./tourState";

describe("contextual help", () => {
  it("provides an illustrated article for every app route and access step", () => {
    for (const route of ROUTES) {
      const id = articleIdFor(route.id, {});
      expect(articleFor(id).image?.alt, route.path).toBeTruthy();
    }
    for (const id of Object.keys(articles) as ArticleId[]) {
      const article = articleFor(id);
      expect(article.image?.src, id).toBeTruthy();
      expect(article.sections.length, id).toBeGreaterThan(0);
      expect(new Set(article.sections.map(({ id }) => id)).size, id).toBe(article.sections.length);
      for (const section of article.sections) {
        for (const field of [section.shows, section.expected, section.investigate, section.use]) {
          expect(field.trim(), `${id}/${section.id}`).not.toBe("");
        }
      }
      for (const related of article.related ?? []) expect(articles[related]).toBeDefined();
    }
  });

  it("covers every section indexed from the app pages", () => {
    const articleByFile: Readonly<Record<string, ArticleId>> = {
      "ApplicationSettings.tsx": "settings",
      "KeyboardShortcuts.tsx": "settings",
      "WanDiagnostics.tsx": "wan",
    };
    const missing = scanPlaces(process.cwd()).filter((place) => {
      if (place.kind !== "section") return false;
      const id = articleByFile[place.file.split("/").at(-1) ?? ""] ?? place.route as ArticleId;
      return !articleFor(id).sections.some(({ title }) => placeSlug(title) === place.anchor);
    });
    expect(missing.map(({ route, title }) => `${route}: ${title}`)).toEqual([]);
  });

  it("chooses the article for dedicated subpages and preserves section deep links", () => {
    expect(articleIdFor("sites", { siteId: "site-example" })).toBe("site");
    expect(articleIdFor("signal", { section: "surveys" })).toBe("surveys");
    expect(articleIdFor("internet", { section: "wan" })).toBe("wan");
    expect(articleIdFor("internet", { section: "monitoring" })).toBe("monitoring");
    expect(articleIdFor("profile", { profileId: "unassigned" })).toBe("unassigned");
    for (const [article, sections] of [
      ["internet", ["history"]],
      ["settings", ["about", "startup", "shortcuts", "theme", "cli"]],
      ["account", ["profile", "networks", "email", "notifications", "sign-out"]],
    ] as const) {
      expect(articleFor(article).sections.map(({ id }) => id)).toEqual(expect.arrayContaining([...sections]));
    }
  });
});

describe("tour progress", () => {
  it("initializes only first-launch storage and preserves demo and live progress independently", () => {
    const content = new Map<string, string>();
    const storage: Pick<Storage, "getItem" | "setItem"> = {
      getItem: (key) => content.get(key) ?? null,
      setItem: (key, value) => { content.set(key, value); },
    };
    initTour(false, storage);
    expect(content.has(TOUR_KEY)).toBe(false);
    initTour(true, storage);
    expect(parseTour(storage.getItem(TOUR_KEY))).toEqual({ live: { status: "new" }, demo: { status: "new" } });
    const saved = { live: { status: "complete" }, demo: { status: "paused", step: "network" } };
    storage.setItem(TOUR_KEY, JSON.stringify(saved));
    initTour(true, storage);
    expect(parseTour(storage.getItem(TOUR_KEY))).toEqual(saved);
    expect(tourSteps.map((step) => step.id)).toEqual(["overview", "network", "internet", "signal"]);
  });

  it("drops obsolete saved anchors and detects malformed state", () => {
    expect(parseTour('{"live":{"status":"paused","step":"obsolete"}}')).toEqual({ live: { status: "skipped" } });
    expect(() => parseTour('{"demo":{"status":"paused"}}')).toThrow();
    expect(() => parseTour("{}{")).toThrow();
  });
});
