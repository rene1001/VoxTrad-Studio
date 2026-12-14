import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assembleTimedPcmTracksToWav,
  buildWordTimingsForCue,
  computeCueAndWordFromSpeechChar,
  encodeMono16Wav,
  enrichCuesWithWordTimings,
  getActiveCueAndWordAtTime,
  mergeTimedCuesIntoBlocks,
  parseWavPcm24k,
  splitBlockIntoSynchronizedCues,
} from "./videoSync";

describe("videoSync utilities", () => {
  it("distributes word timings proportionally inside [startSec, endSec]", () => {
    const words = buildWordTimingsForCue("Bonjour à tous, bienvenue!", 2.0, 5.0);
    assert.equal(words.length, 4);
    assert.equal(words[0].word, "Bonjour");
    assert.equal(words[0].startSec, 2.0);
    assert.equal(words[3].word, "bienvenue!");
    assert.equal(words[3].endSec, 5.0);
    assert.ok(words[3].endSec - words[3].startSec > words[1].endSec - words[1].startSec);
    for (let i = 1; i < words.length; i++) {
      assert.ok(words[i].startSec >= words[i - 1].endSec - 0.002);
    }
  });

  it("preserves silence gaps when merging fine cues into bounded blocks", () => {
    const fineCues = [
      { startSec: 3.0, endSec: 4.5, text: "Hello everyone" },
      { startSec: 4.6, endSec: 6.2, text: "today we start." },
      { startSec: 10.0, endSec: 12.0, text: "After the music intro" },
      { startSec: 12.2, endSec: 14.0, text: "here is step one." },
    ];
    const blocks = mergeTimedCuesIntoBlocks(fineCues, {
      maxBlocks: 6,
      minGapSec: 0.75,
    });
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].startSec, 3.0);
    assert.equal(blocks[0].endSec, 6.2);
    assert.equal(blocks[0].text, "Hello everyone today we start.");
    assert.equal(blocks[1].startSec, 10.0);
    assert.equal(blocks[1].endSec, 14.0);
  });

  it("caps block count to maxBlocks by coalescing smallest gaps first", () => {
    const cues = Array.from({ length: 10 }, (_, idx) => ({
      startSec: idx * 3,
      endSec: idx * 3 + 2,
      text: `Segment ${idx + 1}.`,
    }));
    // Introduce one clear large gap after segment 4
    for (let i = 4; i < cues.length; i++) {
      cues[i].startSec += 5;
      cues[i].endSec += 5;
    }

    const blocks = mergeTimedCuesIntoBlocks(cues, {
      maxBlocks: 3,
      minGapSec: 0.75,
    });
    assert.equal(blocks.length, 3);
    assert.equal(blocks[0].startSec, 0);
  });

  it("returns active word index during speech and -1 during silences", () => {
    const cues = enrichCuesWithWordTimings([
      { startSec: 4.0, endSec: 6.0, text: "Premier mot ici" },
      { startSec: 9.0, endSec: 11.0, text: "Deuxième phrase complète" },
    ]);

    const intro = getActiveCueAndWordAtTime(cues, 1.5);
    assert.equal(intro.isInSilence, true);
    assert.equal(intro.activeWordIndex, -1);

    const midFirstWord = getActiveCueAndWordAtTime(cues, cues[0].words[1].startSec + 0.05);
    assert.equal(midFirstWord.isInSilence, false);
    assert.equal(midFirstWord.activeCueIndex, 0);
    assert.equal(midFirstWord.activeWordIndex, 1);

    const midPause = getActiveCueAndWordAtTime(cues, 7.2);
    assert.equal(midPause.isInSilence, true);
    assert.equal(midPause.activeWordIndex, -1);

    const secondCueLast = getActiveCueAndWordAtTime(cues, cues[1].words[2].startSec + 0.05);
    assert.equal(secondCueLast.isInSilence, false);
    assert.equal(secondCueLast.activeCueIndex, 1);
    assert.equal(secondCueLast.activeWordIndex, 2);
  });

  it("maps SpeechSynthesis charIndex back to exact cue and word", () => {
    const cues = splitBlockIntoSynchronizedCues(
      "Bonjour le monde. Comment allez vous aujourd'hui?",
      0,
      6
    );
    assert.equal(cues.length, 2);

    const secondSentenceOffset = cues[0].text.length + 1;
    const hit = computeCueAndWordFromSpeechChar(cues, secondSentenceOffset + 9);
    assert.equal(hit.activeCueIndex, 1);
    assert.equal(hit.cue?.words[hit.activeWordIndex]?.word, "allez");
  });

  it("assembles timestamped PCM tracks into a valid 24kHz WAV preserving silence offsets", () => {
    const sampleRate = 24000;
    const toneA = Buffer.alloc(sampleRate * 2); // 1 second
    for (let i = 0; i < sampleRate; i++) {
      toneA.writeInt16LE(1000, i * 2);
    }
    const toneB = Buffer.alloc(sampleRate * 2); // 1 second
    for (let i = 0; i < sampleRate; i++) {
      toneB.writeInt16LE(-2000, i * 2);
    }

    const wav = assembleTimedPcmTracksToWav(
      [
        { startSec: 2.0, pcmSamples: toneA },
        { startSec: 5.0, pcmSamples: toneB },
      ],
      sampleRate
    );

    const parsed = parseWavPcm24k(wav);
    assert.equal(parsed.sampleRate, 24000);
    assert.equal(parsed.numChannels, 1);
    assert.equal(parsed.bitsPerSample, 16);
    assert.ok(Math.abs(parsed.durationSec - 6.0) < 0.01);

    // Silence at t = 0.5s
    assert.equal(parsed.pcmSamples.readInt16LE(Math.round(0.5 * sampleRate) * 2), 0);
    // Signal A at t = 2.5s
    assert.equal(parsed.pcmSamples.readInt16LE(Math.round(2.5 * sampleRate) * 2), 1000);
    // Silence between clips at t = 4.0s
    assert.equal(parsed.pcmSamples.readInt16LE(Math.round(4.0 * sampleRate) * 2), 0);
    // Signal B at t = 5.5s
    assert.equal(parsed.pcmSamples.readInt16LE(Math.round(5.5 * sampleRate) * 2), -2000);
  });

  it("safely parses WAV buffers containing extra chunks before data", () => {
    const pcm = Buffer.alloc(4800);
    pcm.writeInt16LE(1234, 0);
    const std = encodeMono16Wav(pcm, 24000);
    const extraChunk = Buffer.from("LIST\x04\x00\x00\x00INFO", "ascii");
    const injected = Buffer.concat([
      std.subarray(0, 36),
      extraChunk,
      std.subarray(36),
    ]);
    injected.writeUInt32LE(injected.length - 8, 4);

    const parsed = parseWavPcm24k(injected);
    assert.equal(parsed.sampleRate, 24000);
    assert.equal(parsed.pcmSamples.readInt16LE(0), 1234);
  });
});
