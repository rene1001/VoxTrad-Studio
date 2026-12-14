/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from "react";
import { AudioFileTranslator } from "./components/AudioFileTranslator";
import { HistoryLibrary } from "./components/HistoryLibrary";
import { LiveTranslator } from "./components/LiveTranslator";
import { TextStudio } from "./components/TextStudio";
import { TopBar } from "./components/TopBar";
import { VoiceCloneStudio } from "./components/VoiceCloneStudio";
import { YouTubeStudio } from "./components/YouTubeStudio";
import {
  initGoogleAnalytics,
  trackAnalyticsEvent,
  trackPageView,
} from "./utils/analytics";
import {
  loadHistoryFromStorage,
  saveHistoryToStorage,
  StudioMode,
  TranslationHistoryItem,
} from "./utils/history";
import {
  applySeoMetadata,
  modeFromPathname,
  pathnameForMode,
} from "./utils/seo";
import {
  ClonedVoiceProfile,
  extractClonedVoiceId,
  loadClonedVoicesFromStorage,
  saveClonedVoicesToStorage,
} from "./utils/voiceCloning";

export default function App() {
  const [activeMode, setActiveMode] = useState<StudioMode>(() =>
    typeof window !== "undefined"
      ? modeFromPathname(window.location.pathname)
      : "text"
  );
  const [sourceLang, setSourceLang] = useState<string>("fr");
  const [targetLang, setTargetLang] = useState<string>("en");
  const [selectedVoice, setSelectedVoice] = useState<string>("Kore");
  const [draftSourceText, setDraftSourceText] = useState<string>("");
  const [draftTranslatedText, setDraftTranslatedText] = useState<string>("");
  const [studioAudioUrl, setStudioAudioUrl] = useState<string | null>(null);

  const [historyItems, setHistoryItems] = useState<TranslationHistoryItem[]>(
    () => loadHistoryFromStorage()
  );
  const [clonedVoices, setClonedVoices] = useState<ClonedVoiceProfile[]>(() =>
    loadClonedVoicesFromStorage()
  );

  useEffect(() => {
    saveHistoryToStorage(historyItems);
  }, [historyItems]);

  useEffect(() => {
    saveClonedVoicesToStorage(clonedVoices);
  }, [clonedVoices]);

  useEffect(() => {
    let mounted = true;
    initGoogleAnalytics().then((gaId) => {
      if (mounted && gaId) {
        const meta = applySeoMetadata(activeMode);
        trackPageView(meta.path, meta.title);
      }
    });
    return () => {
      mounted = false;
    };
    // Initial GA4 bootstrap on mount only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const meta = applySeoMetadata(activeMode);
    trackPageView(meta.path, meta.title);
  }, [activeMode]);

  useEffect(() => {
    const handlePopState = () => {
      setActiveMode(modeFromPathname(window.location.pathname));
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  const handleSelectMode = (mode: StudioMode) => {
    setActiveMode(mode);
    const nextPath = pathnameForMode(mode);
    if (
      typeof window !== "undefined" &&
      window.location.pathname !== nextPath
    ) {
      window.history.pushState({ mode }, "", nextPath);
    }
  };

  const handleSaveToHistory = (item: TranslationHistoryItem) => {
    setHistoryItems((prev) => [item, ...prev]);
    trackAnalyticsEvent("translation_completed", {
      studio_mode: item.mode,
      target_language: item.targetLangCode,
      word_count: item.wordCount,
      has_voice_over: Boolean(item.audioUrl),
    });
  };

  const handleDeleteHistoryItem = (id: string) => {
    setHistoryItems((prev) => prev.filter((item) => item.id !== id));
  };

  const handleAttachAudioUrl = (id: string, audioUrl: string) => {
    setHistoryItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, audioUrl } : item))
    );
  };

  const handleLoadIntoStudio = (item: TranslationHistoryItem) => {
    setDraftSourceText(item.sourceText);
    setDraftTranslatedText(item.translatedText);
    setTargetLang(item.targetLangCode || "en");
    setStudioAudioUrl(item.audioUrl || null);
    handleSelectMode("text");
  };

  const handleNewProject = () => {
    setDraftSourceText("");
    setDraftTranslatedText("");
    setStudioAudioUrl(null);
    handleSelectMode("text");
  };

  const handleAddClonedVoice = (voice: ClonedVoiceProfile) => {
    setClonedVoices((prev) => [voice, ...prev]);
    setSelectedVoice(`clone:${voice.id}`);
  };

  const handleUpdateClonedVoice = (updated: ClonedVoiceProfile) => {
    setClonedVoices((prev) =>
      prev.map((v) => (v.id === updated.id ? updated : v))
    );
  };

  const handleDeleteClonedVoice = (id: string) => {
    setClonedVoices((prev) => prev.filter((v) => v.id !== id));
    if (extractClonedVoiceId(selectedVoice) === id) {
      setSelectedVoice("Kore");
    }
  };

  const handleUseVoiceInTextStudio = (voiceSelection: string) => {
    setSelectedVoice(voiceSelection);
    handleSelectMode("text");
  };

  return (
    <div
      id="top"
      className="min-h-screen flex flex-col bg-[#F6F8FC] text-slate-800"
    >
      <TopBar
        activeMode={activeMode}
        onSelectMode={handleSelectMode}
        historyCount={historyItems.length}
        onNewProject={handleNewProject}
      />

      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-8 sm:px-6 lg:px-8">
        {activeMode === "text" && (
          <TextStudio
            draftSourceText={draftSourceText}
            onChangeDraftSourceText={setDraftSourceText}
            draftTranslatedText={draftTranslatedText}
            onChangeDraftTranslatedText={setDraftTranslatedText}
            sourceLang={sourceLang}
            onChangeSourceLang={setSourceLang}
            targetLang={targetLang}
            onChangeTargetLang={setTargetLang}
            onSaveToHistory={handleSaveToHistory}
            initialAudioUrl={studioAudioUrl}
            clonedVoices={clonedVoices}
            selectedVoice={selectedVoice}
            onChangeSelectedVoice={setSelectedVoice}
            onOpenVoiceClone={() => handleSelectMode("voice-clone")}
          />
        )}

        {activeMode === "live" && (
          <LiveTranslator
            targetLang={targetLang}
            onChangeTargetLang={setTargetLang}
            onSaveToHistory={handleSaveToHistory}
          />
        )}

        {activeMode === "audio" && (
          <AudioFileTranslator
            targetLang={targetLang}
            onChangeTargetLang={setTargetLang}
            onSaveToHistory={handleSaveToHistory}
            clonedVoices={clonedVoices}
            selectedVoice={selectedVoice}
            onChangeSelectedVoice={setSelectedVoice}
            onOpenVoiceClone={() => handleSelectMode("voice-clone")}
          />
        )}

        {activeMode === "youtube" && (
          <YouTubeStudio
            onSaveToHistory={handleSaveToHistory}
            clonedVoices={clonedVoices}
            selectedVoice={selectedVoice}
            onChangeSelectedVoice={setSelectedVoice}
            onOpenVoiceClone={() => handleSelectMode("voice-clone")}
          />
        )}

        {activeMode === "voice-clone" && (
          <VoiceCloneStudio
            clonedVoices={clonedVoices}
            onAddClonedVoice={handleAddClonedVoice}
            onUpdateClonedVoice={handleUpdateClonedVoice}
            onDeleteClonedVoice={handleDeleteClonedVoice}
            onUseVoiceInTextStudio={handleUseVoiceInTextStudio}
          />
        )}

        {activeMode === "history" && (
          <HistoryLibrary
            items={historyItems}
            onDeleteItem={handleDeleteHistoryItem}
            onAttachAudioUrl={handleAttachAudioUrl}
            onLoadIntoStudio={handleLoadIntoStudio}
            onStartNewInTextStudio={handleNewProject}
          />
        )}
      </main>

      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-4 py-4 text-xs text-slate-500 sm:px-6 lg:px-8">
          <span>VoxTrad Studio · Traduction &amp; Voix Off multilingue</span>
          <div className="flex flex-wrap items-center gap-4">
            <a
              href="/sitemap.xml"
              className="hover:text-slate-800 transition-colors"
            >
              Plan du site
            </a>
            <span>Formats pris en charge : WAV 24 kHz, MP4, TXT, SRT</span>
          </div>
        </div>
      </footer>
    </div>
  );
}
