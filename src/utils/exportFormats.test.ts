import test from "node:test";
import assert from "node:assert/strict";
import {
  countWords,
  formatSrtTimestamp,
  generateSrtExport,
  generateTxtExport,
  slugifyFilename,
} from "./exportFormats";

test("countWords counts whitespace-delimited words accurately", () => {
  assert.equal(countWords(""), 0);
  assert.equal(countWords("   "), 0);
  assert.equal(countWords("Bonjour tout le monde"), 4);
});

test("formatSrtTimestamp formats milliseconds to HH:MM:SS,mmm", () => {
  assert.equal(formatSrtTimestamp(0), "00:00:00,000");
  assert.equal(formatSrtTimestamp(3661542), "01:01:01,542");
});

test("generateSrtExport creates numbered SRT cues covering full text", () => {
  const srt = generateSrtExport(
    "Première phrase de narration. Deuxième phrase plus longue pour tester le découpage automatique.",
    10
  );
  assert.ok(srt.includes("1\n00:00:00,000 --> "));
  assert.ok(srt.includes("2\n"));
  assert.ok(srt.includes("Première phrase de narration."));
  assert.ok(srt.includes("Deuxième phrase plus longue"));
});

test("generateTxtExport includes metadata and both texts", () => {
  const txt = generateTxtExport({
    sourceText: "Bonjour",
    translatedText: "Hello",
    sourceLangLabel: "Français",
    targetLangLabel: "Anglais",
    voiceName: "Kore",
    createdAt: "2026-12-03T10:00:00.000Z",
  });
  assert.ok(txt.includes("Langue source : Français"));
  assert.ok(txt.includes("Langue cible : Anglais"));
  assert.ok(txt.includes("Voix off : Kore"));
  assert.ok(txt.includes("Hello"));
  assert.ok(txt.includes("Bonjour"));
});

test("slugifyFilename sanitizes accented titles", () => {
  assert.equal(slugifyFilename("Voix Off — Épisode 01!"), "voix-off-episode-01");
  assert.equal(slugifyFilename("   "), "voxtrad");
});
