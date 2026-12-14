import React from "react";
import { Plus } from "lucide-react";
import { StudioMode } from "../utils/history";
import { pathnameForMode } from "../utils/seo";

interface TopBarProps {
  activeMode: StudioMode;
  onSelectMode: (mode: StudioMode) => void;
  historyCount: number;
  onNewProject: () => void;
}

export const TopBar: React.FC<TopBarProps> = ({
  activeMode,
  onSelectMode,
  historyCount,
  onNewProject,
}) => {
  const navItems: { id: StudioMode; label: string }[] = [
    { id: "text", label: "Studio Texte" },
    { id: "live", label: "Temps Réel" },
    { id: "audio", label: "Fichier Audio" },
    { id: "youtube", label: "YouTube & Facebook" },
    { id: "voice-clone", label: "Cloner ma voix" },
    {
      id: "history",
      label: historyCount > 0 ? `Historique (${historyCount})` : "Historique",
    },
  ];

  const handleNavClick = (
    e: React.MouseEvent<HTMLAnchorElement>,
    mode: StudioMode
  ) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      return;
    }
    e.preventDefault();
    onSelectMode(mode);
  };

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/95 backdrop-blur-sm">
      <div className="mx-auto flex max-w-7xl items-center justify-between gap-8 px-4 py-3.5 sm:px-6 lg:px-8">
        {/* Zone 1: Single text element wordmark */}
        <a
          href="/"
          onClick={(e) => handleNavClick(e, "text")}
          className="font-display text-lg font-bold tracking-tight text-blue-700 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-600"
        >
          VoxTrad Studio
        </a>

        {/* Zone 2: Clean single-line crawlable navigation links */}
        <nav
          aria-label="Navigation principale"
          className="hidden lg:flex items-center gap-6"
        >
          {navItems.map((item) => {
            const isActive = activeMode === item.id;
            return (
              <a
                key={item.id}
                href={pathnameForMode(item.id)}
                rel={item.id === "history" ? "nofollow" : undefined}
                onClick={(e) => handleNavClick(e, item.id)}
                aria-current={isActive ? "page" : undefined}
                className={`relative py-1.5 text-sm font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-600 ${
                  isActive
                    ? "text-blue-700 font-semibold"
                    : "text-slate-600 hover:text-blue-700"
                }`}
              >
                {item.label}
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 -bottom-[15px] h-0.5 rounded-full bg-blue-600"
                  />
                )}
              </a>
            );
          })}
        </nav>

        {/* Zone 3: Single primary action */}
        <div className="shrink-0">
          <button
            type="button"
            onClick={onNewProject}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-blue-700 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Nouveau projet</span>
          </button>
        </div>
      </div>

      {/* Mobile navigation row */}
      <nav
        aria-label="Navigation mobile"
        className="flex lg:hidden flex-wrap items-center justify-between gap-1 border-t border-slate-100 bg-slate-50/70 px-3 py-2"
      >
        {navItems.map((item) => {
          const isActive = activeMode === item.id;
          return (
            <a
              key={item.id}
              href={pathnameForMode(item.id)}
              rel={item.id === "history" ? "nofollow" : undefined}
              onClick={(e) => handleNavClick(e, item.id)}
              aria-current={isActive ? "page" : undefined}
              className={`rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                isActive
                  ? "bg-blue-600 text-white"
                  : "text-slate-600 hover:bg-white hover:text-blue-700"
              }`}
            >
              {item.label}
            </a>
          );
        })}
      </nav>
    </header>
  );
};
