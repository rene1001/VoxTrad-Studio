export type StudioMode =
  | "text"
  | "live"
  | "audio"
  | "youtube"
  | "voice-clone"
  | "history";

export type TranslationEntryMode = "text" | "live" | "audio" | "youtube";

export interface TranslationHistoryItem {
  id: string;
  mode: TranslationEntryMode;
  sourceText: string;
  translatedText: string;
  sourceLangLabel: string;
  targetLangCode: string;
  targetLangLabel: string;
  voiceName?: string;
  styleLabel?: string;
  createdAt: string;
  wordCount: number;
  durationSeconds?: number;
  /** Stored in memory for active session; stripped from localStorage if large */
  audioUrl?: string;
}

const STORAGE_KEY = "voxtrad_studio_history_v1";
const INIT_FLAG_KEY = "voxtrad_studio_initialized_v1";
const MAX_STORED_ITEMS = 40;

const INITIAL_DEMO_ITEMS: TranslationHistoryItem[] = [
  {
    id: "demo-docu-1",
    mode: "text",
    sourceText:
      "À trois mille mètres sous la surface, là où la lumière du soleil ne parvient jamais, la vie s'organise autour des sources hydrothermales.",
    translatedText:
      "Three thousand meters below the surface, where sunlight never reaches, life gathers around hydrothermal vents.",
    sourceLangLabel: "Français",
    targetLangCode: "en",
    targetLangLabel: "Anglais",
    voiceName: "Charon",
    styleLabel: "Documentaire posé",
    createdAt: "2026-12-03T08:45:00.000Z",
    wordCount: 16,
    durationSeconds: 6.7,
  },
  {
    id: "demo-live-2",
    mode: "live",
    sourceText:
      "Bonjour à toute l'équipe, nous allons commencer la présentation du trimestre.",
    translatedText:
      "Buenos días a todo el equipo, vamos a comenzar la presentación del trimestre.",
    sourceLangLabel: "Voix en direct",
    targetLangCode: "es",
    targetLangLabel: "Espagnol",
    voiceName: "Simultanée",
    styleLabel: "Traduction simultanée",
    createdAt: "2026-12-03T09:10:00.000Z",
    wordCount: 13,
    durationSeconds: 5.4,
  },
];

export function loadHistoryFromStorage(): TranslationHistoryItem[] {
  if (typeof window === "undefined") return [];
  try {
    const initialized = window.localStorage.getItem(INIT_FLAG_KEY);
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!initialized && !raw) {
      window.localStorage.setItem(INIT_FLAG_KEY, "1");
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify(INITIAL_DEMO_ITEMS)
      );
      return INITIAL_DEMO_ITEMS;
    }
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is TranslationHistoryItem =>
        Boolean(item && typeof item.id === "string" && typeof item.translatedText === "string")
    );
  } catch {
    return [];
  }
}

export function saveHistoryToStorage(items: TranslationHistoryItem[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(INIT_FLAG_KEY, "1");
    // Strip transient object URLs before persisting to localStorage
    const serializable = items.slice(0, MAX_STORED_ITEMS).map((item) => {
      const { audioUrl: _omit, ...rest } = item;
      return rest;
    });
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(serializable));
  } catch {
    // Ignore storage quota errors gracefully
  }
}

export function filterHistoryItems(
  items: TranslationHistoryItem[],
  query: string,
  modeFilter: "all" | TranslationEntryMode
): TranslationHistoryItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((item) => {
    if (modeFilter !== "all" && item.mode !== modeFilter) return false;
    if (!q) return true;
    return (
      item.sourceText.toLowerCase().includes(q) ||
      item.translatedText.toLowerCase().includes(q) ||
      item.targetLangLabel.toLowerCase().includes(q) ||
      item.sourceLangLabel.toLowerCase().includes(q)
    );
  });
}
