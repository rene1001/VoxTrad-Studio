/**
 * Pure utilities for parsing YouTube & Facebook video URLs,
 * extracting public Facebook metadata/streams, and managing timed subtitle cues.
 */

import {
  decodeXmlEntities,
  parseYouTubeUrl,
  type ParsedYouTubeVideo,
} from "./youtube.ts";

export type VideoPlatform = "youtube" | "facebook";

export interface ParsedVideoUrl {
  platform: VideoPlatform;
  videoId: string;
  canonicalUrl: string;
  embedUrl: string;
  thumbnailUrl: string;
}

export interface TimedCue {
  startSec: number;
  endSec: number;
  text: string;
}

const FACEBOOK_ALLOWED_HOSTS = new Set([
  "facebook.com",
  "www.facebook.com",
  "m.facebook.com",
  "web.facebook.com",
  "fb.watch",
  "www.fb.watch",
]);

export function parseFacebookUrl(input: string): ParsedVideoUrl | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  try {
    const normalized = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    const url = new URL(normalized);
    const host = url.hostname.toLowerCase();

    if (!FACEBOOK_ALLOWED_HOSTS.has(host)) {
      return null;
    }

    let canonicalUrl = "";
    let videoId = "";

    if (host === "fb.watch" || host === "www.fb.watch") {
      const slug = url.pathname.split("/").filter(Boolean)[0];
      if (!slug) return null;
      videoId = slug;
      canonicalUrl = `https://fb.watch/${slug}/`;
    } else {
      const segments = url.pathname.split("/").filter(Boolean);
      const vParam = url.searchParams.get("v");

      if (vParam && /^[a-zA-Z0-9_-]{4,}$/.test(vParam)) {
        videoId = vParam;
        canonicalUrl = `https://www.facebook.com/watch/?v=${encodeURIComponent(
          vParam
        )}`;
      } else if (
        segments[0] === "reel" &&
        segments[1] &&
        /^[a-zA-Z0-9_-]{4,}$/.test(segments[1])
      ) {
        videoId = segments[1];
        canonicalUrl = `https://www.facebook.com/reel/${encodeURIComponent(
          segments[1]
        )}`;
      } else if (
        segments[0] === "share" &&
        (segments[1] === "v" || segments[1] === "r") &&
        segments[2]
      ) {
        videoId = segments[2];
        canonicalUrl = `https://www.facebook.com/share/${segments[1]}/${encodeURIComponent(
          segments[2]
        )}`;
      } else {
        const videosIdx = segments.indexOf("videos");
        if (videosIdx !== -1 && segments.length > videosIdx + 1) {
          // Handle /user/videos/123456 or /user/videos/title-slug/123456
          const remaining = segments.slice(videosIdx + 1);
          const numericId = [...remaining]
            .reverse()
            .find((seg) => /^\d{5,}$/.test(seg));
          videoId = numericId || remaining[remaining.length - 1];
          const cleanPath = `/${segments.join("/")}`;
          canonicalUrl = `https://www.facebook.com${cleanPath}`;
        } else if (segments[0] === "video.php") {
          const idParam = url.searchParams.get("v");
          if (!idParam) return null;
          videoId = idParam;
          canonicalUrl = `https://www.facebook.com/watch/?v=${encodeURIComponent(
            idParam
          )}`;
        } else {
          return null;
        }
      }
    }

    if (!videoId || !canonicalUrl) return null;

    return {
      platform: "facebook",
      videoId,
      canonicalUrl,
      embedUrl: `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(
        canonicalUrl
      )}&show_text=false&width=1280`,
      thumbnailUrl: "",
    };
  } catch {
    return null;
  }
}

export function parseVideoUrl(input: string): ParsedVideoUrl | null {
  const yt: ParsedYouTubeVideo | null = parseYouTubeUrl(input);
  if (yt) {
    return {
      platform: "youtube",
      videoId: yt.videoId,
      canonicalUrl: yt.canonicalUrl,
      embedUrl: `${yt.embedUrl}?enablejsapi=1&rel=0`,
      thumbnailUrl: yt.thumbnailUrl,
    };
  }
  return parseFacebookUrl(input);
}

export function buildFacebookEmbedUrlWithMute(
  embedUrl: string,
  isDubbedActive: boolean
): string {
  try {
    const u = new URL(embedUrl);
    u.searchParams.set("mute", isDubbedActive ? "1" : "0");
    return u.toString();
  } catch {
    return embedUrl;
  }
}

export function isAllowedFacebookCdnUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return (
      host === "fbcdn.net" ||
      host.endsWith(".fbcdn.net") ||
      host === "facebook.com" ||
      host.endsWith(".facebook.com")
    );
  } catch {
    return false;
  }
}

function unescapeFacebookString(raw: string): string {
  return raw
    .replace(/\\u0025/gi, "%")
    .replace(/\\u0026/gi, "&")
    .replace(/\\u003d/gi, "=")
    .replace(/\\u002f/gi, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&");
}

function extractMetaContent(html: string, propertyOrName: string): string {
  const escaped = propertyOrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(
      `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
      "i"
    ),
    new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,
      "i"
    ),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m?.[1]) {
      return decodeXmlEntities(m[1]).trim();
    }
  }
  return "";
}

export interface ExtractedFacebookMetadata {
  title: string;
  author: string;
  thumbnailUrl: string;
  streamUrl: string | null;
}

export function extractFacebookMetadataFromHtml(
  html: string,
  fallbackTitle = "Vidéo Facebook"
): ExtractedFacebookMetadata {
  const ogTitle = extractMetaContent(html, "og:title");
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const rawTitle = ogTitle || (titleMatch ? decodeXmlEntities(titleMatch[1]).trim() : "");
  const isLoginWallTitle =
    !rawTitle ||
    /^(log in|sign up|connexion|connectez-vous|se connecter|inscrivez-vous|facebook\b)/i.test(
      rawTitle
    ) ||
    /voir le contenu|to view/i.test(rawTitle);
  const cleanTitle = !isLoginWallTitle
    ? rawTitle.replace(/\s*\|\s*Facebook$/i, "").trim()
    : fallbackTitle;

  const thumbnailUrl = extractMetaContent(html, "og:image");
  const ogDescription = extractMetaContent(html, "og:description");
  const author =
    ogDescription && ogDescription.length <= 60
      ? ogDescription
      : "Facebook Vidéo";

  const streamCandidates: string[] = [];
  const ogVideoSecure = extractMetaContent(html, "og:video:secure_url");
  const ogVideo = extractMetaContent(html, "og:video");
  if (ogVideoSecure) streamCandidates.push(ogVideoSecure);
  if (ogVideo) streamCandidates.push(ogVideo);

  const jsonStreamKeys = [
    "browser_native_hd_url",
    "playable_url_quality_hd",
    "browser_native_sd_url",
    "playable_url",
  ];
  for (const key of jsonStreamKeys) {
    const regex = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`, "g");
    for (const match of html.matchAll(regex)) {
      if (match[1]) {
        streamCandidates.push(unescapeFacebookString(match[1]));
      }
    }
  }

  const streamUrl =
    streamCandidates.find((candidate) => isAllowedFacebookCdnUrl(candidate)) ||
    null;

  return {
    title: cleanTitle || fallbackTitle,
    author,
    thumbnailUrl,
    streamUrl,
  };
}

export function parseTimedTextCues(xml: string): TimedCue[] {
  const cues: TimedCue[] = [];
  const regex =
    /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  for (const match of regex[Symbol.matchAll](xml)) {
    const attrs = match[1] || "";
    const startMatch = attrs.match(/start=["']([\d.]+)["']/);
    const durMatch = attrs.match(/dur=["']([\d.]+)["']/);
    const startSec = startMatch ? Number(startMatch[1]) : 0;
    const durSec = durMatch ? Number(durMatch[1]) : 3;
    const cleaned = decodeXmlEntities(match[2])
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) continue;
    cues.push({
      startSec: Number.isFinite(startSec) ? startSec : 0,
      endSec:
        (Number.isFinite(startSec) ? startSec : 0) +
        (Number.isFinite(durSec) && durSec > 0 ? durSec : 3),
      text: cleaned,
    });
  }
  return cues;
}

export function buildTimedCuesFromText(
  text: string,
  totalDurationSeconds: number
): TimedCue[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];

  const sentences = normalized.split(/(?<=[.!?…])\s+/);
  const chunks: string[] = [];
  for (const sentence of sentences) {
    if (sentence.length <= 90) {
      chunks.push(sentence);
      continue;
    }
    const words = sentence.split(" ");
    let line = "";
    for (const w of words) {
      if (!line) {
        line = w;
      } else if (line.length + 1 + w.length <= 90) {
        line += ` ${w}`;
      } else {
        chunks.push(line);
        line = w;
      }
    }
    if (line) chunks.push(line);
  }

  const safeDuration = Math.max(chunks.length * 1.5, totalDurationSeconds || 0);
  const totalChars = chunks.reduce((acc, c) => acc + c.length, 0) || 1;
  let cursor = 0;

  return chunks.map((chunk, idx) => {
    const share = chunk.length / totalChars;
    const dur =
      idx === chunks.length - 1
        ? Math.max(0.8, safeDuration - cursor)
        : Math.max(1.0, safeDuration * share);
    const cue: TimedCue = {
      startSec: Number(cursor.toFixed(2)),
      endSec: Number((cursor + dur).toFixed(2)),
      text: chunk,
    };
    cursor += dur;
    return cue;
  });
}

export function getActiveCueAtTime(
  cues: TimedCue[],
  currentTimeSec: number
): TimedCue | null {
  if (!cues.length) return null;
  const exact = cues.find(
    (c) => currentTimeSec >= c.startSec && currentTimeSec <= c.endSec
  );
  if (exact) return exact;
  if (currentTimeSec < cues[0].startSec) return cues[0];
  return cues[cues.length - 1];
}
