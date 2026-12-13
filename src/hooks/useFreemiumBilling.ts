import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FREE_TRIAL_TRACK_LIMIT,
  FreemiumPersistedState,
  loadInitialFreemiumState,
  persistFreemiumState,
  reconcileFreemiumWithIndexedDb,
  UNLOCK_PRODUCT_ID,
} from '../storage/freemiumStorage';
import { PracticeTrack } from '../types/studio';
import {
  hasNativeBillingBridge,
  launchNativeUnlockPurchase,
  NativeBillingStatePayload,
  readNativeBillingState,
  refreshNativeBillingState,
  restoreNativeUnlockPurchase,
} from '../utils/nativeBridge';
import { isNativeDesktopShell } from '../utils/platform';

export type BillingStatusCode =
  | ''
  | 'purchased'
  | 'restored'
  | 'pending'
  | 'canceled'
  | 'already_owned'
  | 'product_unavailable'
  | 'connection_error'
  | 'billing_unavailable'
  | 'not_found'
  | 'product_loaded'
  | 'error';

export interface FreemiumBillingState {
  productId: string;
  isUnlocked: boolean;
  isDesktopExempt: boolean;
  hasNativeStore: boolean;
  hasPreUpdateProtectedLibrary: boolean;
  legacyProtectedTrackIds: Set<string>;
  trialLimit: number;
  trialUsedCount: number;
  trialRemaining: number;
  isTrialExhausted: boolean;
  isPostTrialLocked: boolean;
  pendingUnlockAfterPlayback: boolean;
  unlockModalOpen: boolean;
  productAvailable: boolean;
  formattedPrice: string;
  priceCurrencyCode: string;
  isPendingPurchase: boolean;
  isProcessingAction: boolean;
  isLoadingPrice: boolean;
  statusCode: BillingStatusCode;
}

interface UseFreemiumBillingOptions {
  initialTracks: PracticeTrack[];
  bootSplashDone: boolean;
  isPlaying: boolean;
}

export function useFreemiumBilling({
  initialTracks,
  bootSplashDone,
  isPlaying,
}: UseFreemiumBillingOptions) {
  const isDesktopExempt = useMemo(() => isNativeDesktopShell(), []);
  const [persisted, setPersisted] = useState<FreemiumPersistedState>(() =>
    loadInitialFreemiumState(initialTracks)
  );
  const [nativeBilling, setNativeBilling] = useState<NativeBillingStatePayload | null>(() =>
    readNativeBillingState()
  );
  const [unlockModalOpen, setUnlockModalOpen] = useState(false);
  const [pendingUnlockAfterPlayback, setPendingUnlockAfterPlayback] = useState(false);
  const [isProcessingAction, setIsProcessingAction] = useState(false);
  const [isLoadingPrice, setIsLoadingPrice] = useState(false);
  const [statusCode, setStatusCode] = useState<BillingStatusCode>('');

  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const persistedRef = useRef(persisted);
  persistedRef.current = persisted;
  const launchPromptShownRef = useRef(false);
  const actionTimeoutRef = useRef<number | null>(null);

  const hasNativeStore = Boolean(nativeBilling?.supported || hasNativeBillingBridge());
  const isUnlocked = Boolean(isDesktopExempt || nativeBilling?.unlocked);

  const legacyProtectedSet = useMemo(
    () => new Set(persisted.legacyProtectedTrackIds),
    [persisted.legacyProtectedTrackIds]
  );
  const hasPreUpdateProtectedLibrary = persisted.legacyProtectedTrackIds.length > 0;

  const trialRemaining = Math.max(0, FREE_TRIAL_TRACK_LIMIT - persisted.trialUsedCount);
  const isTrialExhausted = !isUnlocked && persisted.trialUsedCount >= FREE_TRIAL_TRACK_LIMIT;
  const isPostTrialLocked = Boolean(!isUnlocked && isTrialExhausted && persisted.trialLockEngaged);

  // Reconcile IndexedDB mirror with localStorage/native count on mount
  useEffect(() => {
    let active = true;
    void reconcileFreemiumWithIndexedDb(persistedRef.current).then((merged) => {
      if (!active) return;
      setPersisted(merged);
    });
    return () => {
      active = false;
    };
  }, []);

  // Refresh Play Billing state from native bridge on startup & subscribe to updates
  useEffect(() => {
    const initialNative = readNativeBillingState();
    if (initialNative) {
      setNativeBilling(initialNative);
      if (initialNative.trialImportedCount > persistedRef.current.trialUsedCount) {
        const updated = persistFreemiumState({
          ...persistedRef.current,
          trialUsedCount: initialNative.trialImportedCount,
        });
        setPersisted(updated);
      }
      if (!initialNative.formattedPrice && initialNative.supported) {
        setIsLoadingPrice(true);
      }
    }

    if (hasNativeBillingBridge()) {
      refreshNativeBillingState();
    }

    const onBillingUpdate = (ev: Event) => {
      const detail = (ev as CustomEvent<NativeBillingStatePayload>).detail;
      if (!detail || typeof detail !== 'object') return;
      setNativeBilling(detail);
      setIsProcessingAction(false);
      setIsLoadingPrice(false);
      if (actionTimeoutRef.current !== null) {
        window.clearTimeout(actionTimeoutRef.current);
        actionTimeoutRef.current = null;
      }

      const nextStatus = (detail.statusCode || '') as BillingStatusCode;
      if (nextStatus && nextStatus !== 'product_loaded') {
        setStatusCode(nextStatus);
      } else if (detail.unlocked && detail.action === 'purchase') {
        setStatusCode('purchased');
      } else if (detail.unlocked && detail.action === 'restore') {
        setStatusCode('restored');
      }

      if (detail.unlocked) {
        setPendingUnlockAfterPlayback(false);
      }

      if (detail.trialImportedCount > persistedRef.current.trialUsedCount) {
        const updated = persistFreemiumState({
          ...persistedRef.current,
          trialUsedCount: detail.trialImportedCount,
        });
        setPersisted(updated);
      }
    };

    window.addEventListener('rivera-billing-update', onBillingUpdate);
    return () => {
      window.removeEventListener('rivera-billing-update', onBillingUpdate);
      if (actionTimeoutRef.current !== null) {
        window.clearTimeout(actionTimeoutRef.current);
      }
    };
  }, []);

  // Show Unlock screen on app launch if trial already ended in a previous session
  // (never locking out pre-update grandfathered libraries that already had >= 5 songs, and never while audio is playing)
  useEffect(() => {
    if (!bootSplashDone || launchPromptShownRef.current || isUnlocked) return;
    if (
      persisted.trialUsedCount >= FREE_TRIAL_TRACK_LIMIT &&
      persisted.legacyProtectedTrackIds.length < FREE_TRIAL_TRACK_LIMIT
    ) {
      launchPromptShownRef.current = true;
      if (!persisted.trialLockEngaged) {
        const engaged = persistFreemiumState({
          ...persistedRef.current,
          trialLockEngaged: true,
        });
        setPersisted(engaged);
      }
      if (!isPlayingRef.current) {
        setUnlockModalOpen(true);
      } else {
        setPendingUnlockAfterPlayback(true);
      }
    }
  }, [
    bootSplashDone,
    isUnlocked,
    persisted.legacyProtectedTrackIds.length,
    persisted.trialLockEngaged,
    persisted.trialUsedCount,
  ]);

  const openUnlockModal = useCallback((deferIfPlaying = false) => {
    if (deferIfPlaying && isPlayingRef.current) {
      setPendingUnlockAfterPlayback(true);
      return false;
    }
    setStatusCode('');
    if (hasNativeBillingBridge()) {
      const latest = readNativeBillingState();
      if (latest) setNativeBilling(latest);
      if (!latest?.formattedPrice) setIsLoadingPrice(true);
      refreshNativeBillingState();
    }
    setUnlockModalOpen(true);
    return true;
  }, []);

  const closeUnlockModal = useCallback(() => {
    setUnlockModalOpen(false);
  }, []);

  const engageTrialLockSafely = useCallback(
    (shouldOpenModal = true) => {
      if (isUnlocked) return;
      if (!persistedRef.current.trialLockEngaged) {
        const updated = persistFreemiumState({
          ...persistedRef.current,
          trialLockEngaged: true,
        });
        setPersisted(updated);
      }
      if (shouldOpenModal) {
        if (isPlayingRef.current) {
          setPendingUnlockAfterPlayback(true);
        } else {
          openUnlockModal(false);
        }
      }
    },
    [isUnlocked, openUnlockModal]
  );

  const recordTrialTrackImports = useCallback(
    (importedCount: number) => {
      if (importedCount <= 0 || isUnlocked) return;
      const nextCount = persistedRef.current.trialUsedCount + importedCount;
      const updated = persistFreemiumState({
        ...persistedRef.current,
        trialUsedCount: nextCount,
      });
      setPersisted(updated);
    },
    [isUnlocked]
  );

  /**
   * Called whenever audio stops or finishes naturally.
   * Ensures a mid-song trial limit NEVER interrupts live audio, applying the unlock modal only afterward.
   */
  const notifyPlaybackSettled = useCallback(() => {
    if (isUnlocked || !pendingUnlockAfterPlayback) return;
    setPendingUnlockAfterPlayback(false);
    if (!persistedRef.current.trialLockEngaged) {
      const updated = persistFreemiumState({
        ...persistedRef.current,
        trialLockEngaged: true,
      });
      setPersisted(updated);
    }
    setUnlockModalOpen(true);
  }, [isUnlocked, pendingUnlockAfterPlayback]);

  useEffect(() => {
    if (!isPlaying && pendingUnlockAfterPlayback && !isUnlocked) {
      notifyPlaybackSettled();
    }
  }, [isPlaying, isUnlocked, notifyPlaybackSettled, pendingUnlockAfterPlayback]);

  const armActionTimeout = useCallback(() => {
    if (actionTimeoutRef.current !== null) {
      window.clearTimeout(actionTimeoutRef.current);
    }
    actionTimeoutRef.current = window.setTimeout(() => {
      setIsProcessingAction(false);
      setIsLoadingPrice(false);
      actionTimeoutRef.current = null;
    }, 15000);
  }, []);

  const buyUnlock = useCallback(() => {
    if (isProcessingAction) return;
    if (!hasNativeBillingBridge()) {
      setStatusCode('billing_unavailable');
      return;
    }
    setStatusCode('');
    setIsProcessingAction(true);
    armActionTimeout();
    const ok = launchNativeUnlockPurchase();
    if (!ok) {
      setIsProcessingAction(false);
      setStatusCode('billing_unavailable');
    }
  }, [armActionTimeout, isProcessingAction]);

  const restorePurchase = useCallback(() => {
    if (isProcessingAction) return;
    if (!hasNativeBillingBridge()) {
      setStatusCode('billing_unavailable');
      return;
    }
    setStatusCode('');
    setIsProcessingAction(true);
    armActionTimeout();
    const ok = restoreNativeUnlockPurchase();
    if (!ok) {
      setIsProcessingAction(false);
      setStatusCode('billing_unavailable');
    }
  }, [armActionTimeout, isProcessingAction]);

  const refreshStorePrice = useCallback(() => {
    if (!hasNativeBillingBridge()) return;
    setStatusCode('');
    setIsLoadingPrice(true);
    armActionTimeout();
    refreshNativeBillingState();
  }, [armActionTimeout]);

  const state: FreemiumBillingState = {
    productId: UNLOCK_PRODUCT_ID,
    isUnlocked,
    isDesktopExempt,
    hasNativeStore,
    hasPreUpdateProtectedLibrary,
    legacyProtectedTrackIds: legacyProtectedSet,
    trialLimit: FREE_TRIAL_TRACK_LIMIT,
    trialUsedCount: persisted.trialUsedCount,
    trialRemaining,
    isTrialExhausted,
    isPostTrialLocked,
    pendingUnlockAfterPlayback,
    unlockModalOpen,
    productAvailable: Boolean(nativeBilling?.productAvailable),
    formattedPrice: nativeBilling?.formattedPrice || '',
    priceCurrencyCode: nativeBilling?.priceCurrencyCode || '',
    isPendingPurchase: Boolean(nativeBilling?.pending),
    isProcessingAction,
    isLoadingPrice,
    statusCode,
  };

  return {
    state,
    openUnlockModal,
    closeUnlockModal,
    engageTrialLockSafely,
    recordTrialTrackImports,
    notifyPlaybackSettled,
    buyUnlock,
    restorePurchase,
    refreshStorePrice,
  };
}
