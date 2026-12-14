import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFfmpegVoiceCalibrationFilter,
  clampPitchSemitones,
  clampSpeakingRate,
  ClonedVoiceProfile,
  extractClonedVoiceId,
  isClonedVoiceSelection,
  makeClonedVoiceSelection,
  normalizeBaseVoiceId,
  resolveVoiceSelection,
} from "./voiceCloning.ts";

test("cloned voice selection helpers encode and decode IDs cleanly", () => {
  const sel = makeClonedVoiceSelection("voice-abc");
  assert.equal(sel, "clone:voice-abc");
  assert.equal(isClonedVoiceSelection(sel), true);
  assert.equal(extractClonedVoiceId(sel), "voice-abc");
  assert.equal(isClonedVoiceSelection("Kore"), false);
  assert.equal(extractClonedVoiceId("Kore"), null);
});

test("clampPitchSemitones, clampSpeakingRate, and normalizeBaseVoiceId enforce safe bounds", () => {
  assert.equal(clampPitchSemitones(9), 4);
  assert.equal(clampPitchSemitones(-8), -4);
  assert.equal(clampPitchSemitones(1.25), 1.3);

  assert.equal(clampSpeakingRate(0.4), 0.85);
  assert.equal(clampSpeakingRate(2.0), 1.2);
  assert.equal(clampSpeakingRate(1.064), 1.06);

  assert.equal(normalizeBaseVoiceId("charon"), "Charon");
  assert.equal(normalizeBaseVoiceId("unknown"), "Kore");
});

test("resolveVoiceSelection maps cloned voice profile to Voice Design parameters", () => {
  const cloned: ClonedVoiceProfile = {
    id: "cv-1",
    name: "Ma voix studio",
    baseVoiceName: "Charon",
    voiceDesignPrompt: "Deep warm baritone, calm confident cadence, crisp articulation",
    pitchSemitones: -1.5,
    speakingRate: 0.96,
    timbreSummary: "Baryton chaleureux et posé",
    pitchLabel: "Grave-médium",
    cadenceLabel: "Posée",
    sampleDurationSeconds: 11,
    createdAt: "2026-12-05T12:00:00.000Z",
  };

  const resolved = resolveVoiceSelection("clone:cv-1", [cloned], "Clear studio narrator");
  assert.equal(resolved.displayName, "Ma voix studio");
  assert.equal(resolved.voiceName, "Charon");
  assert.equal(resolved.preferVoiceDesign, true);
  assert.equal(resolved.pitchSemitones, -1.5);
  assert.equal(resolved.speakingRate, 0.96);
  assert.ok(resolved.style.includes("Deep warm baritone"));
  assert.ok(resolved.style.includes("Clear studio narrator"));

  const fallback = resolveVoiceSelection("Zephyr", [cloned], "Warm tone");
  assert.equal(fallback.voiceName, "Zephyr");
  assert.equal(fallback.preferVoiceDesign, false);
  assert.equal(fallback.pitchSemitones, 0);
  assert.equal(fallback.speakingRate, 1);
});

test("buildFfmpegVoiceCalibrationFilter emits asetrate/aresample/atempo when needed and null for neutral", () => {
  assert.equal(buildFfmpegVoiceCalibrationFilter(0, 1), null);
  assert.equal(buildFfmpegVoiceCalibrationFilter(0.1, 1.01), null);

  const pitchFilter = buildFfmpegVoiceCalibrationFilter(2.0, 1.0);
  assert.ok(pitchFilter);
  assert.ok(pitchFilter.includes("asetrate="));
  assert.ok(pitchFilter.includes("aresample=24000"));
  assert.ok(pitchFilter.includes("atempo="));

  const rateOnly = buildFfmpegVoiceCalibrationFilter(0, 1.12);
  assert.equal(rateOnly, "atempo=1.12");
});
