import React, { useState } from "react";
import {
  ArrowUpRight,
  Download,
  FileText,
  Loader2,
  Search,
  Subtitles,
  Trash2,
  Volume2,
} from "lucide-react";
import { parseJsonResponse } from "../utils/api";
import { base64ToUint8Array } from "../utils/audio";
import { downloadTextFile, triggerUrlDownload } from "../utils/download";
import {
  estimateSpeechDurationSeconds,
  generateSrtExport,
  generateTxtExport,
  slugifyFilename,
} from "../utils/exportFormats";
import {
  filterHistoryItems,
  TranslationEntryMode,
  TranslationHistoryItem,
} from "../utils/history";

interface HistoryLibraryProps {
  items: TranslationHistoryItem[];
  onDeleteItem: (id: string) => void;
  onAttachAudioUrl: (id: string, audioUrl: string) => void;
  onLoadIntoStudio: (item: TranslationHistoryItem) => void;
  onStartNewInTextStudio: () => void;
}

const MODE_LABELS: Record<TranslationEntryMode, string> = {
  text: "Studio Texte",
  live: "Temps Réel",
  audio: "Fichier Audio",
  youtube: "YouTube & Vidéo",
};

export const HistoryLibrary: React.FC<HistoryLibraryProps> = ({
  items,
  onDeleteItem,
  onAttachAudioUrl,
  onLoadIntoStudio,
  onStartNewInTextStudio,
}) => {
  const [searchQuery, setSearchQuery] = useState("");
  const [modeFilter, setModeFilter] = useState<"all" | TranslationEntryMode>(
    "all"
  );
  const [synthesizingId, setSynthesizingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const filtered = filterHistoryItems(items, searchQuery, modeFilter);

  const handleSynthesizeForItem = async (item: TranslationHistoryItem) => {
    setSynthesizingId(item.id);
    setErrorMsg(null);
    try {
      const response = await fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: item.translatedText,
          voiceName:
            item.voiceName && item.voiceName !== "Voix Live"
              ? item.voiceName
              : "Kore",
          style: "Clear, warm studio voice-over narrator",
        }),
      });
      const payload = await parseJsonResponse<{ audioBase64: string }>(
        response,
        "Échec de la synthèse vocale."
      );
      const wavBytes = base64ToUint8Array(payload.audioBase64);
      const wavCopy = new Uint8Array(wavBytes.byteLength);
      wavCopy.set(wavBytes);
      const blob = new Blob([wavCopy], { type: "audio/wav" });
      const url = URL.createObjectURL(blob);
      onAttachAudioUrl(item.id, url);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Erreur de génération audio."
      );
    } finally {
      setSynthesizingId(null);
    }
  };

  return (
    <section aria-label="Historique des traductions et exports">
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl text-balance">
            Historique et exports
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Retrouvez vos traductions récentes, réécoutez les voix off et
            exportez vos fichiers TXT, SRT ou WAV.
          </p>
        </div>
        <span className="font-mono text-xs tabular-nums text-slate-500">
          {items.length} {items.length > 1 ? "éléments enregistrés" : "élément enregistré"}
        </span>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          {errorMsg}
        </div>
      )}

      {/* Search & Mode Filter Bar */}
      <div className="mb-6 flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex-1 max-w-md">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <label htmlFor="history-search" className="sr-only">
            Rechercher dans l&apos;historique
          </label>
          <input
            id="history-search"
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Rechercher par texte ou langue…"
            className="w-full rounded-lg border border-slate-200 bg-slate-50 py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none"
          />
        </div>

        <div
          role="group"
          aria-label="Filtrer par mode"
          className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1"
        >
          {(
            [
              { id: "all", label: "Toutes" },
              { id: "text", label: "Studio Texte" },
              { id: "live", label: "Temps Réel" },
              { id: "audio", label: "Fichier Audio" },
              { id: "youtube", label: "YouTube & Vidéo" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setModeFilter(tab.id)}
              className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                modeFilter === tab.id
                  ? "bg-white text-slate-900 shadow-sm"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Empty state */}
      {items.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white px-6 py-14 text-center">
          <h2 className="font-display text-base font-semibold text-slate-900">
            Aucune traduction enregistrée pour l&apos;instant
          </h2>
          <p className="mx-auto mt-1.5 max-w-md text-sm text-slate-500">
            Vos scripts traduits, voix off générées et sessions en direct
            apparaîtront ici pour un téléchargement rapide à tout moment.
          </p>
          <button
            type="button"
            onClick={onStartNewInTextStudio}
            className="mt-5 inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700"
          >
            Créer ma première voix off
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white px-6 py-12 text-center">
          <p className="text-sm text-slate-600">
            Aucun résultat ne correspond à « {searchQuery} ».
          </p>
        </div>
      ) : (
        <div className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white">
          {filtered.map((item) => {
            const slug = slugifyFilename(
              `${item.targetLangCode}-${item.translatedText.slice(0, 24)}`,
              "voxtrad"
            );
            const snippet =
              item.translatedText.length > 180
                ? `${item.translatedText.slice(0, 180)}…`
                : item.translatedText;

            return (
              <article
                key={item.id}
                className="flex flex-col gap-4 p-5 transition-colors hover:bg-slate-50/60"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                      <span className="font-semibold text-slate-800">
                        {MODE_LABELS[item.mode]}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {item.sourceLangLabel} → {item.targetLangLabel}
                      </span>
                      {item.voiceName && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>Voix {item.voiceName}</span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {item.wordCount} mots
                      </span>
                      <span aria-hidden="true">·</span>
                      <time
                        dateTime={item.createdAt}
                        className="font-mono tabular-nums"
                      >
                        {new Date(item.createdAt).toLocaleString("fr-FR", {
                          day: "2-digit",
                          month: "2-digit",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </time>
                    </div>

                    <p className="text-[15px] leading-relaxed text-slate-900">
                      {snippet}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => onLoadIntoStudio(item)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap"
                    >
                      <span>Ouvrir</span>
                      <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>

                    <button
                      type="button"
                      onClick={() => onDeleteItem(item.id)}
                      aria-label={`Supprimer la traduction vers ${item.targetLangLabel}`}
                      className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-500 hover:border-red-200 hover:bg-red-50 hover:text-red-700"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {/* Audio + Export actions */}
                <div className="flex flex-wrap items-center gap-2.5">
                  {item.audioUrl ? (
                    <>
                      <audio
                        controls
                        src={item.audioUrl}
                        className="h-8 max-w-xs"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          triggerUrlDownload(item.audioUrl!, `${slug}.wav`)
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 whitespace-nowrap"
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Audio (.wav)</span>
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={synthesizingId === item.id}
                      onClick={() => handleSynthesizeForItem(item)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-semibold text-blue-700 hover:bg-blue-100 disabled:opacity-60 whitespace-nowrap"
                    >
                      {synthesizingId === item.id ? (
                        <>
                          <Loader2
                            className="h-3.5 w-3.5 animate-spin"
                            aria-hidden="true"
                          />
                          <span>Génération audio…</span>
                        </>
                      ) : (
                        <>
                          <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Générer la voix off WAV</span>
                        </>
                      )}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      const txt = generateTxtExport({
                        sourceText: item.sourceText,
                        translatedText: item.translatedText,
                        sourceLangLabel: item.sourceLangLabel,
                        targetLangLabel: item.targetLangLabel,
                        voiceName: item.voiceName,
                        styleLabel: item.styleLabel,
                        createdAt: item.createdAt,
                      });
                      downloadTextFile(txt, `${slug}.txt`);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap"
                  >
                    <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Texte (.txt)</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const srt = generateSrtExport(
                        item.translatedText,
                        item.durationSeconds ||
                          estimateSpeechDurationSeconds(item.translatedText)
                      );
                      downloadTextFile(srt, `${slug}.srt`);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap"
                  >
                    <Subtitles className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Sous-titres (.srt)</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};
