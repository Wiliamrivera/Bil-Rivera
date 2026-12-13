interface RiveraAndroidNativeBridge {
  setKeepScreenOn?: (enabled: boolean) => void;
  exitApp?: () => void;
  beginExportSession?: (fileName: string) => string;
  appendExportChunk?: (sessionId: string, base64Chunk: string) => boolean;
  commitExportSave?: (sessionId: string, fileName: string) => boolean;
  commitExportShare?: (sessionId: string, fileName: string) => boolean;
  cancelExportSession?: (sessionId: string) => void;
  saveWavFile?: (base64Data: string, fileName: string) => boolean;
  shareWavFile?: (base64Data: string, fileName: string) => boolean;
  getBillingStateJson?: () => string;
  refreshBillingState?: () => void;
  launchUnlockPurchase?: () => void;
  restoreUnlockPurchase?: () => void;
  getTrialImportedCount?: () => number;
  syncTrialImportedCount?: (count: number) => number;
}

export interface NativeBillingStatePayload {
  supported: boolean;
  productId: string;
  unlocked: boolean;
  pending: boolean;
  productAvailable: boolean;
  formattedPrice: string;
  priceCurrencyCode: string;
  priceAmountMicros: number;
  statusCode: string;
  action: string;
  trialImportedCount: number;
}

interface WakeLockSentinelLike {
  released?: boolean;
  release: () => Promise<void>;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request: (type: 'screen') => Promise<WakeLockSentinelLike>;
  };
}

let activeWakeLockSentinel: WakeLockSentinelLike | null = null;
let wakeLockDesired = false;
let visibilityBound = false;

const NATIVE_EXPORT_CHUNK_BYTES = 512 * 1024;

function getAndroidBridge(): RiveraAndroidNativeBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { RiveraAndroidBridge?: RiveraAndroidNativeBridge })
    .RiveraAndroidBridge;
  return bridge || null;
}

async function acquireWebWakeLock(): Promise<void> {
  if (typeof navigator === 'undefined') return;
  const nav = navigator as unknown as NavigatorWithWakeLock;
  if (!nav.wakeLock || typeof nav.wakeLock.request !== 'function') return;
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
  if (activeWakeLockSentinel && !activeWakeLockSentinel.released) return;

  try {
    activeWakeLockSentinel = await nav.wakeLock.request('screen');
  } catch {
    activeWakeLockSentinel = null;
  }
}

async function releaseWebWakeLock(): Promise<void> {
  const sentinel = activeWakeLockSentinel;
  activeWakeLockSentinel = null;
  if (sentinel && !sentinel.released) {
    try {
      await sentinel.release();
    } catch {
      // ignore release failures on backgrounded tabs
    }
  }
}

function ensureVisibilityReacquireListener(): void {
  if (visibilityBound || typeof document === 'undefined') return;
  visibilityBound = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && wakeLockDesired) {
      void acquireWebWakeLock();
    }
  });
}

export function setPlaybackKeepScreenOn(enabled: boolean): void {
  wakeLockDesired = enabled;
  ensureVisibilityReacquireListener();

  const bridge = getAndroidBridge();
  if (bridge?.setKeepScreenOn) {
    try {
      bridge.setKeepScreenOn(enabled);
    } catch {
      // ignore native bridge failures
    }
  }

  if (enabled) {
    void acquireWebWakeLock();
  } else {
    void releaseWebWakeLock();
  }
}

export function exitNativeAndroidApp(): boolean {
  const bridge = getAndroidBridge();
  if (typeof bridge?.exitApp !== 'function') return false;
  try {
    bridge.exitApp();
    return true;
  } catch {
    return false;
  }
}

export function hasNativeAndroidSaveBridge(): boolean {
  const bridge = getAndroidBridge();
  return (
    typeof bridge?.commitExportSave === 'function' || typeof bridge?.saveWavFile === 'function'
  );
}

export function hasNativeAndroidShareBridge(): boolean {
  const bridge = getAndroidBridge();
  return (
    typeof bridge?.commitExportShare === 'function' || typeof bridge?.shareWavFile === 'function'
  );
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      if (commaIdx >= 0) {
        resolve(result.slice(commaIdx + 1));
      } else {
        reject(new Error('Invalid data URL while encoding audio export'));
      }
    };
    reader.onerror = () => reject(reader.error || new Error('FileReader error'));
    reader.readAsDataURL(blob);
  });
}

async function streamBlobToAndroidExport(
  blob: Blob,
  fileName: string,
  mode: 'save' | 'share'
): Promise<boolean> {
  const bridge = getAndroidBridge();
  if (!bridge) return false;

  const supportsChunked =
    typeof bridge.beginExportSession === 'function' &&
    typeof bridge.appendExportChunk === 'function' &&
    (mode === 'save'
      ? typeof bridge.commitExportSave === 'function'
      : typeof bridge.commitExportShare === 'function');

  if (supportsChunked && bridge.beginExportSession && bridge.appendExportChunk) {
    const sessionId = bridge.beginExportSession(fileName);
    if (!sessionId) return false;
    try {
      for (let offset = 0; offset < blob.size; offset += NATIVE_EXPORT_CHUNK_BYTES) {
        const chunk = blob.slice(offset, Math.min(blob.size, offset + NATIVE_EXPORT_CHUNK_BYTES));
        const base64Chunk = await blobToBase64(chunk);
        if (!bridge.appendExportChunk(sessionId, base64Chunk)) {
          bridge.cancelExportSession?.(sessionId);
          return false;
        }
      }
      return mode === 'save'
        ? bridge.commitExportSave?.(sessionId, fileName) === true
        : bridge.commitExportShare?.(sessionId, fileName) === true;
    } catch {
      bridge.cancelExportSession?.(sessionId);
      return false;
    }
  }

  try {
    const base64 = await blobToBase64(blob);
    if (mode === 'save' && typeof bridge.saveWavFile === 'function') {
      return bridge.saveWavFile(base64, fileName) === true;
    }
    if (mode === 'share' && typeof bridge.shareWavFile === 'function') {
      return bridge.shareWavFile(base64, fileName) === true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function saveAudioFileNative(blob: Blob, fileName: string): Promise<boolean> {
  return streamBlobToAndroidExport(blob, fileName, 'save');
}

export async function shareAudioFileNative(blob: Blob, fileName: string): Promise<boolean> {
  return streamBlobToAndroidExport(blob, fileName, 'share');
}

export function hasNativeBillingBridge(): boolean {
  const bridge = getAndroidBridge();
  return Boolean(
    bridge &&
      typeof bridge.getBillingStateJson === 'function' &&
      typeof bridge.launchUnlockPurchase === 'function'
  );
}

export function readNativeBillingState(): NativeBillingStatePayload | null {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.getBillingStateJson !== 'function') return null;
  try {
    const raw = bridge.getBillingStateJson();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<NativeBillingStatePayload>;
    return {
      supported: Boolean(parsed.supported),
      productId: parsed.productId || 'desbloqueio_completo',
      unlocked: Boolean(parsed.unlocked),
      pending: Boolean(parsed.pending),
      productAvailable: Boolean(parsed.productAvailable),
      formattedPrice: typeof parsed.formattedPrice === 'string' ? parsed.formattedPrice : '',
      priceCurrencyCode: typeof parsed.priceCurrencyCode === 'string' ? parsed.priceCurrencyCode : '',
      priceAmountMicros:
        typeof parsed.priceAmountMicros === 'number' ? parsed.priceAmountMicros : 0,
      statusCode: typeof parsed.statusCode === 'string' ? parsed.statusCode : '',
      action: typeof parsed.action === 'string' ? parsed.action : '',
      trialImportedCount:
        typeof parsed.trialImportedCount === 'number' ? Math.max(0, parsed.trialImportedCount) : 0,
    };
  } catch {
    return null;
  }
}

export function refreshNativeBillingState(): boolean {
  const bridge = getAndroidBridge();
  if (typeof bridge?.refreshBillingState !== 'function') return false;
  try {
    bridge.refreshBillingState();
    return true;
  } catch {
    return false;
  }
}

export function launchNativeUnlockPurchase(): boolean {
  const bridge = getAndroidBridge();
  if (typeof bridge?.launchUnlockPurchase !== 'function') return false;
  try {
    bridge.launchUnlockPurchase();
    return true;
  } catch {
    return false;
  }
}

export function restoreNativeUnlockPurchase(): boolean {
  const bridge = getAndroidBridge();
  if (typeof bridge?.restoreUnlockPurchase !== 'function') return false;
  try {
    bridge.restoreUnlockPurchase();
    return true;
  } catch {
    return false;
  }
}

export function syncNativeTrialImportedCount(count: number): number {
  const safe = Math.max(0, Math.floor(count));
  const bridge = getAndroidBridge();
  if (typeof bridge?.syncTrialImportedCount === 'function') {
    try {
      return Math.max(safe, bridge.syncTrialImportedCount(safe));
    } catch {
      return safe;
    }
  }
  if (typeof bridge?.getTrialImportedCount === 'function') {
    try {
      return Math.max(safe, bridge.getTrialImportedCount());
    } catch {
      return safe;
    }
  }
  return safe;
}

