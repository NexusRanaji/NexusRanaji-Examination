import React from 'react';
import { Download, Share, X } from 'lucide-react';
import { usePwaInstall } from '../../hooks/usePwaInstall';

export const InstallAppButton: React.FC = () => {
  const { canInstall, isIos, showIosGuide, setShowIosGuide, triggerInstall } = usePwaInstall();

  if (!canInstall) return null;

  return (
    <div className="relative flex-shrink-0">
      <button
        type="button"
        onClick={triggerInstall}
        className="flex items-center justify-center gap-1.5 h-8 sm:h-9 px-2.5 sm:px-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shadow-xs transition-colors cursor-pointer shrink-0 active:scale-95"
        title="Install Ranaji School Exam App on your device"
        aria-label="Install App"
      >
        <Download className="w-3.5 h-3.5 shrink-0" />
        <span>Install App</span>
      </button>

      {showIosGuide && (
        <div className="absolute right-0 mt-2 w-72 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-xl p-3.5 text-xs text-slate-700 dark:text-slate-200 z-50 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <span className="font-bold text-slate-900 dark:text-white">
              {isIos ? 'Install on iPhone / iPad' : 'Install School App'}
            </span>
            <button
              type="button"
              onClick={() => setShowIosGuide(false)}
              className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              aria-label="Close install guide"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          {isIos ? (
            <p className="leading-relaxed">
              Tap the <Share className="w-3.5 h-3.5 inline mx-0.5 text-blue-500" /> <strong>Share</strong> button in Safari, then choose <strong>Add to Home Screen</strong>.
            </p>
          ) : (
            <p className="leading-relaxed">
              Open your browser menu (<strong>⋮</strong>) or address bar install icon and select <strong>Install app</strong> / <strong>Add to Home Screen</strong>.
            </p>
          )}
        </div>
      )}
    </div>
  );
};
