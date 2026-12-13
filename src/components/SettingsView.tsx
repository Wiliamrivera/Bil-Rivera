import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Crown,
  Download,
  ExternalLink,
  Globe,
  HardDrive,
  Info,
  LifeBuoy,
  Link2,
  Loader2,
  Moon,
  Palette,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Sun,
  Trash2,
  Volume2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { FreemiumBillingState } from '../hooks/useFreemiumBilling';
import { useOnlineStatus, usePWAUpdate } from '../hooks/usePWAInstall';
import { TranslationDict } from '../i18n/translations';
import {
  APP_VERSION,
  getStoredAudioUsageStats,
  StoredAudioUsageStats,
} from '../storage/studioStorage';
import { AppColorPalette, StudioSettings } from '../types/studio';
import {
  isAiStudioUrl,
  loadSavedDistributionUrl,
  normalizeExternalUrl,
  resolveAppDistributionLinks,
  saveDistributionUrl,
} from '../utils/appDistribution';
import { copyTextReliable } from '../utils/clipboard';
import { getRuntimePlatformLabel, isRunningInsideNativeShell } from '../utils/platform';
import { resolveThemeAndPalette } from '../utils/trackUtils';
import { PWAInstallButton, PWAUpdateButton } from './PWAInstallButton';

/**
 * Developer-only distribution & APK link configuration flag.
 * Strictly disabled by default so internal release/AI Studio tools never appear to end users.
 */
export const ENABLE_DEV_SETTINGS_TOOLS =
  import.meta.env.VITE_ENABLE_DEV_SETTINGS === 'true';

interface SettingsViewProps {
  t: TranslationDict;
  settings: StudioSettings;
  billing?: FreemiumBillingState;
  onUpdate: (patch: Partial<StudioSettings>) => void;
  onResetDefaults: () => void;
  onClearStorage?: () => Promise<void>;
  onOpenPromoSite?: () => void;
  onOpenUnlock?: () => void;
  onRestorePurchase?: () => void;
}

const PALETTE_SWATCHES: {
  id: AppColorPalette;
  darkBg: string;
  darkCard: string;
  lightBg: string;
  accentDark: string;
  accentLight: string;
}[] = [
  {
    id: 'amber',
    darkBg: '#0D0F12',
    darkCard: '#15181E',
    lightBg: '#F4F5F7',
    accentDark: '#F59E0B',
    accentLight: '#D97706',
  },
  {
    id: 'crimson',
    darkBg: '#161822',
    darkCard: '#1E212E',
    lightBg: '#F6F4F6',
    accentDark: '#E11D48',
    accentLight: '#E11D48',
  },
  {
    id: 'mint',
    darkBg: '#242930',
    darkCard: '#2D333C',
    lightBg: '#F2F6F4',
    accentDark: '#3DD697',
    accentLight: '#059669',
  },
  {
    id: 'cobalt',
    darkBg: '#101622',
    darkCard: '#172030',
    lightBg: '#F2F5FA',
    accentDark: '#3B82F6',
    accentLight: '#2563EB',
  },
];

function formatStorageBytes(bytes: number, language: 'pt' | 'en'): string {
  const safe = Math.max(0, bytes);
  if (safe === 0) return '0 MB';
  const locale = language === 'pt' ? 'pt-BR' : 'en-US';
  if (safe < 1024 * 1024) {
    const kb = Math.max(1, Math.round(safe / 1024));
    return `${kb.toLocaleString(locale)} KB`;
  }
  if (safe < 1024 * 1024 * 1024) {
    const mb = safe / (1024 * 1024);
    return `${mb.toLocaleString(locale, {
      minimumFractionDigits: mb < 10 ? 1 : 0,
      maximumFractionDigits: 1,
    })} MB`;
  }
  const gb = safe / (1024 * 1024 * 1024);
  return `${gb.toLocaleString(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} GB`;
}

export const SettingsView: React.FC<SettingsViewProps> = React.memo(
  ({
    t,
    settings,
    billing,
    onUpdate,
    onResetDefaults,
    onClearStorage,
    onOpenPromoSite,
    onOpenUnlock,
    onRestorePurchase,
  }) => {
    const isOnline = useOnlineStatus();
    const { needRefresh } = usePWAUpdate();

    const [storageUsage, setStorageUsage] = useState<StoredAudioUsageStats>({
      importedCount: 0,
      importedBytes: 0,
    });
    const [loadingStorage, setLoadingStorage] = useState(true);
    const [confirmClearOpen, setConfirmClearOpen] = useState(false);
    const [isClearingStorage, setIsClearingStorage] = useState(false);
    const [clearSuccessNotice, setClearSuccessNotice] = useState(false);
    const [copiedPromoLink, setCopiedPromoLink] = useState(false);

    // Hidden developer distribution states (only mounted when ENABLE_DEV_SETTINGS_TOOLS is true)
    const [copiedLink, setCopiedLink] = useState(false);
    const [savedDistUrl, setSavedDistUrl] = useState<string>(() =>
      ENABLE_DEV_SETTINGS_TOOLS ? loadSavedDistributionUrl() : ''
    );
    const [distInput, setDistInput] = useState<string>(() =>
      ENABLE_DEV_SETTINGS_TOOLS ? loadSavedDistributionUrl() : ''
    );
    const [editingLink, setEditingLink] = useState(false);
    const [showAndroidGuide, setShowAndroidGuide] = useState(false);
    const [linkError, setLinkError] = useState<string | null>(null);

    const copiedTimerRef = useRef<number | null>(null);
    const copiedPromoTimerRef = useRef<number | null>(null);
    const clearSuccessTimerRef = useRef<number | null>(null);

    const distributionLinks = useMemo(
      () => resolveAppDistributionLinks(savedDistUrl),
      [savedDistUrl]
    );
    const directInstallerUrl = distributionLinks.androidInstallUrl;
    const promoSiteUrl = distributionLinks.promoSiteUrl;
    const isNativeShell = isRunningInsideNativeShell();
    const { activeTheme, activePalette } = resolveThemeAndPalette(settings);

    const paletteLabels: Record<AppColorPalette, string> = {
      amber: t.settings.paletteAmber,
      crimson: t.settings.paletteCrimson,
      mint: t.settings.paletteMint,
      cobalt: t.settings.paletteCobalt,
    };

    const refreshStorageStats = useCallback(async () => {
      setLoadingStorage(true);
      const stats = await getStoredAudioUsageStats();
      setStorageUsage(stats);
      setLoadingStorage(false);
    }, []);

    useEffect(() => {
      void refreshStorageStats();
    }, [refreshStorageStats]);

    useEffect(() => {
      return () => {
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
        }
        if (copiedPromoTimerRef.current !== null) {
          window.clearTimeout(copiedPromoTimerRef.current);
        }
        if (clearSuccessTimerRef.current !== null) {
          window.clearTimeout(clearSuccessTimerRef.current);
        }
      };
    }, []);

    const handleCopyPromoSiteUrl = async () => {
      if (!promoSiteUrl) return;
      await copyTextReliable(promoSiteUrl);
      if (copiedPromoTimerRef.current !== null) {
        window.clearTimeout(copiedPromoTimerRef.current);
      }
      setCopiedPromoLink(true);
      copiedPromoTimerRef.current = window.setTimeout(() => {
        setCopiedPromoLink(false);
        copiedPromoTimerRef.current = null;
      }, 3500);
    };

    const handleConfirmClearStorage = async () => {
      if (isClearingStorage || !onClearStorage) return;
      setIsClearingStorage(true);
      try {
        await onClearStorage();
        await refreshStorageStats();
        setConfirmClearOpen(false);
        setClearSuccessNotice(true);
        if (clearSuccessTimerRef.current !== null) {
          window.clearTimeout(clearSuccessTimerRef.current);
        }
        clearSuccessTimerRef.current = window.setTimeout(() => {
          setClearSuccessNotice(false);
          clearSuccessTimerRef.current = null;
        }, 4000);
      } finally {
        setIsClearingStorage(false);
      }
    };

    const formattedUsageSize = formatStorageBytes(storageUsage.importedBytes, settings.language);
    const savedTracksSummary =
      storageUsage.importedCount === 0
        ? t.settings.savedTracksZero
        : storageUsage.importedCount === 1
          ? t.settings.savedTracksOne
          : t.settings.savedTracksMany.replace('{count}', String(storageUsage.importedCount));

    const offlineStatusMessage = isNativeShell
      ? t.settings.offlineReadyNative
      : isOnline
        ? t.settings.offlineReadyConnected
        : t.settings.offlineReadyOffline;

    // Developer-only link handlers (used strictly if ENABLE_DEV_SETTINGS_TOOLS is enabled)
    const showCopiedState = () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      setCopiedLink(true);
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedLink(false);
        copiedTimerRef.current = null;
      }, 5000);
    };

    const handleCopyOnly = async () => {
      if (!directInstallerUrl) return;
      await copyTextReliable(directInstallerUrl);
      showCopiedState();
    };

    const handleSendDirectInstallerLink = async () => {
      if (!directInstallerUrl) return;
      const didCopy = await copyTextReliable(directInstallerUrl);
      if (didCopy) showCopiedState();
      if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        try {
          await navigator.share({ title: t.pwa.shareAppTitle, url: directInstallerUrl });
          return;
        } catch (err) {
          if ((err as { name?: string })?.name === 'AbortError') return;
        }
      }
      showCopiedState();
    };

    const handleSaveDirectLink = (e: React.FormEvent) => {
      e.preventDefault();
      setLinkError(null);
      const trimmed = distInput.trim();
      if (!trimmed) {
        saveDistributionUrl('');
        setSavedDistUrl('');
        setDistInput('');
        setEditingLink(false);
        return;
      }
      if (isAiStudioUrl(trimmed)) {
        setLinkError(t.pwa.directLinkAiStudioError);
        return;
      }
      const normalized = normalizeExternalUrl(trimmed);
      if (!normalized) {
        setLinkError(t.pwa.directLinkInvalidError);
        return;
      }
      const result = saveDistributionUrl(normalized);
      setSavedDistUrl(result.savedUrl);
      setDistInput(result.savedUrl);
      setEditingLink(false);
    };

    const renderDevDistributionTools = () => {
      if (!ENABLE_DEV_SETTINGS_TOOLS) return null;
      const runtimePlatform = getRuntimePlatformLabel();
      const showLinkForm = editingLink || !directInstallerUrl;
      const directShareBlock = (
        <div className="flex flex-col gap-2.5">
          {directInstallerUrl && !editingLink && (
            <>
              <button
                type="button"
                onClick={handleSendDirectInstallerLink}
                className="min-h-[44px] w-full px-4 rounded-xl bg-amber-500 hover:bg-amber-400 text-[var(--accent-fg)] text-sm font-bold flex items-center justify-center gap-2 cursor-pointer"
              >
                {copiedLink ? <Check className="w-4 h-4 shrink-0" /> : <Send className="w-4 h-4 shrink-0" />}
                <span>{copiedLink ? t.pwa.shareAppCopied : t.pwa.shareButton}</span>
              </button>
              <div className="rounded-lg bg-[var(--surface-base)] border border-[var(--surface-border-subtle)] px-3 py-2 flex items-center justify-between gap-2">
                <input
                  type="text"
                  readOnly
                  value={directInstallerUrl}
                  onClick={(e) => e.currentTarget.select()}
                  className="flex-1 min-w-0 bg-transparent text-[11px] font-mono text-amber-700 dark:text-amber-300 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleCopyOnly}
                  aria-label={t.pwa.copyLinkLabel}
                  className="p-1.5 rounded-md bg-white dark:bg-[var(--surface-control)] border border-[var(--surface-border)] text-slate-600 dark:text-zinc-300 cursor-pointer shrink-0"
                >
                  {copiedLink ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                </button>
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-zinc-400">
                <span>{distributionLinks.isDirectApkLink ? t.pwa.directApkBadge : t.pwa.shareAppTitle}</span>
                <button
                  type="button"
                  onClick={() => {
                    setDistInput(savedDistUrl || distributionLinks.configuredSourceUrl);
                    setLinkError(null);
                    setEditingLink(true);
                  }}
                  className="inline-flex items-center gap-1 font-semibold text-amber-700 dark:text-amber-400 hover:underline cursor-pointer"
                >
                  <Link2 className="w-3 h-3" />
                  <span>{t.pwa.directLinkEdit}</span>
                </button>
              </div>
            </>
          )}
          {showLinkForm && (
            <form
              onSubmit={handleSaveDirectLink}
              className="rounded-xl bg-[var(--surface-base)] border border-[var(--surface-border-subtle)] p-3.5 flex flex-col gap-2.5"
            >
              <p className="text-xs text-slate-700 dark:text-zinc-300 leading-relaxed">
                {t.pwa.directLinkSetupHint}
              </p>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  inputMode="url"
                  value={distInput}
                  onChange={(e) => {
                    setDistInput(e.target.value);
                    if (linkError) setLinkError(null);
                  }}
                  placeholder={t.pwa.directLinkPlaceholder}
                  className="flex-1 min-w-0 h-10 px-3 rounded-lg bg-[var(--surface-card)] border border-[var(--surface-border)] focus:border-amber-500 focus:outline-none text-xs font-mono text-slate-900 dark:text-zinc-100"
                />
                <div className="flex gap-2 shrink-0">
                  <button
                    type="submit"
                    className="h-10 px-3.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-[var(--accent-fg)] text-xs font-bold cursor-pointer"
                  >
                    {t.pwa.directLinkSave}
                  </button>
                  {editingLink && directInstallerUrl && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingLink(false);
                        setLinkError(null);
                      }}
                      className="h-10 px-3 rounded-lg bg-[var(--surface-control)] border border-[var(--surface-border)] text-xs font-semibold text-slate-700 dark:text-zinc-300 cursor-pointer"
                    >
                      {t.pwa.directLinkCancel}
                    </button>
                  )}
                </div>
              </div>
              {linkError && <p className="text-xs text-rose-600 dark:text-rose-400">{linkError}</p>}
              <p className="text-[11px] text-slate-500 dark:text-zinc-400 leading-relaxed">
                {t.pwa.directLinkGithubHint}
              </p>
            </form>
          )}
        </div>
      );

      return (
        <section className="bg-[var(--surface-card)] border border-[var(--surface-border-subtle)] rounded-xl p-4 sm:p-5 flex flex-col gap-3 shadow-xs dark:shadow-none">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
              {t.pwa.sectionTitle}
            </h3>
            <span className="text-[11px] font-mono text-slate-500 dark:text-zinc-400">
              {runtimePlatform}
            </span>
          </div>
          <PWAInstallButton t={t} showManualGuide compact label={t.pwa.directInstallNow} />
          {directInstallerUrl && distributionLinks.isDirectApkLink ? (
            <a
              href={directInstallerUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="min-h-[44px] w-full px-4 rounded-xl bg-amber-500 hover:bg-amber-400 text-[var(--accent-fg)] text-xs sm:text-sm font-bold flex items-center justify-center gap-2"
            >
              <Download className="w-4 h-4 shrink-0" />
              <span>{t.pwa.downloadAndroidApkButton}</span>
              <ExternalLink className="w-3.5 h-3.5 shrink-0" />
            </a>
          ) : (
            <button
              type="button"
              onClick={() => setShowAndroidGuide((v) => !v)}
              className="min-h-[44px] w-full px-4 rounded-xl bg-amber-500 hover:bg-amber-400 text-[var(--accent-fg)] text-xs sm:text-sm font-bold flex items-center justify-center gap-2 cursor-pointer"
            >
              <Download className="w-4 h-4 shrink-0" />
              <span>{t.pwa.downloadAndroidApkButton}</span>
            </button>
          )}
          {showAndroidGuide && (!directInstallerUrl || !distributionLinks.isDirectApkLink) && (
            <div className="rounded-xl bg-[var(--surface-base)] border border-amber-500/35 p-3.5 flex flex-col gap-1.5 text-xs text-slate-700 dark:text-zinc-300 leading-relaxed">
              <p className="font-semibold text-amber-800 dark:text-amber-300">
                {t.pwa.downloadAndroidGuideTitle}
              </p>
              <p>{t.pwa.downloadAndroidGuideStep1}</p>
              <p>{t.pwa.downloadAndroidGuideStep2}</p>
              <p>{t.pwa.downloadAndroidGuideStep3}</p>
            </div>
          )}
          {directShareBlock}
        </section>
      );
    };

    return (
      <div className="flex flex-col gap-4 sm:gap-5 max-w-2xl mx-auto">
        {/* Page Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-display text-lg sm:text-xl font-bold text-slate-900 dark:text-zinc-100">
              {t.settings.title}
            </h2>
            <p className="text-xs sm:text-sm text-slate-600 dark:text-zinc-400 mt-0.5 leading-relaxed">
              {t.settings.subtitle}
            </p>
          </div>
          <button
            type="button"
            onClick={onResetDefaults}
            className="min-h-[40px] px-3.5 rounded-xl bg-[var(--surface-card)] border border-[var(--surface-border)] text-xs font-semibold text-slate-700 dark:text-zinc-300 hover:text-slate-900 dark:hover:text-zinc-100 hover:border-amber-500/50 flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors shadow-xs dark:shadow-none"
          >
            <RotateCcw className="w-3.5 h-3.5 shrink-0" />
            <span>{t.settings.resetAll}</span>
          </button>
        </div>

        {/* 1. Aparência */}
        <section className="bg-[var(--surface-card)] border border-[var(--surface-border-subtle)] rounded-xl p-4 sm:p-5 flex flex-col gap-4 shadow-xs dark:shadow-none">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-700 dark:text-amber-400 shrink-0">
              <Palette className="w-4 h-4" />
            </div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
              {t.settings.sectionAppearance}
            </h3>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-2">
              {t.settings.language}
            </label>
            <div className="grid grid-cols-2 gap-1.5 p-1 bg-[var(--surface-base)] rounded-lg border border-[var(--surface-border-subtle)]">
              {(['pt', 'en'] as const).map((lang) => (
                <button
                  key={lang}
                  type="button"
                  onClick={() => onUpdate({ language: lang })}
                  className={`min-h-[44px] px-3 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                    settings.language === lang
                      ? 'bg-white dark:bg-[var(--surface-control)] text-amber-700 dark:text-amber-400 shadow-xs dark:shadow-none'
                      : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
                  }`}
                >
                  {lang === 'pt' ? 'Português (BR)' : 'English'}
                </button>
              ))}
            </div>
          </div>

          <div className="pt-4 border-t border-[var(--surface-border-subtle)]">
            <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-2">
              {t.settings.theme}
            </label>
            <div className="grid grid-cols-2 gap-1.5 p-1 bg-[var(--surface-base)] rounded-lg border border-[var(--surface-border-subtle)]">
              <button
                type="button"
                onClick={() => onUpdate({ theme: 'dark' })}
                aria-label={t.settings.themeDark}
                aria-pressed={activeTheme === 'dark'}
                className={`min-h-[44px] px-3 rounded-md text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap ${
                  activeTheme === 'dark'
                    ? 'bg-white dark:bg-[var(--surface-control)] text-amber-700 dark:text-amber-400 shadow-xs dark:shadow-none'
                    : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
                }`}
              >
                <Moon className="w-4 h-4 shrink-0" />
                <span>{t.settings.themeDarkShort}</span>
              </button>
              <button
                type="button"
                onClick={() => onUpdate({ theme: 'light' })}
                aria-label={t.settings.themeLight}
                aria-pressed={activeTheme === 'light'}
                className={`min-h-[44px] px-3 rounded-md text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap ${
                  activeTheme === 'light'
                    ? 'bg-white dark:bg-[var(--surface-control)] text-amber-700 dark:text-amber-400 shadow-xs dark:shadow-none'
                    : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200'
                }`}
              >
                <Sun className="w-4 h-4 shrink-0" />
                <span>{t.settings.themeLightShort}</span>
              </button>
            </div>
          </div>

          <div className="pt-4 border-t border-[var(--surface-border-subtle)]">
            <label className="block text-xs font-medium text-slate-600 dark:text-zinc-400 mb-2.5">
              {t.settings.colorPalette}
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {PALETTE_SWATCHES.map((swatch) => {
                const isSelected = activePalette === swatch.id;
                const previewBg = activeTheme === 'dark' ? swatch.darkCard : swatch.lightBg;
                const previewAccent = activeTheme === 'dark' ? swatch.accentDark : swatch.accentLight;
                const previewSurface = activeTheme === 'dark' ? swatch.darkBg : '#FFFFFF';
                return (
                  <button
                    key={swatch.id}
                    type="button"
                    onClick={() => onUpdate({ colorPalette: swatch.id })}
                    aria-pressed={isSelected}
                    className={`min-h-[50px] px-3 py-2.5 rounded-xl border flex items-center justify-between gap-2 transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-[var(--surface-control)] border-amber-500 ring-1 ring-amber-500/40 text-slate-900 dark:text-zinc-100'
                        : 'bg-[var(--surface-base)] border-[var(--surface-border)] text-slate-700 dark:text-zinc-300 hover:border-amber-500/50'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className="w-6 h-6 rounded-lg border border-black/15 dark:border-white/15 flex items-center justify-center shrink-0 shadow-xs"
                        style={{ backgroundColor: previewBg }}
                        aria-hidden="true"
                      >
                        <span
                          className="w-3 h-3 rounded-full"
                          style={{
                            backgroundColor: previewAccent,
                            boxShadow: `0 0 0 2px ${previewSurface}`,
                          }}
                        />
                      </span>
                      <span className="text-xs font-semibold truncate">{paletteLabels[swatch.id]}</span>
                    </div>
                    {isSelected && (
                      <Check className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400 shrink-0" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        {/* 2. Áudio */}
        <section className="bg-[var(--surface-card)] border border-[var(--surface-border-subtle)] rounded-xl p-4 sm:p-5 flex flex-col gap-2.5 shadow-xs dark:shadow-none">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-700 dark:text-amber-400 shrink-0">
              <Volume2 className="w-4 h-4" />
            </div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
              {t.settings.sectionAudio}
            </h3>
          </div>
          <p className="text-xs sm:text-sm text-slate-600 dark:text-zinc-400 leading-relaxed">
            {t.settings.audioLiveNote}
          </p>
        </section>

        {/* 3. Uso offline e armazenamento */}
        <section className="bg-[var(--surface-card)] border border-[var(--surface-border-subtle)] rounded-xl p-4 sm:p-5 flex flex-col gap-4 shadow-xs dark:shadow-none">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-700 dark:text-amber-400 shrink-0">
              <HardDrive className="w-4 h-4" />
            </div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
              {t.settings.sectionStorage}
            </h3>
          </div>

          <div className="divide-y divide-[var(--surface-border-subtle)]">
            <div className="pb-3.5 flex items-start gap-3">
              <div className="mt-0.5 text-slate-500 dark:text-zinc-400 shrink-0">
                {isOnline || isNativeShell ? (
                  <Wifi className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <WifiOff className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-slate-500 dark:text-zinc-400">
                  {t.settings.offlineStatusLabel}
                </p>
                <p className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-zinc-100 mt-0.5 leading-snug">
                  {offlineStatusMessage}
                </p>
              </div>
            </div>

            <div className="pt-3.5 flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-medium text-slate-500 dark:text-zinc-400">
                  {t.settings.savedMusicUsageLabel}
                </p>
                <p className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-zinc-100 mt-0.5">
                  {loadingStorage ? '...' : savedTracksSummary}
                </p>
                {!loadingStorage && storageUsage.importedCount === 0 && (
                  <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                    {t.settings.demoIncludedNote}
                  </p>
                )}
              </div>
              <span className="font-mono tabular-nums text-sm sm:text-base font-bold text-slate-900 dark:text-zinc-100 shrink-0">
                {loadingStorage ? '--' : formattedUsageSize}
              </span>
            </div>
          </div>

          {clearSuccessNotice && (
            <div className="flex items-center gap-2 text-xs font-semibold text-emerald-700 dark:text-emerald-400 pt-1">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{t.settings.clearStorageSuccess}</span>
            </div>
          )}

          {onClearStorage && (
            <button
              type="button"
              onClick={() => setConfirmClearOpen(true)}
              className="min-h-[44px] w-full px-4 rounded-xl bg-[var(--surface-control)] border border-[var(--surface-border)] hover:border-rose-500/60 text-xs sm:text-sm font-semibold text-slate-800 dark:text-zinc-200 hover:text-rose-600 dark:hover:text-rose-400 flex items-center justify-center gap-2 cursor-pointer transition-colors"
            >
              <Trash2 className="w-4 h-4 shrink-0" />
              <span>{t.settings.clearStorageButton}</span>
            </button>
          )}
        </section>

        {/* 4. Atualizações */}
        <section className="bg-[var(--surface-card)] border border-[var(--surface-border-subtle)] rounded-xl p-4 sm:p-5 flex flex-col gap-3 shadow-xs dark:shadow-none">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-700 dark:text-amber-400 shrink-0">
              <RefreshCw className="w-4 h-4" />
            </div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
              {t.settings.sectionUpdates}
            </h3>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-zinc-400">
            <span>{t.settings.currentVersionLabel}:</span>
            <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-zinc-100">
              {APP_VERSION}
            </span>
            {!isNativeShell && (
              <>
                <span aria-hidden="true">·</span>
                <span
                  className={
                    needRefresh
                      ? 'font-semibold text-emerald-700 dark:text-emerald-400'
                      : 'text-slate-600 dark:text-zinc-400'
                  }
                >
                  {needRefresh ? t.pwa.statusUpdateAvailable : t.pwa.statusLatest}
                </span>
              </>
            )}
          </div>

          {isNativeShell ? (
            <p className="text-xs text-slate-600 dark:text-zinc-400 leading-relaxed">
              {t.settings.nativeUpdateNote}
            </p>
          ) : (
            <PWAUpdateButton t={t} />
          )}
        </section>

        {/* Licença do aplicativo */}
        {billing && !billing.isDesktopExempt && (
          <section className="bg-[var(--surface-card)] border border-[var(--surface-border-subtle)] rounded-xl p-4 sm:p-5 flex flex-col gap-3.5 shadow-xs dark:shadow-none">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-700 dark:text-amber-400 shrink-0">
                <Crown className="w-4 h-4" />
              </div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                {t.freemium.settingsLicenseSection}
              </h3>
            </div>

            {billing.isUnlocked ? (
              <div className="flex items-start gap-2.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <p className="text-xs sm:text-sm font-semibold text-emerald-700 dark:text-emerald-300">
                    {t.freemium.unlockedBadgeTitle}
                  </p>
                  <p className="text-xs text-slate-600 dark:text-zinc-400 mt-0.5 leading-relaxed">
                    {t.freemium.unlockedSubtitle}
                  </p>
                </div>
              </div>
            ) : (
              <>
                <div>
                  <p className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-zinc-100">
                    {billing.trialRemaining > 0
                      ? t.freemium.settingsTrialTitle
                      : t.freemium.settingsTrialEndedTitle}
                  </p>
                  <p className="text-xs text-slate-600 dark:text-zinc-400 mt-1 leading-relaxed tabular-nums">
                    {t.freemium.settingsTrialDetail
                      .replace('{used}', String(Math.min(billing.trialUsedCount, billing.trialLimit)))
                      .replace('{total}', String(billing.trialLimit))}
                  </p>
                </div>

                {billing.statusCode && billing.statusCode !== 'product_loaded' && (
                  <p className="text-xs text-slate-600 dark:text-zinc-300 leading-relaxed">
                    {billing.statusCode === 'restored'
                      ? t.freemium.statusRestored
                      : billing.statusCode === 'not_found'
                        ? t.freemium.statusNotFound
                        : billing.statusCode === 'pending'
                          ? t.freemium.statusPending
                          : billing.statusCode === 'connection_error'
                            ? t.freemium.statusConnectionError
                            : billing.statusCode === 'billing_unavailable'
                              ? t.freemium.statusBillingUnavailable
                              : billing.statusCode === 'canceled'
                                ? t.freemium.statusCanceled
                                : t.freemium.statusError}
                  </p>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {onOpenUnlock && (
                    <button
                      type="button"
                      onClick={onOpenUnlock}
                      className="min-h-[44px] px-4 rounded-xl bg-amber-500 hover:bg-amber-400 text-[var(--accent-fg)] text-xs sm:text-sm font-bold flex items-center justify-center gap-2 cursor-pointer transition-colors"
                    >
                      <Crown className="w-4 h-4 shrink-0" />
                      <span className="truncate">
                        {billing.formattedPrice
                          ? t.freemium.buyWithPriceButton.replace('{price}', billing.formattedPrice)
                          : t.freemium.settingsOpenUnlockButton}
                      </span>
                    </button>
                  )}
                  {onRestorePurchase && (
                    <button
                      type="button"
                      onClick={onRestorePurchase}
                      disabled={billing.isProcessingAction}
                      className="min-h-[44px] px-4 rounded-xl bg-[var(--surface-control)] border border-[var(--surface-border)] hover:border-amber-500/60 disabled:opacity-50 text-xs sm:text-sm font-semibold text-slate-800 dark:text-zinc-200 flex items-center justify-center gap-2 cursor-pointer transition-colors"
                    >
                      {billing.isProcessingAction ? (
                        <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                      ) : (
                        <RotateCcw className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
                      )}
                      <span>{t.freemium.restoreButton}</span>
                    </button>
                  )}
                </div>
              </>
            )}
          </section>
        )}

        {/* 5. Sobre */}
        <section className="bg-[var(--surface-card)] border border-[var(--surface-border-subtle)] rounded-xl p-4 sm:p-5 flex flex-col gap-3.5 shadow-xs dark:shadow-none">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-700 dark:text-amber-400 shrink-0">
              <Info className="w-4 h-4" />
            </div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
              {t.settings.sectionAbout}
            </h3>
          </div>

          <div className="flex items-center gap-3 min-w-0">
            <img
              src="/icon-192-v12.png"
              alt={t.appName}
              width={44}
              height={44}
              decoding="async"
              className="w-11 h-11 rounded-xl border border-black/15 dark:border-white/15 bg-black shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-display text-sm sm:text-base font-bold text-slate-900 dark:text-zinc-100">
                  {t.appName}
                </p>
                <span aria-hidden="true" className="text-slate-400 dark:text-zinc-500 text-xs">
                  ·
                </span>
                <span className="font-mono tabular-nums text-xs font-medium text-slate-600 dark:text-zinc-400">
                  {APP_VERSION}
                </span>
              </div>
              <p className="text-xs text-slate-600 dark:text-zinc-400 mt-0.5 leading-relaxed">
                {t.settings.aboutDescription}
              </p>
            </div>
          </div>

          {onOpenPromoSite && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={onOpenPromoSite}
                className={`min-h-[44px] px-3.5 rounded-xl bg-[var(--surface-control)] border border-[var(--surface-border)] hover:border-amber-500/60 text-xs sm:text-sm font-semibold text-slate-900 dark:text-zinc-100 flex items-center justify-center gap-2 cursor-pointer transition-colors ${
                  promoSiteUrl ? '' : 'sm:col-span-2'
                }`}
              >
                <Globe className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <span>{t.pwa.promoSiteButton}</span>
              </button>
              {promoSiteUrl && (
                <button
                  type="button"
                  onClick={handleCopyPromoSiteUrl}
                  className="min-h-[44px] px-3.5 rounded-xl bg-[var(--surface-control)] border border-[var(--surface-border)] hover:border-amber-500/60 text-xs sm:text-sm font-semibold text-slate-900 dark:text-zinc-100 flex items-center justify-center gap-2 cursor-pointer transition-colors"
                >
                  {copiedPromoLink ? (
                    <Check className="w-4 h-4 shrink-0 text-emerald-500" />
                  ) : (
                    <Copy className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  )}
                  <span>{copiedPromoLink ? t.pwa.promoSiteCopied : t.pwa.promoSiteCopy}</span>
                </button>
              )}
            </div>
          )}

          <div className="pt-3.5 border-t border-[var(--surface-border-subtle)] flex items-start gap-3">
            <div className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5">
              <ShieldCheck className="w-4 h-4" />
            </div>
            <div className="min-w-0 flex-1">
              <h4 className="text-xs font-semibold text-slate-900 dark:text-zinc-100">
                {t.settings.privacyPolicyLabel}
              </h4>
              <p className="text-[11px] sm:text-xs text-slate-600 dark:text-zinc-400 mt-1 leading-relaxed">
                {t.settings.privacySummary}
              </p>
              {!isNativeShell && (
                <a
                  href="/privacy.html"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 mt-1.5 text-xs font-semibold text-amber-700 dark:text-amber-400 hover:underline"
                >
                  <span>{t.settings.privacyPolicyLabel}</span>
                  <ExternalLink className="w-3 h-3 shrink-0" />
                </a>
              )}
            </div>
          </div>
        </section>

        {/* 6. Suporte */}
        <section className="bg-[var(--surface-card)] border border-[var(--surface-border-subtle)] rounded-xl p-4 sm:p-5 flex flex-col gap-3 shadow-xs dark:shadow-none">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-700 dark:text-amber-400 shrink-0">
              <LifeBuoy className="w-4 h-4" />
            </div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
              {t.settings.sectionSupport}
            </h3>
          </div>

          <p className="text-xs sm:text-sm text-slate-600 dark:text-zinc-400 leading-relaxed">
            {onOpenPromoSite ? t.settings.supportSiteDesc : t.settings.supportOfflineDesc}
          </p>

          {onOpenPromoSite && (
            <button
              type="button"
              onClick={onOpenPromoSite}
              className="min-h-[44px] w-full px-4 rounded-xl bg-[var(--surface-control)] border border-[var(--surface-border)] hover:border-amber-500/60 text-xs sm:text-sm font-semibold text-slate-900 dark:text-zinc-100 flex items-center justify-center gap-2 cursor-pointer transition-colors"
            >
              <LifeBuoy className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>{t.settings.supportOpenSiteButton}</span>
            </button>
          )}
        </section>

        {/* Hidden developer-only section (off by default) */}
        {renderDevDistributionTools()}

        {/* Clear Storage Confirmation Modal */}
        {confirmClearOpen && (
          <div
            className="fixed inset-0 z-50 bg-slate-950/55 dark:bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
            role="dialog"
            aria-modal="true"
            aria-label={t.settings.clearConfirmTitle}
            onClick={() => {
              if (!isClearingStorage) setConfirmClearOpen(false);
            }}
          >
            <div
              className="w-full max-w-sm bg-[var(--surface-card)] border border-[var(--surface-border-subtle)] rounded-2xl p-5 flex flex-col gap-4 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-rose-500/15 border border-rose-500/30 flex items-center justify-center text-rose-600 dark:text-rose-400 shrink-0">
                    <Trash2 className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="font-display text-base font-bold text-slate-900 dark:text-zinc-100">
                      {t.settings.clearConfirmTitle}
                    </h3>
                    <p className="text-xs sm:text-sm text-slate-600 dark:text-zinc-300 mt-1 leading-relaxed">
                      {t.settings.clearConfirmDesc}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={isClearingStorage}
                  onClick={() => setConfirmClearOpen(false)}
                  aria-label={t.settings.clearConfirmCancel}
                  className="w-8 h-8 rounded-lg bg-[var(--surface-control)] border border-[var(--surface-border)] flex items-center justify-center text-slate-500 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200 cursor-pointer shrink-0 disabled:opacity-40"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <ul className="flex flex-col gap-2 rounded-xl bg-[var(--surface-base)] border border-[var(--surface-border-subtle)] p-3.5 text-xs text-slate-700 dark:text-zinc-300 leading-relaxed">
                <li className="flex items-start gap-2">
                  <span className="text-rose-600 dark:text-rose-400 font-bold shrink-0">•</span>
                  <span>
                    {storageUsage.importedCount > 0
                      ? t.settings.clearConfirmItemTracks
                          .replace('{count}', String(storageUsage.importedCount))
                          .replace('{size}', formattedUsageSize)
                      : t.settings.clearConfirmItemTracksEmpty}
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-rose-600 dark:text-rose-400 font-bold shrink-0">•</span>
                  <span>{t.settings.clearConfirmItemPlaylists}</span>
                </li>
                <li className="flex items-start gap-2">
                  <span className="text-rose-600 dark:text-rose-400 font-bold shrink-0">•</span>
                  <span>{t.settings.clearConfirmItemCache}</span>
                </li>
              </ul>

              <p className="text-[11px] sm:text-xs text-slate-500 dark:text-zinc-400 leading-relaxed">
                {t.settings.clearConfirmKeepNote}
              </p>

              <div className="grid grid-cols-2 gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={isClearingStorage}
                  onClick={() => setConfirmClearOpen(false)}
                  className="min-h-[44px] px-4 rounded-xl bg-[var(--surface-control)] border border-[var(--surface-border)] text-xs sm:text-sm font-semibold text-slate-800 dark:text-zinc-200 hover:border-slate-400 dark:hover:border-zinc-500 cursor-pointer disabled:opacity-40"
                >
                  {t.settings.clearConfirmCancel}
                </button>
                <button
                  type="button"
                  disabled={isClearingStorage}
                  onClick={() => void handleConfirmClearStorage()}
                  className="min-h-[44px] px-4 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs sm:text-sm font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                >
                  {isClearingStorage && <Loader2 className="w-4 h-4 shrink-0 animate-spin" />}
                  <span>
                    {isClearingStorage ? t.settings.clearingStorage : t.settings.clearConfirmAction}
                  </span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }
);
