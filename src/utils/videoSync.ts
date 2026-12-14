/**
 * Pure utilities for timestamped video cue grouping, word-level timing,
 * speech-boundary mapping, and 24 kHz mono PCM WAV timeline assembly.
 */

export interface WordTiming {
  word: string;
  startSec: number;
  endSec: number;
  charStart: number;
  charEnd: number;
}

export interface SynchronizedCue {
  startSec: number;
  endSec: number;
  text: string;
  words: WordTiming[];
}

export interface BasicTimedCue {
  startSec: number;
  endSec: number;
  text: string;
}

export interface ParsedWavPcm {
  sampleRate: number;
  numChannels: number;
  bitsPerSample: number;
  pcmSamples: Buffer;
  durationSec: number;
}

function roundTime(sec: number): number {
  return Math.round(Math.max(0, sec) * 1000) / 1000;
}

function computeWordAcousticWeight(word: string): number {
  const letters = word.replace(/[^\p{L}\p{N}]/gu, "");
  let weight = Math.max(1.6, letters.length);
  if (/[,;:]$/.test(word)) {
    weight += 1.4;
  } else if (/[.!?…]$/.test(word)) {
    weight += 2.6;
  }
  return weight;
}

/**
 * Distributes [startSec, endSec] across tokens in `text` proportionally
 * to letter length and punctuation pause weight.
 */
export function buildWordTimingsForCue(
  text: string,
  startSec: number,
  endSec: number
): WordTiming[] {
  const safeStart = roundTime(startSec);
  const safeEnd = roundTime(Math.max(safeStart + 0.25, endSec));
  const duration = safeEnd - safeStart;

  const tokens: Array<{ word: string; charStart: number; charEnd: number; weight: number }> = [];
  const regex = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const word = match[0];
    tokens.push({
      word,
      charStart: match.index,
      charEnd: match.index + word.length,
      weight: computeWordAcousticWeight(word),
    });
  }

  if (tokens.length === 0) return [];

  const totalWeight = tokens.reduce((sum, t) => sum + t.weight, 0) || 1;
  let cursor = safeStart;

  return tokens.map((token, idx) => {
    const tokenDur =
      idx === tokens.length - 1
        ? Math.max(0.04, safeEnd - cursor)
        : (duration * token.weight) / totalWeight;
    const wStart = roundTime(cursor);
    const wEnd =
      idx === tokens.length - 1 ? safeEnd : roundTime(cursor + tokenDur);
    cursor += tokenDur;
    return {
      word: token.word,
      startSec: wStart,
      endSec: Math.max(wStart + 0.02, wEnd),
      charStart: token.charStart,
      charEnd: token.charEnd,
    };
  });
}

export function enrichCuesWithWordTimings(
  cues: BasicTimedCue[]
): SynchronizedCue[] {
  const cleaned = cues
    .map((c) => ({
      startSec: Math.max(0, Number(c.startSec) || 0),
      endSec: Number(c.endSec) || 0,
      text: c.text.replace(/\s+/g, " ").trim(),
    }))
    .filter((c) => c.text.length > 0)
    .sort((a, b) => a.startSec - b.startSec);

  let prevEnd = 0;
  return cleaned.map((cue) => {
    const startSec = roundTime(Math.max(cue.startSec, prevEnd));
    const endSec = roundTime(Math.max(startSec + 0.35, cue.endSec));
    prevEnd = endSec;
    return {
      startSec,
      endSec,
      text: cue.text,
      words: buildWordTimingsForCue(cue.text, startSec, endSec),
    };
  });
}

/**
 * Splits a potentially multi-sentence spoken block into readable display cues
 * fitted proportionally inside [startSec, endSec] with word-level timings.
 */
export function splitBlockIntoSynchronizedCues(
  text: string,
  startSec: number,
  endSec: number,
  maxCueChars = 95
): SynchronizedCue[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];

  const safeStart = roundTime(startSec);
  const safeEnd = roundTime(Math.max(safeStart + 0.4, endSec));
  const totalDur = safeEnd - safeStart;

  const sentences = normalized.split(/(?<=[.!?…])\s+/);
  const chunks: string[] = [];
  for (const sentence of sentences) {
    if (sentence.length <= maxCueChars) {
      chunks.push(sentence);
      continue;
    }
    const words = sentence.split(" ");
    let line = "";
    for (const w of words) {
      if (!line) {
        line = w;
      } else if (line.length + 1 + w.length <= maxCueChars) {
        line += ` ${w}`;
      } else {
        chunks.push(line);
        line = w;
      }
    }
    if (line) chunks.push(line);
  }

  const totalChars = chunks.reduce((sum, c) => sum + c.length, 0) || 1;
  let cursor = safeStart;

  return chunks.map((chunk, idx) => {
    const share = chunk.length / totalChars;
    const cStart = roundTime(cursor);
    const cEnd =
      idx === chunks.length - 1
        ? safeEnd
        : roundTime(cursor + Math.max(0.45, totalDur * share));
    cursor = cEnd;
    return {
      startSec: cStart,
      endSec: Math.max(cStart + 0.25, cEnd),
      text: chunk,
      words: buildWordTimingsForCue(chunk, cStart, Math.max(cStart + 0.25, cEnd)),
    };
  });
}

/**
 * Groups fine subtitle cues into pause-respecting spoken blocks (at most `maxBlocks`)
 * so server TTS synthesis preserves silences and segment onset times without hitting
 * per-minute request limits.
 */
export function mergeTimedCuesIntoBlocks(
  cues: BasicTimedCue[],
  options?: {
    maxBlocks?: number;
    minGapSec?: number;
    maxChars?: number;
  }
): BasicTimedCue[] {
  const maxBlocks = Math.max(1, options?.maxBlocks ?? 6);
  const minGapSec = Math.max(0.15, options?.minGapSec ?? 0.75);
  const maxChars = Math.max(60, options?.maxChars ?? 280);

  const sorted = cues
    .map((c) => ({
      startSec: Math.max(0, Number(c.startSec) || 0),
      endSec: Math.max(
        Math.max(0, Number(c.startSec) || 0) + 0.25,
        Number(c.endSec) || 0
      ),
      text: c.text.replace(/\s+/g, " ").trim(),
    }))
    .filter((c) => c.text.length > 0)
    .sort((a, b) => a.startSec - b.startSec);

  if (sorted.length === 0) return [];

  const blocks: BasicTimedCue[] = [{ ...sorted[0] }];

  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i];
    const current = blocks[blocks.length - 1];
    const gap = next.startSec - current.endSec;
    const combinedLen = current.text.length + 1 + next.text.length;
    const endsSentence = /[.!?…]$/.test(current.text);

    const shouldSplit =
      gap >= minGapSec ||
      combinedLen > maxChars ||
      (endsSentence && current.text.length >= 110);

    if (shouldSplit) {
      blocks.push({ ...next });
    } else {
      current.endSec = Math.max(current.endSec, next.endSec);
      current.text = `${current.text} ${next.text}`;
    }
  }

  // Coalesce smallest-gap neighbors if total exceeds maxBlocks
  while (blocks.length > maxBlocks) {
    let bestIdx = 0;
    let bestScore = Infinity;
    for (let i = 0; i < blocks.length - 1; i++) {
      const gap = Math.max(0, blocks[i + 1].startSec - blocks[i].endSec);
      const lenPenalty =
        (blocks[i].text.length + blocks[i + 1].text.length) * 0.002;
      const score = gap + lenPenalty;
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    const left = blocks[bestIdx];
    const right = blocks[bestIdx + 1];
    blocks.splice(bestIdx, 2, {
      startSec: left.startSec,
      endSec: Math.max(left.endSec, right.endSec),
      text: `${left.text} ${right.text}`,
    });
  }

  return blocks.map((b) => ({
    startSec: roundTime(b.startSec),
    endSec: roundTime(Math.max(b.startSec + 0.4, b.endSec)),
    text: b.text,
  }));
}

export interface ActiveCueAndWord {
  cue: SynchronizedCue | null;
  activeCueIndex: number;
  activeWordIndex: number;
  isInSilence: boolean;
}

export function getActiveCueAndWordAtTime(
  cues: SynchronizedCue[],
  currentTimeSec: number
): ActiveCueAndWord {
  if (!cues.length) {
    return {
      cue: null,
      activeCueIndex: -1,
      activeWordIndex: -1,
      isInSilence: true,
    };
  }

  const t = Math.max(0, currentTimeSec);

  // Check if inside an active cue window
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (t >= cue.startSec - 0.04 && t <= cue.endSec + 0.04) {
      let wordIdx = -1;
      for (let w = 0; w < cue.words.length; w++) {
        if (t >= cue.words[w].startSec - 0.03) {
          wordIdx = w;
        } else {
          break;
        }
      }
      if (wordIdx === -1 && cue.words.length > 0 && t >= cue.startSec) {
        wordIdx = 0;
      }
      return {
        cue,
        activeCueIndex: i,
        activeWordIndex: wordIdx,
        isInSilence: false,
      };
    }
  }

  // Before first spoken word (intro music / silence)
  if (t < cues[0].startSec) {
    return {
      cue: cues[0],
      activeCueIndex: 0,
      activeWordIndex: -1,
      isInSilence: true,
    };
  }

  // Between two cues (silence / pause)
  for (let i = 0; i < cues.length - 1; i++) {
    if (t > cues[i].endSec && t < cues[i + 1].startSec) {
      const nearNext = cues[i + 1].startSec - t <= 0.9;
      return {
        cue: nearNext ? cues[i + 1] : cues[i],
        activeCueIndex: nearNext ? i + 1 : i,
        activeWordIndex: -1,
        isInSilence: true,
      };
    }
  }

  // Past end of last cue
  const lastIdx = cues.length - 1;
  return {
    cue: cues[lastIdx],
    activeCueIndex: lastIdx,
    activeWordIndex: cues[lastIdx].words.length - 1,
    isInSilence: true,
  };
}

/**
 * Maps a character index from browser SpeechSynthesis `onboundary` events
 * (over `cues.map(c => c.text).join(" ")`) back to the active cue & word.
 */
export function computeCueAndWordFromSpeechChar(
  cues: SynchronizedCue[],
  charIndex: number
): ActiveCueAndWord {
  if (!cues.length) {
    return {
      cue: null,
      activeCueIndex: -1,
      activeWordIndex: -1,
      isInSilence: true,
    };
  }

  const safeChar = Math.max(0, charIndex);
  let cursor = 0;

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const startOffset = cursor;
    const endOffset = startOffset + cue.text.length;

    if (safeChar <= endOffset || i === cues.length - 1) {
      const localChar = Math.max(0, safeChar - startOffset);
      let wordIdx = 0;
      for (let w = 0; w < cue.words.length; w++) {
        if (localChar >= cue.words[w].charStart) {
          wordIdx = w;
        } else {
          break;
        }
      }
      return {
        cue,
        activeCueIndex: i,
        activeWordIndex: cue.words.length ? wordIdx : -1,
        isInSilence: false,
      };
    }

    cursor = endOffset + 1; // +1 for the joining space
  }

  return {
    cue: cues[0],
    activeCueIndex: 0,
    activeWordIndex: 0,
    isInSilence: false,
  };
}

/**
 * Parses a RIFF/WAVE PCM buffer safely by scanning chunks (`fmt ` and `data`).
 */
export function parseWavPcm24k(wavBuffer: Buffer): ParsedWavPcm {
  if (
    wavBuffer.length < 44 ||
    wavBuffer.toString("ascii", 0, 4) !== "RIFF" ||
    wavBuffer.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new Error("Flux WAV invalide lors de l'assemblage synchronisé.");
  }

  let sampleRate = 24000;
  let numChannels = 1;
  let bitsPerSample = 16;
  let pcmSamples: Buffer = Buffer.alloc(0);

  let offset = 12;
  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.toString("ascii", offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(wavBuffer.length, dataStart + chunkSize);

    if (chunkId === "fmt " && chunkSize >= 16 && dataStart + 16 <= wavBuffer.length) {
      numChannels = wavBuffer.readUInt16LE(dataStart + 2);
      sampleRate = wavBuffer.readUInt32LE(dataStart + 4);
      bitsPerSample = wavBuffer.readUInt16LE(dataStart + 14);
    } else if (chunkId === "data") {
      pcmSamples = wavBuffer.subarray(dataStart, dataEnd);
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    offset = dataStart + paddedSize;
    if (chunkSize === 0 && offset <= dataStart) break;
  }

  const bytesPerSampleFrame = Math.max(1, (bitsPerSample / 8) * numChannels);
  const durationSec = pcmSamples.length / (sampleRate * bytesPerSampleFrame);

  return {
    sampleRate,
    numChannels,
    bitsPerSample,
    pcmSamples,
    durationSec,
  };
}

/**
 * Places timestamped 16-bit mono PCM segments onto a single silent master timeline
 * and encodes a valid 24 kHz mono PCM WAV file.
 */
export function assembleTimedPcmTracksToWav(
  segments: Array<{ startSec: number; pcmSamples: Buffer }>,
  sampleRate = 24000
): Buffer {
  if (segments.length === 0) {
    return encodeMono16Wav(Buffer.alloc(0), sampleRate);
  }

  let maxSampleCount = 0;
  for (const seg of segments) {
    const startSample = Math.max(0, Math.round(seg.startSec * sampleRate));
    const segSamples = Math.floor(seg.pcmSamples.length / 2);
    maxSampleCount = Math.max(maxSampleCount, startSample + segSamples);
  }

  const master = new Int16Array(maxSampleCount);

  for (const seg of segments) {
    const startSample = Math.max(0, Math.round(seg.startSec * sampleRate));
    const segSamples = Math.floor(seg.pcmSamples.length / 2);
    for (let i = 0; i < segSamples; i++) {
      const targetIdx = startSample + i;
      if (targetIdx >= master.length) break;
      const sample = seg.pcmSamples.readInt16LE(i * 2);
      const mixed = master[targetIdx] + sample;
      master[targetIdx] = Math.max(-32768, Math.min(32767, mixed));
    }
  }

  const pcmBuffer = Buffer.from(
    master.buffer,
    master.byteOffset,
    master.byteLength
  );
  return encodeMono16Wav(pcmBuffer, sampleRate);
}

export function encodeMono16Wav(
  pcmSamples: Buffer,
  sampleRate = 24000
): Buffer {
  const header = Buffer.alloc(44);
  const dataSize = pcmSamples.length;
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM linear
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // Byte rate (sampleRate * 1ch * 2bytes)
  header.writeUInt16LE(2, 32); // Block align
  header.writeUInt16LE(16, 34); // Bits per sample
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmSamples]);
}
