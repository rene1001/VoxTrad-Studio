export interface LanguageOption {
  code: string;
  label: string;
  nativeName: string;
}

export const SUPPORTED_LANGUAGES: LanguageOption[] = [
  { code: "fr", label: "Français", nativeName: "Français" },
  { code: "en", label: "Anglais", nativeName: "English" },
  { code: "es", label: "Espagnol", nativeName: "Español" },
  { code: "de", label: "Allemand", nativeName: "Deutsch" },
  { code: "it", label: "Italien", nativeName: "Italiano" },
  { code: "pt", label: "Portugais", nativeName: "Português" },
  { code: "ar", label: "Arabe", nativeName: "العربية" },
  { code: "ja", label: "Japonais", nativeName: "日本語" },
  { code: "zh", label: "Chinois (Mandarin)", nativeName: "中文" },
  { code: "ko", label: "Coréen", nativeName: "한국어" },
  { code: "nl", label: "Néerlandais", nativeName: "Nederlands" },
  { code: "ru", label: "Russe", nativeName: "Русский" },
  { code: "tr", label: "Turc", nativeName: "Türkçe" },
  { code: "pl", label: "Polonais", nativeName: "Polski" },
  { code: "hi", label: "Hindi", nativeName: "हिन्दी" },
  { code: "sv", label: "Suédois", nativeName: "Svenska" },
  { code: "uk", label: "Ukrainien", nativeName: "Українська" },
  { code: "el", label: "Grec", nativeName: "Ελληνικά" },
];

export interface VoicePersona {
  id: "Kore" | "Zephyr" | "Puck" | "Charon" | "Fenrir";
  label: string;
  profile: string;
}

export const VOICE_PERSONAS: VoicePersona[] = [
  { id: "Kore", label: "Kore", profile: "Voix claire et posée · Idéale narration" },
  { id: "Zephyr", label: "Zephyr", profile: "Timbre lumineux et fluide · Polyvalente" },
  { id: "Puck", label: "Puck", profile: "Énergie vive et expressive · Promo & podcast" },
  { id: "Charon", label: "Charon", profile: "Registre grave et posé · Documentaire" },
  { id: "Fenrir", label: "Fenrir", profile: "Présence affirmée et chaleureuse · Récit" },
];

export interface VoiceStylePreset {
  id: string;
  label: string;
  tone: "narrative" | "documentary" | "conversational" | "news" | "neutral";
  promptStyle: string;
}

export const VOICE_STYLE_PRESETS: VoiceStylePreset[] = [
  {
    id: "studio-narrator",
    label: "Narrateur studio",
    tone: "narrative",
    promptStyle: "Clear, warm, articulate studio voice-over narrator with balanced pacing",
  },
  {
    id: "documentary",
    label: "Documentaire posé",
    tone: "documentary",
    promptStyle: "Calm, authoritative documentary narrator with measured cinematic pauses",
  },
  {
    id: "broadcast-news",
    label: "Journal & info",
    tone: "news",
    promptStyle: "Crisp, professional broadcast news anchor, clear diction",
  },
  {
    id: "warm-natural",
    label: "Conversation naturelle",
    tone: "conversational",
    promptStyle: "Warm, friendly, natural conversational delivery",
  },
  {
    id: "energetic-promo",
    label: "Annonce dynamique",
    tone: "neutral",
    promptStyle: "Upbeat, engaging commercial voice-over with confident energy",
  },
];

export interface SampleScript {
  id: string;
  title: string;
  sourceLang: string;
  suggestedTarget: string;
  text: string;
}

export const SAMPLE_SCRIPTS: SampleScript[] = [
  {
    id: "docu-ocean",
    title: "Documentaire",
    sourceLang: "fr",
    suggestedTarget: "en",
    text: "À trois mille mètres sous la surface, là où la lumière du soleil ne parvient jamais, la vie s'organise autour des sources hydrothermales. Chaque courant transporte des minéraux essentiels qui nourrissent tout un écosystème invisible depuis la surface.",
  },
  {
    id: "product-launch",
    title: "Présentation produit",
    sourceLang: "fr",
    suggestedTarget: "es",
    text: "Bienvenue dans votre nouveau studio de création audio. En quelques secondes, transformez vos scripts écrits en voix off multilingues prêtes à être diffusées, avec une prononciation naturelle et un export direct en haute qualité.",
  },
  {
    id: "podcast-en",
    title: "Intro Podcast (EN)",
    sourceLang: "en",
    suggestedTarget: "fr",
    text: "Good morning everyone, and welcome back to today's episode. Before we dive into our main topic, take a moment to listen closely to how small daily habits reshape creative focus over time.",
  },
];

export function getLanguageLabel(code: string): string {
  if (code === "auto") return "Détection automatique";
  return SUPPORTED_LANGUAGES.find((l) => l.code === code)?.label || code;
}
