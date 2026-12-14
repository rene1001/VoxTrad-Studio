import type { StudioMode } from "./history.ts";

export interface ModeSeoMeta {
  path: string;
  title: string;
  description: string;
  robots: string;
}

export const OG_BANNER_PATH = "/src/assets/images/og_voxtrad_banner_1796465880366.jpg";

export const MODE_SEO_MAP: Record<StudioMode, ModeSeoMeta> = {
  text: {
    path: "/",
    title: "VoxTrad Studio — Traduction & Voix Off en Temps Réel",
    description:
      "Traduisez vos textes, fichiers audio et vidéos YouTube en voix off téléchargeables (WAV, SRT, MP4) ou en temps réel avec VoxTrad Studio.",
    robots:
      "index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1",
  },
  live: {
    path: "/temps-reel",
    title: "Traduction Vocale en Temps Réel | VoxTrad Studio",
    description:
      "Traduisez votre voix en direct avec écoute simultanée fluide et export téléchargeable en WAV, TXT et sous-titres SRT sur VoxTrad Studio.",
    robots:
      "index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1",
  },
  audio: {
    path: "/fichier-audio",
    title: "Traduction Audio & Doublage WAV | VoxTrad Studio",
    description:
      "Importez un fichier audio MP3, WAV ou WEBM pour obtenir sa transcription, sa traduction multilingue et sa nouvelle voix off téléchargeable.",
    robots:
      "index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1",
  },
  youtube: {
    path: "/youtube-video",
    title: "Regarder YouTube & Facebook Doublés | VoxTrad Studio",
    description:
      "Regardez et doublez vos vidéos YouTube, Facebook ou MP4 dans une autre langue avec audio synchronisé, sous-titres SRT et export WAV.",
    robots:
      "index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1",
  },
  "voice-clone": {
    path: "/cloner-voix",
    title: "Cloner Sa Voix pour Doublage | VoxTrad Studio",
    description:
      "Enregistrez ou importez un court extrait vocal pour créer votre profil de voix clonée et doubler vos textes, audios et vidéos en 18 langues.",
    robots:
      "index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1",
  },
  history: {
    path: "/historique",
    title: "Historique & Exports Audio | VoxTrad Studio",
    description:
      "Retrouvez vos traductions récentes, réécoutez vos voix off et exportez vos scripts au format WAV, TXT ou SRT dans VoxTrad Studio.",
    robots: "noindex, follow",
  },
};

export function pathnameForMode(mode: StudioMode): string {
  return MODE_SEO_MAP[mode]?.path || "/";
}

export function modeFromPathname(pathname: string): StudioMode {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  if (normalized === "/temps-reel") return "live";
  if (normalized === "/fichier-audio") return "audio";
  if (normalized === "/youtube-video") return "youtube";
  if (normalized === "/cloner-voix") return "voice-clone";
  if (normalized === "/historique") return "history";
  return "text";
}

function upsertMetaTag(
  selectorAttr: "name" | "property",
  key: string,
  content: string
): void {
  if (typeof document === "undefined") return;
  let el = document.head.querySelector(
    `meta[${selectorAttr}="${key}"]`
  ) as HTMLMetaElement | null;
  if (!el) {
    el = document.createElement("meta");
    el.setAttribute(selectorAttr, key);
    document.head.appendChild(el);
  }
  el.setAttribute("content", content);
}

function upsertCanonicalLink(href: string): void {
  if (typeof document === "undefined") return;
  let link = document.head.querySelector(
    'link[rel="canonical"]'
  ) as HTMLLinkElement | null;
  if (!link) {
    link = document.createElement("link");
    link.setAttribute("rel", "canonical");
    document.head.appendChild(link);
  }
  link.setAttribute("href", href);
}

export function applySeoMetadata(mode: StudioMode, origin?: string): ModeSeoMeta {
  const meta = MODE_SEO_MAP[mode] || MODE_SEO_MAP.text;
  if (typeof document !== "undefined") {
    const baseOrigin =
      origin ||
      (typeof window !== "undefined" ? window.location.origin : "");
    const canonicalUrl = baseOrigin ? `${baseOrigin}${meta.path}` : meta.path;
    const ogImageUrl = baseOrigin
      ? `${baseOrigin}${OG_BANNER_PATH}`
      : OG_BANNER_PATH;

    document.title = meta.title;
    upsertMetaTag("name", "description", meta.description);
    upsertMetaTag("name", "robots", meta.robots);
    upsertCanonicalLink(canonicalUrl);

    upsertMetaTag("property", "og:title", meta.title);
    upsertMetaTag("property", "og:description", meta.description);
    upsertMetaTag("property", "og:url", canonicalUrl);
    upsertMetaTag("property", "og:image", ogImageUrl);

    upsertMetaTag("name", "twitter:title", meta.title);
    upsertMetaTag("name", "twitter:description", meta.description);
    upsertMetaTag("name", "twitter:image", ogImageUrl);
  }
  return meta;
}
