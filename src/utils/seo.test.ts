import assert from "node:assert/strict";
import test from "node:test";
import { MODE_SEO_MAP, modeFromPathname, pathnameForMode } from "./seo.ts";

test("all indexable SEO titles and descriptions meet Google length guidelines", () => {
  for (const [mode, meta] of Object.entries(MODE_SEO_MAP)) {
    assert.ok(
      meta.title.length >= 30 && meta.title.length <= 60,
      `${mode} title length ${meta.title.length} outside 30-60`
    );
    assert.ok(
      meta.description.length >= 120 && meta.description.length <= 160,
      `${mode} description length ${meta.description.length} outside 120-160`
    );
  }
});

test("modeFromPathname and pathnameForMode map cleanly", () => {
  assert.equal(modeFromPathname("/"), "text");
  assert.equal(modeFromPathname("/temps-reel"), "live");
  assert.equal(modeFromPathname("/fichier-audio/"), "audio");
  assert.equal(modeFromPathname("/youtube-video"), "youtube");
  assert.equal(modeFromPathname("/cloner-voix"), "voice-clone");
  assert.equal(modeFromPathname("/historique"), "history");
  assert.equal(pathnameForMode("youtube"), "/youtube-video");
  assert.equal(pathnameForMode("voice-clone"), "/cloner-voix");
  assert.equal(pathnameForMode("text"), "/");
});
