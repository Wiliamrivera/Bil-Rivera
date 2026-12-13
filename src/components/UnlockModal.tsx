import React, { useEffect } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Crown,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { BillingStatusCode, FreemiumBillingState } from '../hooks/useFreemiumBilling';
import { TranslationDict } from '../i18n/translations';

interface UnlockModalProps {
  open: boolean;
  t: TranslationDict;
  billing: FreemiumBillingState;
  onBuy: () => void;
  onRestore: () => void;
  onRefreshPrice: () => void;
  onClose: () => void;
}

function getStatusBanner(
  statusCode: BillingStatusCode,
  t: TranslationDict
): { message: string; tone: 'success' | 'warning' | 'error' | 'neutral' } | null {
  switch (statusCode) {
    case 'purchased':
      return { message: t.freemium.statusPurchased, tone: 'success' };
    case 'restored':
      return { message: t.freemium.statusRestored, tone: 'success' };
    case 'pending':
      return { message: t.freemium.statusPending, tone: 'warning' };
    case 'canceled':
      return { message: t.freemium.statusCanceled, tone: 'neutral' };
    case 'already_owned':
      return { message: t.freemium.statusAlreadyOwned, tone: 'success' };
    case 'connection_error':
      return { message: t.freemium.statusConnectionError, tone: 'error' };
    case 'product_unavailable':
      return { message: t.freemium.statusProductUnavailable, tone: 'error' };
    case 'billing_unavailable':
      return { message: t.freemium.statusBillingUnavailable, tone: 'neutral' };
    case 'not_found':
      return { message: t.freemium.statusNotFound, tone: 'neutral' };
    case 'error':
      return { message: t.freemium.statusError, tone: 'error' };
    default:
      return null;
  }
}

export const UnlockModal: React.FC<UnlockModalProps> = React.memo(
  ({ open, t, billing, onBuy, onRestore, onRefreshPrice, onClose }) => {
    useEffect(() => {
      if (!open) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape' && !billing.isProcessingAction) {
          onClose();
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [open, billing.isProcessingAction, onClose]);

    if (!open) return null;

    const statusInfo = getStatusBanner(billing.statusCode, t);
    const hasPrice = Boolean(billing.formattedPrice);
    const primaryCtaLabel = billing.isProcessingAction
      ? t.freemium.processingButton
      : hasPrice
        ? t.freemium.buyWithPriceButton.replace('{price}', billing.formattedPrice)
        : t.freemium.buyNowButton;

    const benefits = [
      t.freemium.benefitUnlimited,
      t.freemium.benefitControls,
      t.freemium.benefitExport,
      t.freemium.benefitOffline,
    ];

    return (
      <div
        className="fixed inset-0 z-50 bg-slate-950/60 dark:bg-black/80 backdrop-blur-sm flex items-end sm:items-center justify-center p-2.5 sm:p-4 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
        role="dialog"
        aria-modal="true"
        aria-label={t.freemium.unlockTitle}
        onClick={() => {
          if (!billing.isProcessingAction) onClose();
        }}
      >
        <div
          className="w-full max-w-md max-h-[92dvh] overflow-y-auto bg-[var(--surface-card)] border border-[var(--surface-border-subtle)] rounded-2xl p-4 sm:p-6 flex flex-col gap-4 shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <img
                src="/icon-192-v12.png"
                alt={t.appName}
                width={44}
                height={44}
                decoding="async"
                className="w-11 h-11 rounded-xl border border-black/15 dark:border-white/15 bg-black shrink-0"
              />
              <div className="min-w-0">
                <h2 className="font-display text-base sm:text-lg font-bold text-slate-900 dark:text-zinc-100 leading-tight">
                  {t.freemium.unlockTitle}
                </h2>
                <p className="text-xs text-slate-600 dark:text-zinc-400 mt-0.5 leading-snug">
                  {t.freemium.unlockSubtitle}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={billing.isProcessingAction}
              aria-label={t.freemium.continueLaterButton}
              className="w-9 h-9 rounded-lg bg-[var(--surface-control)] border border-[var(--surface-border)] flex items-center justify-center text-slate-500 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-100 cursor-pointer shrink-0 disabled:opacity-40"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Trial or Unlocked Status Strip (Unboxed, clean typography) */}
          {billing.isUnlocked ? (
            <div className="rounded-xl bg-emerald-500/12 border border-emerald-500/35 px-3.5 py-3 flex items-start gap-2.5">
              <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <p className="text-xs sm:text-sm font-bold text-emerald-800 dark:text-emerald-300">
                  {t.freemium.unlockedBadgeTitle}
                </p>
                <p className="text-xs text-emerald-700/90 dark:text-emerald-300/80 mt-0.5 leading-relaxed">
                  {t.freemium.unlockedSubtitle}
                </p>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-zinc-400 px-0.5">
              <Crown className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span className="font-medium tabular-nums">
                {billing.trialRemaining > 0
                  ? t.freemium.trialRemainingShort
                      .replace('{remaining}', String(billing.trialRemaining))
                      .replace('{total}', String(billing.trialLimit))
                  : t.freemium.trialEndedShort.replace('{total}', String(billing.trialLimit))}
              </span>
            </div>
          )}

          {/* Benefits List */}
          <ul className="rounded-xl bg-[var(--surface-base)] border border-[var(--surface-border-subtle)] p-3.5 sm:p-4 flex flex-col gap-2.5">
            {benefits.map((benefit) => (
              <li key={benefit} className="flex items-start gap-2.5 text-xs sm:text-sm text-slate-800 dark:text-zinc-200 leading-snug">
                <span className="w-5 h-5 rounded-md bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-700 dark:text-amber-400 shrink-0 mt-0.5">
                  <Check className="w-3.5 h-3.5" />
                </span>
                <span>{benefit}</span>
              </li>
            ))}
          </ul>

          {/* Store Price Box (Always from Google Play Store ProductDetails, never hardcoded) */}
          {!billing.isUnlocked && (
            <div className="rounded-xl bg-[var(--surface-base)] border border-[var(--surface-border-subtle)] px-4 py-3 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-slate-900 dark:text-zinc-100">
                  {t.freemium.priceLabel}
                </p>
                <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5 leading-snug">
                  {billing.isLoadingPrice
                    ? t.freemium.priceLoading
                    : hasPrice
                      ? t.freemium.priceFromStoreHint
                      : t.freemium.priceUnavailableStore}
                </p>
              </div>
              {billing.isLoadingPrice ? (
                <Loader2 className="w-5 h-5 animate-spin text-amber-600 dark:text-amber-400 shrink-0" />
              ) : hasPrice ? (
                <span className="font-mono tabular-nums text-lg sm:text-xl font-bold text-amber-700 dark:text-amber-400 whitespace-nowrap shrink-0">
                  {billing.formattedPrice}
                </span>
              ) : billing.hasNativeStore ? (
                <button
                  type="button"
                  onClick={onRefreshPrice}
                  className="min-h-[36px] px-2.5 rounded-lg bg-[var(--surface-control)] border border-[var(--surface-border)] hover:border-amber-500/60 text-xs font-semibold text-slate-700 dark:text-zinc-200 flex items-center gap-1.5 shrink-0 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                  <span>{t.freemium.refreshPriceButton}</span>
                </button>
              ) : null}
            </div>
          )}

          {/* Store Action Status / Pending / Error Feedback */}
          {(statusInfo !== null || (billing.isPendingPurchase && !billing.isUnlocked)) && (
            <div
              className={`rounded-xl border px-3.5 py-2.5 flex items-start gap-2.5 text-xs leading-relaxed ${
                statusInfo?.tone === 'success'
                  ? 'bg-emerald-500/12 border-emerald-500/35 text-emerald-800 dark:text-emerald-200'
                  : statusInfo?.tone === 'warning' || billing.isPendingPurchase
                    ? 'bg-amber-500/12 border-amber-500/35 text-amber-800 dark:text-amber-200'
                    : statusInfo?.tone === 'error'
                      ? 'bg-rose-500/12 border-rose-500/35 text-rose-800 dark:text-rose-200'
                      : 'bg-[var(--surface-base)] border-[var(--surface-border)] text-slate-700 dark:text-zinc-300'
              }`}
            >
              {statusInfo?.tone === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
              ) : statusInfo?.tone === 'warning' || billing.isPendingPurchase ? (
                <Clock className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <span>{statusInfo?.message || t.freemium.statusPending}</span>
            </div>
          )}

          {/* Data Preservation Reassurance */}
          <div className="flex items-start gap-2 text-[11px] sm:text-xs text-slate-500 dark:text-zinc-400 leading-relaxed px-0.5">
            <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
            <span>{t.freemium.dataSafeNote}</span>
          </div>

          {/* Primary & Secondary Actions */}
          <div className="flex flex-col gap-2 pt-1">
            {!billing.isUnlocked ? (
              <>
                <button
                  type="button"
                  onClick={onBuy}
                  disabled={billing.isProcessingAction}
                  className="min-h-[48px] w-full px-4 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-65 text-[var(--accent-fg)] text-sm sm:text-base font-bold flex items-center justify-center gap-2 cursor-pointer active:scale-[0.98] transition-all shadow-sm dark:shadow-none"
                >
                  {billing.isProcessingAction ? (
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                  ) : (
                    <Crown className="w-4 h-4 shrink-0" />
                  )}
                  <span className="truncate">{primaryCtaLabel}</span>
                </button>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={onRestore}
                    disabled={billing.isProcessingAction}
                    className="min-h-[44px] px-3 rounded-xl bg-[var(--surface-control)] border border-[var(--surface-border)] hover:border-amber-500/60 disabled:opacity-50 text-xs sm:text-sm font-semibold text-slate-800 dark:text-zinc-200 flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                  >
                    <RotateCcw className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span className="truncate">{t.freemium.restoreButton}</span>
                  </button>

                  <button
                    type="button"
                    onClick={onClose}
                    disabled={billing.isProcessingAction}
                    className="min-h-[44px] px-3 rounded-xl bg-[var(--surface-control)] border border-[var(--surface-border)] hover:border-slate-400 dark:hover:border-zinc-500 disabled:opacity-50 text-xs sm:text-sm font-semibold text-slate-700 dark:text-zinc-300 flex items-center justify-center cursor-pointer transition-colors"
                  >
                    <span className="truncate">{t.freemium.continueLaterButton}</span>
                  </button>
                </div>
              </>
            ) : (
              <button
                type="button"
                onClick={onClose}
                className="min-h-[46px] w-full px-4 rounded-xl bg-amber-500 hover:bg-amber-400 text-[var(--accent-fg)] text-sm font-bold flex items-center justify-center cursor-pointer"
              >
                {t.pwa.close}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
);

UnlockModal.displayName = 'UnlockModal';
