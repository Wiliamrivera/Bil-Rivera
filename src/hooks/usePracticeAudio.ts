import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createPitchWorkletBlobUrl,
  extractWaveformPeaks,
  PITCH_WORKLET_NAME,
} from '../audio/audioUtils';
import { StudioSettings, TrackPreset } from '../types/studio';
import {
  createAudioContextSafe,
  decodeAudioDataSafe,
  isLowEndDevice,
  playSilentAudioUnlock,
  resumeAudioContextSafe,
  suspendAudioContextSafe,
} from '../utils/platform';
import { setPlaybackKeepScreenOn } from '../utils/nativeBridge';

interface CachedDecodedAudio {
  buffer: AudioBuffer;
  peaks: Float32Array;
  ch0: Float32Array;
  ch1: Float32Array | null;
  byteSize: number;
}

function isNaturalPlaybackPreset(p: TrackPreset | null | undefined): boolean {
  if (!p) return true;
  const totalSemi = (p.pitchSemitones || 0) + (p.pitchCents || 0) / 100;
  return Math.abs((p.speed ?? 1) - 1) < 0.0002 && Math.abs(totalSemi) < 0.001;
}

function cloneWorkletChannels(entry: CachedDecodedAudio) {
  const ch0Copy = entry.ch0.slice();
  const ch1Copy = entry.ch1 ? entry.ch1.slice() : null;
  const transfer: Transferable[] = ch1Copy ? [ch0Copy.buffer, ch1Copy.buffer] : [ch0Copy.buffer];
  return { ch0Copy, ch1Copy, transfer };
}

function makeCachedEntryFromBuffer(buffer: AudioBuffer): CachedDecodedAudio {
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  return {
    buffer,
    peaks: extractWaveformPeaks(buffer, 640),
    ch0,
    ch1,
    byteSize: ch0.byteLength + (ch1 ? ch1.byteLength : 0),
  };
}

interface UsePracticeAudioParams {
  trackId: string | undefined;
  resolveBlob: (id: string) => Promise<Blob | null>;
  nextTrackId?: string | null;
  nextPreset?: TrackPreset | null;
  autoAdvance?: boolean;
  isMobile?: boolean;
  deferLoad?: boolean;
  preset: TrackPreset;
  settings: StudioSettings;
  autoPlayOnLoadRef?: React.MutableRefObject<boolean>;
  onTimeUpdatePersist?: (pos: number) => void;
  onAutoAdvancedTrack?: (nextTrackId: string) => void;
  onTrackEnded?: () => void;
}

export function usePracticeAudio({
  trackId,
  resolveBlob,
  nextTrackId = null,
  nextPreset = null,
  autoAdvance = false,
  isMobile = false,
  deferLoad = false,
  preset,
  settings,
  autoPlayOnLoadRef,
  onTimeUpdatePersist,
  onAutoAdvancedTrack,
  onTrackEnded,
}: UsePracticeAudioParams) {
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [hasPlaybackProgress, setHasPlaybackProgress] = useState(false);
  const [duration, setDuration] = useState(0);
  const [peaks, setPeaks] = useState<Float32Array>(new Float32Array(0));
  const [audioBuffer, setAudioBuffer] = useState<AudioBuffer | null>(null);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const graphInitPromiseRef = useRef<Promise<AudioContext> | null>(null);
  const workletInitPromiseRef = useRef<Promise<AudioWorkletNode | null> | null>(null);
  const silentUnlockedRef = useRef<boolean>(false);

  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const workletGainRef = useRef<GainNode | null>(null);
  const nativeGainRef = useRef<GainNode | null>(null);
  const splitterRef = useRef<ChannelSplitterNode | null>(null);
  const mergerRef = useRef<ChannelMergerNode | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const gainLLRef = useRef<GainNode | null>(null);
  const gainLRRef = useRef<GainNode | null>(null);
  const gainRLRef = useRef<GainNode | null>(null);
  const gainRRRef = useRef<GainNode | null>(null);
  const workletUrlRef = useRef<string | null>(null);

  // Hybrid engine: native AudioBufferSourceNode runs in C++ audio thread when natural (Pitch=0, Speed=100%)
  const engineModeRef = useRef<'native' | 'worklet'>('native');
  const nativeSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const nativeStartCtxTimeRef = useRef<number>(0);
  const nativeOffsetSecRef = useRef<number>(0);
  const nativePlaybackRateRef = useRef<number>(1);
  const nativeStopCleanupTimerRef = useRef<number | null>(null);
  const scheduledNextNativeRef = useRef<{
    id: string;
    source: AudioBufferSourceNode;
    startCtxTime: number;
    buffer: AudioBuffer;
  } | null>(null);
  const nativePromotedIdRef = useRef<string | null>(null);

  // Mobile/Android background-to-foreground lifecycle & hardware HAL recovery state
  const hiddenAtMsRef = useRef<number | null>(null);
  const hiddenPosRef = useRef<number | null>(null);
  const hiddenCtxTimeRef = useRef<number | null>(null);
  const interruptedPosRef = useRef<number | null>(null);
  const needsStreamResetRef = useRef<boolean>(false);
  const needsHalFlushOnNextPlayRef = useRef<boolean>(false);
  const hasPlayedInSessionRef = useRef<boolean>(false);
  const wentToBackgroundRef = useRef<boolean>(false);
  const suppressStateChangeRef = useRef<boolean>(false);
  const recoveryInFlightRef = useRef<Promise<void> | null>(null);
  const foregroundCooldownUntilRef = useRef<number>(Date.now() + 2500);
  const playReqSeqRef = useRef<number>(0);

  // Sub-quantum smooth playhead tracking + pub/sub so <App> performs zero re-renders while playing
  const workletAnchorSecRef = useRef<number>(0);
  const workletAnchorPerfMsRef = useRef<number>(0);
  const timeListenersRef = useRef<Set<(sec: number) => void>>(new Set());

  // Bounded LRU cache of decoded AudioBuffers (sized safely for mobile & older PCs)
  const decodedCacheRef = useRef<Map<string, CachedDecodedAudio>>(new Map());
  const inflightDecodeRef = useRef<Map<string, Promise<CachedDecodedAudio | null>>>(new Map());

  const audioBufferRef = useRef<AudioBuffer | null>(null);
  const sampleRateRef = useRef<number>(48000);
  const durationRef = useRef<number>(0);
  const currentTimeRef = useRef<number>(0);
  const hasProgressRef = useRef<boolean>(false);

  const activeTrackIdRef = useRef<string | undefined>(trackId);
  activeTrackIdRef.current = trackId;
  const loadedBufferTrackIdRef = useRef<string | null>(null);
  const loadedWorkletIdRef = useRef<string | null>(null);
  const stagedWorkletIdRef = useRef<string | null>(null);
  const workletPromotedIdRef = useRef<string | null>(null);
  const autoAdvancePropRef = useRef<boolean>(Boolean(autoAdvance));
  autoAdvancePropRef.current = Boolean(autoAdvance);
  const nextPresetRef = useRef<TrackPreset | null>(nextPreset);
  nextPresetRef.current = nextPreset;
  const nextTrackIdRef = useRef<string | null>(nextTrackId);
  nextTrackIdRef.current = nextTrackId;

  const lowEndDevice = isLowEndDevice();
  const maxCacheSizeRef = useRef<number>(lowEndDevice ? 2 : isMobile ? 3 : 6);
  maxCacheSizeRef.current = lowEndDevice ? 2 : isMobile ? 3 : 6;
  const maxCacheBytesRef = useRef<number>(
    (lowEndDevice ? 88 : isMobile ? 140 : 320) * 1024 * 1024
  );
  maxCacheBytesRef.current = (lowEndDevice ? 88 : isMobile ? 140 : 320) * 1024 * 1024;
  const isMobileRef = useRef<boolean>(Boolean(isMobile));
  isMobileRef.current = Boolean(isMobile);

  const presetRef = useRef(preset);
  presetRef.current = preset;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const resolveBlobRef = useRef(resolveBlob);
  resolveBlobRef.current = resolveBlob;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const isLoadingAudioRef = useRef(isLoadingAudio);
  isLoadingAudioRef.current = isLoadingAudio;
  const onTimeUpdatePersistRef = useRef(onTimeUpdatePersist);
  onTimeUpdatePersistRef.current = onTimeUpdatePersist;
  const onAutoAdvancedTrackRef = useRef(onAutoAdvancedTrack);
  onAutoAdvancedTrackRef.current = onAutoAdvancedTrack;
  const onTrackEndedRef = useRef(onTrackEnded);
  onTrackEndedRef.current = onTrackEnded;

  const notifyTimeListeners = useCallback((sec: number) => {
    currentTimeRef.current = sec;
    const nextHas = sec > 0.01;
    if (hasProgressRef.current !== nextHas) {
      hasProgressRef.current = nextHas;
      setHasPlaybackProgress(nextHas);
    }
    timeListenersRef.current.forEach((cb) => cb(sec));
  }, []);

  const commitDiscreteTime = useCallback(
    (sec: number) => {
      notifyTimeListeners(sec);
      setCurrentTime(sec);
    },
    [notifyTimeListeners]
  );

  const subscribeTime = useCallback((cb: (sec: number) => void) => {
    timeListenersRef.current.add(cb);
    return () => {
      timeListenersRef.current.delete(cb);
    };
  }, []);

  const getCurrentTime = useCallback(() => currentTimeRef.current, []);

  const setEngineRoutingGains = useCallback(
    (mode: 'native' | 'worklet', crossfade = false) => {
      engineModeRef.current = mode;
      const ctx = audioCtxRef.current;
      const natGain = nativeGainRef.current;
      const wrkGain = workletGainRef.current;
      if (!ctx || !natGain || !wrkGain) return;

      const now = ctx.currentTime;
      const targetNative = mode === 'native' ? 1 : 0;
      const targetWorklet = mode === 'worklet' ? 1 : 0;
      natGain.gain.cancelScheduledValues(now);
      wrkGain.gain.cancelScheduledValues(now);
      if (crossfade) {
        natGain.gain.setTargetAtTime(targetNative, now, 0.006);
        wrkGain.gain.setTargetAtTime(targetWorklet, now, 0.006);
      } else {
        natGain.gain.setValueAtTime(targetNative, now);
        wrkGain.gain.setValueAtTime(targetWorklet, now);
      }
    },
    []
  );

  const cancelScheduledNextNative = useCallback(() => {
    const scheduled = scheduledNextNativeRef.current;
    if (scheduled) {
      scheduledNextNativeRef.current = null;
      try {
        scheduled.source.onended = null;
        scheduled.source.stop();
        scheduled.source.disconnect();
      } catch {
        // Ignore already stopped/not started source
      }
    }
  }, []);

  const stopNativeSource = useCallback(
    (includeScheduledNext = true) => {
      if (nativeStopCleanupTimerRef.current !== null) {
        window.clearTimeout(nativeStopCleanupTimerRef.current);
        nativeStopCleanupTimerRef.current = null;
      }
      if (nativeSourceRef.current) {
        try {
          nativeSourceRef.current.onended = null;
          nativeSourceRef.current.stop();
          nativeSourceRef.current.disconnect();
        } catch {
          // Ignore already stopped source
        }
        nativeSourceRef.current = null;
      }
      if (includeScheduledNext) {
        cancelScheduledNextNative();
      }
    },
    [cancelScheduledNextNative]
  );

  const syncWorkletParams = useCallback((p: TrackPreset) => {
    const worklet = workletNodeRef.current;
    if (!worklet) return;
    const clampedSpeed = Math.max(0.25, Math.min(2.5, p.speed));
    const totalSemitones = p.pitchSemitones + p.pitchCents / 100;
    const np = nextPresetRef.current;
    const nextSpeed = np ? Math.max(0.25, Math.min(2.5, np.speed)) : 1;
    const nextSemitones = np ? np.pitchSemitones + np.pitchCents / 100 : 0;

    worklet.port.postMessage({
      type: 'params',
      speed: clampedSpeed,
      semitones: totalSemitones,
      autoAdvance: autoAdvancePropRef.current,
      nextSpeed,
      nextSemitones,
      loopEnabled: false,
      loopASample: 0,
      loopBSample: 0,
    });
  }, []);

  const applyDecodedEntryMeta = useCallback((entry: CachedDecodedAudio) => {
    audioBufferRef.current = entry.buffer;
    sampleRateRef.current = entry.buffer.sampleRate;
    durationRef.current = entry.buffer.duration;
    setAudioBuffer(entry.buffer);
    setDuration(entry.buffer.duration);
    setPeaks(entry.peaks);
  }, []);

  const postLoadToWorklet = useCallback(
    (
      id: string,
      entry: CachedDecodedAudio,
      startSample: number,
      opts?: { autoPlay?: boolean; quickFade?: boolean; preset?: TrackPreset }
    ) => {
      const worklet = workletNodeRef.current;
      if (!worklet) return false;
      const { ch0Copy, ch1Copy, transfer } = cloneWorkletChannels(entry);
      const p = opts?.preset ?? presetRef.current;

      worklet.port.postMessage(
        {
          type: 'load',
          id,
          ch0: ch0Copy,
          ch1: ch1Copy,
          sampleRate: entry.buffer.sampleRate,
          startSample,
          speed: Math.max(0.25, Math.min(2.5, p.speed)),
          semitones: p.pitchSemitones + p.pitchCents / 100,
          autoPlay: Boolean(opts?.autoPlay),
          quickFade: Boolean(opts?.quickFade),
        },
        transfer
      );
      loadedWorkletIdRef.current = id;
      workletAnchorSecRef.current = startSample / (entry.buffer.sampleRate || 48000);
      workletAnchorPerfMsRef.current = performance.now();
      return true;
    },
    []
  );

  const attachNativeEndedHandler = useCallback(
    (src: AudioBufferSourceNode) => {
      src.onended = () => {
        if (nativeSourceRef.current !== src) {
          try {
            src.disconnect();
          } catch {
            // ignore
          }
          return;
        }
        nativeSourceRef.current = null;

        if (!isPlayingRef.current) return;

        // Check if next track was already sample-accurately scheduled on hardware audio clock
        const nextScheduled = scheduledNextNativeRef.current;
        if (nextScheduled && autoAdvancePropRef.current) {
          scheduledNextNativeRef.current = null;
          nativeSourceRef.current = nextScheduled.source;
          nativeStartCtxTimeRef.current = nextScheduled.startCtxTime;
          nativeOffsetSecRef.current = 0;
          attachNativeEndedHandler(nextScheduled.source);

          const promotedId = nextScheduled.id;
          nativePromotedIdRef.current = promotedId;
          loadedBufferTrackIdRef.current = promotedId;
          audioBufferRef.current = nextScheduled.buffer;
          sampleRateRef.current = nextScheduled.buffer.sampleRate;
          durationRef.current = nextScheduled.buffer.duration;
          commitDiscreteTime(0);
          onAutoAdvancedTrackRef.current?.(promotedId);
          return;
        }

        isPlayingRef.current = false;
        setIsPlaying(false);
        commitDiscreteTime(0);
        onTimeUpdatePersistRef.current?.(0);
        onTrackEndedRef.current?.();
      };
    },
    [commitDiscreteTime]
  );

  const getExactPlaybackPos = useCallback(() => {
    const dur = durationRef.current || audioBufferRef.current?.duration || 0;
    if (!isPlayingRef.current) {
      return Math.max(0, Math.min(dur || currentTimeRef.current, currentTimeRef.current));
    }
    const ctx = audioCtxRef.current;
    if (engineModeRef.current === 'native' && ctx && nativeSourceRef.current) {
      const rate = Math.max(0.25, nativePlaybackRateRef.current || 1);
      const elapsed = Math.max(0, ctx.currentTime - nativeStartCtxTimeRef.current);
      return Math.max(0, Math.min(dur, nativeOffsetSecRef.current + elapsed * rate));
    }
    if (engineModeRef.current === 'worklet' && workletNodeRef.current) {
      const dtSec = Math.min(
        0.12,
        Math.max(0, (performance.now() - workletAnchorPerfMsRef.current) / 1000)
      );
      const speed = Math.max(0.25, presetRef.current.speed || 1);
      return Math.max(0, Math.min(dur, workletAnchorSecRef.current + dtSec * speed));
    }
    return Math.max(0, Math.min(dur || currentTimeRef.current, currentTimeRef.current));
  }, []);

  const startNativeSource = useCallback(
    (
      ctx: AudioContext,
      buffer: AudioBuffer,
      offsetSec: number,
      speed = 1,
      fadeInMs?: number
    ) => {
      stopNativeSource(true);
      const natGain = nativeGainRef.current;
      if (!natGain) return;

      const clampedOffset = Math.max(0, Math.min(Math.max(0, buffer.duration - 0.01), offsetSec));
      const clampedRate = Math.max(0.25, Math.min(2.5, speed));
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      if (Math.abs(clampedRate - 1) > 0.0002) {
        src.playbackRate.value = clampedRate;
      }
      src.connect(natGain);

      const now = ctx.currentTime;
      const effectiveFadeMs = typeof fadeInMs === 'number' ? fadeInMs : clampedOffset > 0.002 ? 3 : 0;
      if (engineModeRef.current !== 'native') {
        setEngineRoutingGains('native', false);
      } else if (effectiveFadeMs > 0) {
        natGain.gain.cancelScheduledValues(now);
        natGain.gain.setValueAtTime(0.001, now);
        natGain.gain.linearRampToValueAtTime(1, now + effectiveFadeMs / 1000);
      } else {
        natGain.gain.cancelScheduledValues(now);
        natGain.gain.setValueAtTime(1, now);
      }

      nativeSourceRef.current = src;
      nativeStartCtxTimeRef.current = now;
      nativeOffsetSecRef.current = clampedOffset;
      nativePlaybackRateRef.current = clampedRate;
      attachNativeEndedHandler(src);
      src.start(0, clampedOffset);
    },
    [attachNativeEndedHandler, setEngineRoutingGains, stopNativeSource]
  );

  const resetAudioGraphRefs = useCallback(
    (closeCtx: boolean) => {
      stopNativeSource(true);
      graphInitPromiseRef.current = null;
      workletInitPromiseRef.current = null;
      silentUnlockedRef.current = false;
      suppressStateChangeRef.current = false;
      loadedWorkletIdRef.current = null;
      stagedWorkletIdRef.current = null;

      const worklet = workletNodeRef.current;
      if (worklet) {
        worklet.port.onmessage = null;
        try {
          worklet.disconnect();
        } catch {
          // ignore disconnect errors during reset
        }
        workletNodeRef.current = null;
      }

      const nodesToDisconnect: Array<AudioNode | null> = [
        nativeGainRef.current,
        workletGainRef.current,
        splitterRef.current,
        gainLLRef.current,
        gainLRRef.current,
        gainRLRef.current,
        gainRRRef.current,
        mergerRef.current,
        gainNodeRef.current,
      ];
      for (const node of nodesToDisconnect) {
        if (!node) continue;
        try {
          node.disconnect();
        } catch {
          // ignore disconnect errors during reset
        }
      }
      nativeGainRef.current = null;
      workletGainRef.current = null;
      splitterRef.current = null;
      gainLLRef.current = null;
      gainLRRef.current = null;
      gainRLRef.current = null;
      gainRRRef.current = null;
      mergerRef.current = null;
      gainNodeRef.current = null;

      if (workletUrlRef.current) {
        URL.revokeObjectURL(workletUrlRef.current);
        workletUrlRef.current = null;
      }

      const prevCtx = audioCtxRef.current;
      audioCtxRef.current = null;
      if (prevCtx) {
        prevCtx.onstatechange = null;
        if (closeCtx && prevCtx.state !== 'closed') {
          prevCtx.close().catch(() => {});
        }
      }
    },
    [stopNativeSource]
  );

  // Lazily compile AudioWorklet only when pitch-shifting / time-stretching is needed
  const ensureWorkletNode = useCallback(
    async (ctx: AudioContext): Promise<AudioWorkletNode | null> => {
      if (audioCtxRef.current !== ctx || (ctx.state as string) === 'closed') return null;
      if (workletNodeRef.current) return workletNodeRef.current;
      if (!ctx.audioWorklet || !workletGainRef.current) return null;

      if (!workletInitPromiseRef.current) {
        workletInitPromiseRef.current = (async () => {
          const wUrl = createPitchWorkletBlobUrl();
          workletUrlRef.current = wUrl;
          try {
            await ctx.audioWorklet.addModule(wUrl);
            if (
              audioCtxRef.current !== ctx ||
              (ctx.state as string) === 'closed' ||
              !workletGainRef.current
            ) {
              return null;
            }
            const worklet = new AudioWorkletNode(ctx, PITCH_WORKLET_NAME, {
              numberOfInputs: 0,
              numberOfOutputs: 1,
              outputChannelCount: [2],
            });

            worklet.port.onmessage = (ev) => {
              const msg = ev.data;
              if (!msg) return;
              if (msg.type === 'pos') {
                if (engineModeRef.current !== 'worklet') return;
                const sec = Math.max(
                  0,
                  Math.min(durationRef.current || 0, msg.sample / (sampleRateRef.current || 48000))
                );
                workletAnchorSecRef.current = sec;
                workletAnchorPerfMsRef.current = performance.now();
                currentTimeRef.current = sec;
              } else if (msg.type === 'autoAdvanced') {
                const promotedId = typeof msg.nextId === 'string' ? msg.nextId : '';
                if (!promotedId) return;
                workletPromotedIdRef.current = promotedId;
                loadedWorkletIdRef.current = promotedId;
                stagedWorkletIdRef.current = null;

                const promotedEntry = decodedCacheRef.current.get(promotedId);
                if (promotedEntry) {
                  loadedBufferTrackIdRef.current = promotedId;
                  audioBufferRef.current = promotedEntry.buffer;
                  sampleRateRef.current = promotedEntry.buffer.sampleRate;
                  durationRef.current = promotedEntry.buffer.duration;
                }
                workletAnchorSecRef.current = 0;
                workletAnchorPerfMsRef.current = performance.now();
                hasPlayedInSessionRef.current = true;
                isPlayingRef.current = true;
                setIsPlaying(true);
                commitDiscreteTime(0);
                onAutoAdvancedTrackRef.current?.(promotedId);
              } else if (msg.type === 'ended') {
                if (engineModeRef.current !== 'worklet') return;
                isPlayingRef.current = false;
                setIsPlaying(false);
                workletAnchorSecRef.current = 0;
                commitDiscreteTime(0);
                onTimeUpdatePersistRef.current?.(0);
                onTrackEndedRef.current?.();
              }
            };

            workletNodeRef.current = worklet;
            worklet.connect(workletGainRef.current);
            return worklet;
          } catch {
            workletInitPromiseRef.current = null;
            return null;
          } finally {
            URL.revokeObjectURL(wUrl);
            if (workletUrlRef.current === wUrl) {
              workletUrlRef.current = null;
            }
          }
        })();
      }

      return workletInitPromiseRef.current;
    },
    [commitDiscreteTime]
  );

  const ensureAudioGraph = useCallback(
    async (resumeContext = true) => {
      if (audioCtxRef.current && audioCtxRef.current.state === 'closed') {
        resetAudioGraphRefs(false);
      }

      if (!graphInitPromiseRef.current) {
        graphInitPromiseRef.current = (async () => {
          const ctx = createAudioContextSafe({ latencyHint: 'playback' });
          if (!ctx) {
            throw new Error('Web Audio API unavailable in this browser');
          }
          audioCtxRef.current = ctx;

          ctx.onstatechange = () => {
            if (audioCtxRef.current !== ctx || suppressStateChangeRef.current) return;
            const state = ctx.state as string;
            if (state === 'closed') {
              if (isPlayingRef.current && interruptedPosRef.current === null) {
                interruptedPosRef.current = getExactPlaybackPos();
              }
              if (hasPlayedInSessionRef.current) {
                needsStreamResetRef.current = true;
                needsHalFlushOnNextPlayRef.current = true;
              }
              resetAudioGraphRefs(false);
              return;
            }
            if (state === 'suspended' || state === 'interrupted') {
              if (isPlayingRef.current && !recoveryInFlightRef.current) {
                if (interruptedPosRef.current === null) {
                  interruptedPosRef.current = getExactPlaybackPos();
                }
                needsStreamResetRef.current = true;
              } else if (
                !isPlayingRef.current &&
                hasPlayedInSessionRef.current &&
                (wentToBackgroundRef.current || state === 'interrupted')
              ) {
                needsHalFlushOnNextPlayRef.current = true;
              }
            }
          };

          const masterGain = ctx.createGain();
          // Unity gain (1.0) preserves original uploaded audio dynamics & loudness faithfully
          masterGain.gain.value = 1;
          masterGain.connect(ctx.destination);
          gainNodeRef.current = masterGain;

          const nativeGain = ctx.createGain();
          const workletGain = ctx.createGain();
          const initialNatural = isNaturalPlaybackPreset(presetRef.current);
          nativeGain.gain.value = initialNatural ? 1 : 0;
          workletGain.gain.value = initialNatural ? 0 : 1;
          engineModeRef.current = initialNatural ? 'native' : 'worklet';
          nativeGainRef.current = nativeGain;
          workletGainRef.current = workletGain;

          // Clickless 2x2 routing matrix for independent L/R levels and instant L/R swap (Y-cable P2 -> 2x P10 mono)
          const splitter = ctx.createChannelSplitter(2);
          const gainLL = ctx.createGain();
          const gainLR = ctx.createGain();
          const gainRL = ctx.createGain();
          const gainRR = ctx.createGain();
          const merger = ctx.createChannelMerger(2);

          const initVL = Math.max(0, Math.min(1.5, presetRef.current.volumeL ?? 1));
          const initVR = Math.max(0, Math.min(1.5, presetRef.current.volumeR ?? 1));
          const initialSwap = Boolean(settingsRef.current.swapLR);

          gainLL.gain.value = initialSwap ? 0 : initVL;
          gainLR.gain.value = initialSwap ? initVL : 0;
          gainRL.gain.value = initialSwap ? initVR : 0;
          gainRR.gain.value = initialSwap ? 0 : initVR;

          splitterRef.current = splitter;
          mergerRef.current = merger;
          gainLLRef.current = gainLL;
          gainLRRef.current = gainLR;
          gainRLRef.current = gainRL;
          gainRRRef.current = gainRR;

          nativeGain.connect(splitter);
          workletGain.connect(splitter);
          splitter.connect(gainLL, 0);
          gainLL.connect(merger, 0, 0);
          splitter.connect(gainLR, 0);
          gainLR.connect(merger, 0, 1);
          splitter.connect(gainRL, 1);
          gainRL.connect(merger, 0, 0);
          splitter.connect(gainRR, 1);
          gainRR.connect(merger, 0, 1);
          merger.connect(masterGain);

          if (!initialNatural) {
            const worklet = await ensureWorkletNode(ctx);
            if (!worklet) {
              engineModeRef.current = 'native';
              nativeGain.gain.value = 1;
              workletGain.gain.value = 0;
            }
          }
          return ctx;
        })().catch((err) => {
          graphInitPromiseRef.current = null;
          throw err;
        });
      }

      const ctx = await graphInitPromiseRef.current;
      if (resumeContext) {
        resumeAudioContextSafe(ctx).catch(() => {});
        if (!silentUnlockedRef.current) {
          silentUnlockedRef.current = true;
          playSilentAudioUnlock(ctx);
        }
      }
      return ctx;
    },
    [ensureWorkletNode, getExactPlaybackPos, resetAudioGraphRefs]
  );

  const cacheDecodedEntry = useCallback((id: string, entry: CachedDecodedAudio) => {
    const cache = decodedCacheRef.current;
    const limit = maxCacheSizeRef.current;
    const byteBudget = maxCacheBytesRef.current;

    if (cache.has(id)) {
      cache.delete(id);
    }
    cache.set(id, entry);

    let totalBytes = 0;
    cache.forEach((v) => {
      totalBytes += v.byteSize;
    });

    if (cache.size <= limit && totalBytes <= byteBudget) {
      return;
    }

    const protectedIds = new Set<string>([id]);
    if (activeTrackIdRef.current) protectedIds.add(activeTrackIdRef.current);
    if (autoAdvancePropRef.current) {
      if (nextTrackIdRef.current) protectedIds.add(nextTrackIdRef.current);
      if (stagedWorkletIdRef.current) protectedIds.add(stagedWorkletIdRef.current);
    }

    for (const key of Array.from(cache.keys())) {
      if (cache.size <= limit && (cache.size <= 1 || totalBytes <= byteBudget)) break;
      if (protectedIds.has(key)) continue;
      const removed = cache.get(key);
      if (removed) totalBytes -= removed.byteSize;
      cache.delete(key);
    }
  }, []);

  const getOrDecodeTrack = useCallback(
    async (id: string, ctx: AudioContext): Promise<CachedDecodedAudio | null> => {
      const cache = decodedCacheRef.current;
      const existing = cache.get(id);
      if (existing) {
        cache.delete(id);
        cache.set(id, existing);
        return existing;
      }

      const inflight = inflightDecodeRef.current.get(id);
      if (inflight) {
        return inflight;
      }

      const promise = (async (): Promise<CachedDecodedAudio | null> => {
        try {
          const blob = await resolveBlobRef.current(id);
          if (!blob) return null;
          const arrBuf = await blob.arrayBuffer();
          const decoded = await decodeAudioDataSafe(ctx, arrBuf);
          const entry = makeCachedEntryFromBuffer(decoded);
          cacheDecodedEntry(id, entry);
          return entry;
        } catch {
          return null;
        } finally {
          inflightDecodeRef.current.delete(id);
        }
      })();

      inflightDecodeRef.current.set(id, promise);
      return promise;
    },
    [cacheDecodedEntry]
  );

  const prewarmTrack = useCallback(
    (id: string) => {
      if (!id || decodedCacheRef.current.has(id) || inflightDecodeRef.current.has(id)) {
        return;
      }
      ensureAudioGraph(false)
        .then((ctx) => {
          if (decodedCacheRef.current.has(id) || inflightDecodeRef.current.has(id)) return;
          return getOrDecodeTrack(id, ctx);
        })
        .catch(() => {});
    },
    [ensureAudioGraph, getOrDecodeTrack]
  );

  // Never starve active playback with bulk background decoding; decode cleanly only when idle/paused
  const prefetchTracks = useCallback(
    (ids: string[]) => {
      const capped = ids.slice(0, isMobileRef.current ? 1 : 2);
      if (capped.length === 0) return () => {};
      let cancelled = false;
      let cancelIdle: (() => void) | null = null;
      let waitTimerId: number | null = null;
      let resolveWaitTimer: (() => void) | null = null;

      const waitForDelay = (ms: number) =>
        new Promise<void>((resolve) => {
          if (cancelled) {
            resolve();
            return;
          }
          resolveWaitTimer = resolve;
          waitTimerId = window.setTimeout(() => {
            waitTimerId = null;
            resolveWaitTimer = null;
            resolve();
          }, ms);
        });

      const waitForIdle = () =>
        new Promise<void>((resolve) => {
          if (cancelled) {
            resolve();
            return;
          }
          const winCompat = window as unknown as {
            requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
            cancelIdleCallback?: (id: number) => void;
          };
          if (typeof winCompat.requestIdleCallback === 'function') {
            const idleId = winCompat.requestIdleCallback(
              () => {
                cancelIdle = null;
                resolve();
              },
              { timeout: 200 }
            );
            cancelIdle = () => {
              winCompat.cancelIdleCallback?.(idleId);
              resolve();
            };
          } else {
            const timerId = window.setTimeout(() => {
              cancelIdle = null;
              resolve();
            }, 60);
            cancelIdle = () => {
              window.clearTimeout(timerId);
              resolve();
            };
          }
        });

      const run = async () => {
        await waitForDelay(350);
        if (cancelled) return;
        await waitForIdle();
        if (cancelled) return;
        const ctx = audioCtxRef.current ?? (await ensureAudioGraph(false));
        if (cancelled || !ctx) return;
        for (const id of capped) {
          if (cancelled || !id) break;
          while (
            !cancelled &&
            (isLoadingAudioRef.current ||
              isPlayingRef.current ||
              recoveryInFlightRef.current !== null ||
              Date.now() < foregroundCooldownUntilRef.current)
          ) {
            await waitForDelay(350);
          }
          if (cancelled) break;
          if (decodedCacheRef.current.has(id) || inflightDecodeRef.current.has(id)) continue;
          await getOrDecodeTrack(id, ctx);
          if (cancelled) break;
          await waitForDelay(160);
          if (cancelled) break;
          await waitForIdle();
        }
      };

      run().catch(() => {});
      return () => {
        cancelled = true;
        if (waitTimerId !== null) {
          window.clearTimeout(waitTimerId);
          waitTimerId = null;
        }
        resolveWaitTimer?.();
        resolveWaitTimer = null;
        cancelIdle?.();
        cancelIdle = null;
      };
    },
    [ensureAudioGraph, getOrDecodeTrack]
  );

  const evictTrackCache = useCallback((id: string) => {
    decodedCacheRef.current.delete(id);
    if (loadedWorkletIdRef.current === id) {
      loadedWorkletIdRef.current = null;
    }
    if (stagedWorkletIdRef.current === id) {
      stagedWorkletIdRef.current = null;
      workletNodeRef.current?.port.postMessage({ type: 'clearStaged' });
    }
  }, []);

  const unlockAudio = useCallback(() => {
    ensureAudioGraph()
      .then((ctx) => {
        if (!silentUnlockedRef.current) {
          silentUnlockedRef.current = true;
          playSilentAudioUnlock(ctx);
        }
      })
      .catch(() => {});
  }, [ensureAudioGraph]);

  const flushAudioHardware = useCallback(
    async (targetCtx: AudioContext): Promise<AudioContext | null> => {
      if ((targetCtx.state as string) === 'closed') {
        resetAudioGraphRefs(false);
        try {
          return await ensureAudioGraph(true);
        } catch {
          return null;
        }
      }
      // Drain and reallocate OS HAL DMA ring buffer (AAudio / OpenSL ES / CoreAudio)
      suppressStateChangeRef.current = true;
      try {
        await suspendAudioContextSafe(targetCtx);
      } finally {
        suppressStateChangeRef.current = false;
      }
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, 45);
      });
      if ((targetCtx.state as string) === 'closed') {
        resetAudioGraphRefs(false);
        try {
          return await ensureAudioGraph(true);
        } catch {
          return null;
        }
      }
      const resumed = await resumeAudioContextSafe(targetCtx);
      if (!resumed) return null;
      silentUnlockedRef.current = true;
      playSilentAudioUnlock(targetCtx);
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, 25);
      });
      return (targetCtx.state as string) === 'running' ? targetCtx : null;
    },
    [ensureAudioGraph, resetAudioGraphRefs]
  );

  const recoverAudioOnForeground = useCallback(
    async (fromNativeResume = false) => {
      const ctx = audioCtxRef.current;
      const wasBackgrounded =
        fromNativeResume || wentToBackgroundRef.current || hiddenAtMsRef.current !== null;

      // Ignore spurious initial focus/pageshow events on cold launch or in-app UI interactions
      if (
        !wasBackgrounded &&
        !needsStreamResetRef.current &&
        (!ctx || ctx.state === 'running')
      ) {
        return;
      }

      foregroundCooldownUntilRef.current = Date.now() + 1800;

      const nowWall = Date.now();
      const wasHiddenMs =
        hiddenAtMsRef.current !== null ? Math.max(0, nowWall - hiddenAtMsRef.current) : 0;
      const ctxDelta =
        ctx && hiddenCtxTimeRef.current !== null
          ? Math.max(0, ctx.currentTime - hiddenCtxTimeRef.current)
          : 0;
      const wallDeltaSec = wasHiddenMs / 1000;
      const clockDrift =
        hiddenAtMsRef.current !== null && hiddenCtxTimeRef.current !== null
          ? Math.abs(ctxDelta - wallDeltaSec)
          : 0;

      const savedHiddenPos = hiddenPosRef.current;
      const savedInterruptedPos = interruptedPosRef.current;

      wentToBackgroundRef.current = false;
      hiddenAtMsRef.current = null;
      hiddenPosRef.current = null;
      hiddenCtxTimeRef.current = null;

      if (!isPlayingRef.current) {
        if (
          hasPlayedInSessionRef.current &&
          (fromNativeResume ||
            (wasBackgrounded && wasHiddenMs >= 250) ||
            needsStreamResetRef.current ||
            (ctx && ctx.state !== 'running' && wasBackgrounded))
        ) {
          needsHalFlushOnNextPlayRef.current = true;
        }
        return;
      }

      if (recoveryInFlightRef.current) {
        return recoveryInFlightRef.current;
      }

      const needsRecovery =
        !ctx ||
        ctx.state !== 'running' ||
        needsStreamResetRef.current ||
        fromNativeResume ||
        (isMobileRef.current && wasHiddenMs >= 120) ||
        clockDrift > 0.25;

      if (!needsRecovery) {
        return;
      }

      const targetTrackId = activeTrackIdRef.current;
      if (!targetTrackId) return;

      const dur = durationRef.current || audioBufferRef.current?.duration || 0;
      const currentRate =
        engineModeRef.current === 'worklet'
          ? Math.max(0.25, presetRef.current.speed || 1)
          : Math.max(0.25, nativePlaybackRateRef.current || 1);

      let resumePosSec: number;
      if (
        !needsStreamResetRef.current &&
        ctx &&
        ctx.state === 'running' &&
        savedHiddenPos !== null &&
        ctxDelta > 0.05 &&
        clockDrift <= 0.25
      ) {
        resumePosSec = Math.max(0, Math.min(dur, savedHiddenPos + ctxDelta * currentRate));
      } else {
        resumePosSec =
          savedInterruptedPos ??
          savedHiddenPos ??
          Math.max(0, Math.min(dur || currentTimeRef.current, currentTimeRef.current));
      }

      const task = (async () => {
        try {
          if (ctx && ctx.state === 'running' && gainNodeRef.current) {
            const gNow = ctx.currentTime;
            gainNodeRef.current.gain.cancelScheduledValues(gNow);
            gainNodeRef.current.gain.setTargetAtTime(0, gNow, 0.002);
          }

          stopNativeSource(true);
          if (workletNodeRef.current) {
            workletNodeRef.current.port.postMessage({
              type: 'pause',
              seekSample: Math.round(resumePosSec * (sampleRateRef.current || 48000)),
              immediate: true,
            });
          }

          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, isMobileRef.current ? 90 : 40);
          });

          if (!isPlayingRef.current || activeTrackIdRef.current !== targetTrackId) {
            const restoreCtx = audioCtxRef.current;
            if (restoreCtx && restoreCtx.state === 'running' && gainNodeRef.current) {
              gainNodeRef.current.gain.cancelScheduledValues(restoreCtx.currentTime);
              gainNodeRef.current.gain.setValueAtTime(1, restoreCtx.currentTime);
            }
            return;
          }

          if (dur > 0 && resumePosSec >= dur - 0.04) {
            const restoreCtx = audioCtxRef.current;
            if (restoreCtx && restoreCtx.state === 'running' && gainNodeRef.current) {
              gainNodeRef.current.gain.setValueAtTime(1, restoreCtx.currentTime);
            }
            needsStreamResetRef.current = false;
            interruptedPosRef.current = null;
            needsHalFlushOnNextPlayRef.current = false;
            isPlayingRef.current = false;
            setIsPlaying(false);
            commitDiscreteTime(0);
            onTimeUpdatePersistRef.current?.(0);
            onTrackEndedRef.current?.();
            return;
          }

          let activeCtx = audioCtxRef.current;
          if (!activeCtx || activeCtx.state === 'closed') {
            resetAudioGraphRefs(false);
            activeCtx = await ensureAudioGraph(true);
          }

          const flushedCtx = activeCtx ? await flushAudioHardware(activeCtx) : null;
          if (!isPlayingRef.current || activeTrackIdRef.current !== targetTrackId) {
            const restoreCtx = flushedCtx || audioCtxRef.current;
            if (restoreCtx && restoreCtx.state === 'running' && gainNodeRef.current) {
              gainNodeRef.current.gain.cancelScheduledValues(restoreCtx.currentTime);
              gainNodeRef.current.gain.setValueAtTime(1, restoreCtx.currentTime);
            }
            return;
          }

          if (!flushedCtx || flushedCtx.state !== 'running') {
            needsStreamResetRef.current = false;
            interruptedPosRef.current = null;
            needsHalFlushOnNextPlayRef.current = true;
            isPlayingRef.current = false;
            setIsPlaying(false);
            commitDiscreteTime(resumePosSec);
            onTimeUpdatePersistRef.current?.(resumePosSec);
            return;
          }

          let entry = decodedCacheRef.current.get(targetTrackId);
          if (!entry && audioBufferRef.current) {
            entry = makeCachedEntryFromBuffer(audioBufferRef.current);
          }
          if (!entry) {
            entry = (await getOrDecodeTrack(targetTrackId, flushedCtx)) ?? undefined;
          }
          if (!entry || !isPlayingRef.current || activeTrackIdRef.current !== targetTrackId) {
            if (gainNodeRef.current) {
              gainNodeRef.current.gain.setValueAtTime(1, flushedCtx.currentTime);
            }
            return;
          }

          needsStreamResetRef.current = false;
          interruptedPosRef.current = null;
          needsHalFlushOnNextPlayRef.current = false;

          if (gainNodeRef.current) {
            const gNow = flushedCtx.currentTime;
            gainNodeRef.current.gain.cancelScheduledValues(gNow);
            gainNodeRef.current.gain.setValueAtTime(0.001, gNow);
            gainNodeRef.current.gain.linearRampToValueAtTime(1, gNow + 0.018);
          }

          commitDiscreteTime(resumePosSec);
          const useNaturalNow = isNaturalPlaybackPreset(presetRef.current);
          const activeWorklet = useNaturalNow
            ? null
            : workletNodeRef.current ?? (await ensureWorkletNode(flushedCtx));
          if (!isPlayingRef.current || activeTrackIdRef.current !== targetTrackId) {
            return;
          }
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            interruptedPosRef.current = resumePosSec;
            needsStreamResetRef.current = true;
            needsHalFlushOnNextPlayRef.current = true;
            return;
          }
          if (useNaturalNow || !activeWorklet) {
            setEngineRoutingGains('native', false);
            startNativeSource(flushedCtx, entry.buffer, resumePosSec, presetRef.current.speed, 16);
          } else {
            setEngineRoutingGains('worklet', false);
            const startSample = Math.round(resumePosSec * entry.buffer.sampleRate);
            if (loadedWorkletIdRef.current !== targetTrackId) {
              postLoadToWorklet(targetTrackId, entry, startSample, {
                autoPlay: true,
                quickFade: true,
                preset: presetRef.current,
              });
            } else {
              workletAnchorSecRef.current = resumePosSec;
              workletAnchorPerfMsRef.current = performance.now();
              activeWorklet.port.postMessage({
                type: 'play',
                fromSample: startSample,
                quickFade: true,
              });
            }
            syncWorkletParams(presetRef.current);
          }
        } catch {
          needsHalFlushOnNextPlayRef.current = true;
          isPlayingRef.current = false;
          setIsPlaying(false);
          commitDiscreteTime(resumePosSec);
        } finally {
          recoveryInFlightRef.current = null;
        }
      })();

      recoveryInFlightRef.current = task;
      return task;
    },
    [
      commitDiscreteTime,
      ensureAudioGraph,
      ensureWorkletNode,
      flushAudioHardware,
      getOrDecodeTrack,
      postLoadToWorklet,
      resetAudioGraphRefs,
      setEngineRoutingGains,
      startNativeSource,
      stopNativeSource,
      syncWorkletParams,
    ]
  );

  // Snapshot & recover Mobile/Android WebView AudioContext cleanly across app switches & interruptions
  useEffect(() => {
    if (typeof document === 'undefined') return;

    const snapshotBackgroundExit = () => {
      wentToBackgroundRef.current = true;
      const ctx = audioCtxRef.current;
      if (hiddenAtMsRef.current === null) {
        hiddenAtMsRef.current = Date.now();
      }
      if (ctx && hiddenCtxTimeRef.current === null) {
        hiddenCtxTimeRef.current = ctx.currentTime;
      }
      if (isPlayingRef.current) {
        if (hiddenPosRef.current === null) {
          hiddenPosRef.current = getExactPlaybackPos();
        }
        cancelScheduledNextNative();
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        snapshotBackgroundExit();
      } else {
        void recoverAudioOnForeground(false);
      }
    };
    const onPageShow = () => {
      if (document.visibilityState === 'visible') {
        void recoverAudioOnForeground(false);
      }
    };
    const onFocus = () => {
      if (document.visibilityState === 'visible') {
        void recoverAudioOnForeground(false);
      }
    };
    const onNativeResume = () => {
      void recoverAudioOnForeground(true);
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', snapshotBackgroundExit);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('focus', onFocus);
    window.addEventListener('rivera-native-pause', snapshotBackgroundExit);
    window.addEventListener('rivera-native-resume', onNativeResume);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', snapshotBackgroundExit);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('rivera-native-pause', snapshotBackgroundExit);
      window.removeEventListener('rivera-native-resume', onNativeResume);
    };
  }, [cancelScheduledNextNative, getExactPlaybackPos, recoverAudioOnForeground]);

  // Load & decode AudioBuffer whenever trackId changes
  useEffect(() => {
    if (deferLoad && trackId) {
      return;
    }
    let cancelled = false;
    const existingCtx = audioCtxRef.current;
    const cachedEntry = existingCtx && trackId ? decodedCacheRef.current.get(trackId) : undefined;

    // Fast-path A1: Native hardware clock already promoted seamlessly into next track
    if (trackId && nativePromotedIdRef.current === trackId) {
      nativePromotedIdRef.current = null;
      if (autoPlayOnLoadRef) autoPlayOnLoadRef.current = false;
      if (cachedEntry) {
        decodedCacheRef.current.delete(trackId);
        decodedCacheRef.current.set(trackId, cachedEntry);
        applyDecodedEntryMeta(cachedEntry);
      }
      setIsLoadingAudio(false);
      hasPlayedInSessionRef.current = true;
      isPlayingRef.current = true;
      setIsPlaying(true);
      commitDiscreteTime(0);
      return () => {
        cancelled = true;
      };
    }

    // Fast-path A2: Worklet already auto-advanced seamlessly into this track at sample 0
    if (trackId && workletPromotedIdRef.current === trackId) {
      workletPromotedIdRef.current = null;
      if (autoPlayOnLoadRef) autoPlayOnLoadRef.current = false;
      stopNativeSource(true);
      if (cachedEntry) {
        decodedCacheRef.current.delete(trackId);
        decodedCacheRef.current.set(trackId, cachedEntry);
        applyDecodedEntryMeta(cachedEntry);
        setIsLoadingAudio(false);
        workletAnchorSecRef.current = 0;
        workletAnchorPerfMsRef.current = performance.now();
        commitDiscreteTime(0);
        hasPlayedInSessionRef.current = true;
        isPlayingRef.current = true;
        setIsPlaying(true);
        syncWorkletParams(presetRef.current);
        return () => {
          cancelled = true;
        };
      }
      if (existingCtx) {
        setIsLoadingAudio(true);
        getOrDecodeTrack(trackId, existingCtx)
          .then((entry) => {
            if (cancelled || !entry) return;
            applyDecodedEntryMeta(entry);
            syncWorkletParams(presetRef.current);
          })
          .finally(() => {
            if (!cancelled) setIsLoadingAudio(false);
          });
        return () => {
          cancelled = true;
        };
      }
    }

    stopNativeSource(true);

    if (!trackId) {
      workletPromotedIdRef.current = null;
      nativePromotedIdRef.current = null;
      loadedBufferTrackIdRef.current = null;
      loadedWorkletIdRef.current = null;
      stagedWorkletIdRef.current = null;
      isPlayingRef.current = false;
      setIsPlaying(false);
      if (workletNodeRef.current) {
        workletNodeRef.current.port.postMessage({ type: 'pause', seekSample: 0, immediate: true });
        workletNodeRef.current.port.postMessage({ type: 'clearStaged' });
      }
      setIsLoadingAudio(false);
      setPeaks(new Float32Array(0));
      setAudioBuffer(null);
      audioBufferRef.current = null;
      durationRef.current = 0;
      setDuration(0);
      commitDiscreteTime(0);
      return;
    }

    // Fast-path B: Manual switch to pre-staged next track inside Worklet
    const useWorkletForTrack = Boolean(
      workletNodeRef.current && !isNaturalPlaybackPreset(presetRef.current)
    );
    const isStagedHit = Boolean(
      useWorkletForTrack &&
        workletNodeRef.current &&
        existingCtx &&
        cachedEntry &&
        stagedWorkletIdRef.current === trackId
    );
    const canSyncStartLoaded = Boolean(
      existingCtx &&
        existingCtx.state === 'running' &&
        !needsHalFlushOnNextPlayRef.current &&
        !needsStreamResetRef.current
    );
    const shouldAutoPlayStaged = Boolean(autoPlayOnLoadRef?.current);
    if (
      canSyncStartLoaded &&
      isStagedHit &&
      cachedEntry &&
      shouldAutoPlayStaged &&
      workletNodeRef.current &&
      existingCtx
    ) {
      if (autoPlayOnLoadRef) autoPlayOnLoadRef.current = false;
      stagedWorkletIdRef.current = null;
      decodedCacheRef.current.delete(trackId);
      decodedCacheRef.current.set(trackId, cachedEntry);

      applyDecodedEntryMeta(cachedEntry);
      setIsLoadingAudio(false);
      setEngineRoutingGains('worklet', false);
      workletAnchorSecRef.current = 0;
      workletAnchorPerfMsRef.current = performance.now();
      commitDiscreteTime(0);

      const p = presetRef.current;
      workletNodeRef.current.port.postMessage({
        type: 'playStaged',
        id: trackId,
        fromSample: 0,
        speed: Math.max(0.25, Math.min(2.5, p.speed)),
        semitones: p.pitchSemitones + p.pitchCents / 100,
      });
      if (gainNodeRef.current && existingCtx) {
        gainNodeRef.current.gain.cancelScheduledValues(existingCtx.currentTime);
        gainNodeRef.current.gain.setValueAtTime(1, existingCtx.currentTime);
      }
      syncWorkletParams(p);
      loadedBufferTrackIdRef.current = trackId;
      loadedWorkletIdRef.current = trackId;
      needsHalFlushOnNextPlayRef.current = false;
      needsStreamResetRef.current = false;
      interruptedPosRef.current = null;
      hasPlayedInSessionRef.current = true;
      isPlayingRef.current = true;
      setIsPlaying(true);
      return () => {
        cancelled = true;
      };
    }

    const applyLoadedEntry = (ctx: AudioContext, entry: CachedDecodedAudio) => {
      const { buffer: decoded } = entry;
      loadedBufferTrackIdRef.current = trackId;
      audioBufferRef.current = decoded;
      sampleRateRef.current = decoded.sampleRate;
      durationRef.current = decoded.duration;

      const shouldAutoPlay = Boolean(autoPlayOnLoadRef?.current);
      if (shouldAutoPlay && autoPlayOnLoadRef) {
        autoPlayOnLoadRef.current = false;
      }

      const startPos = shouldAutoPlay
        ? 0
        : Math.min(presetRef.current.lastPosition || 0, Math.max(0, decoded.duration - 0.1));

      if (stagedWorkletIdRef.current === trackId) {
        stagedWorkletIdRef.current = null;
      }

      applyDecodedEntryMeta(entry);
      commitDiscreteTime(startPos);

      const startEntryPlayback = (readyCtx: AudioContext) => {
        if (cancelled || activeTrackIdRef.current !== trackId) return;
        const useNativeNow = !workletNodeRef.current || isNaturalPlaybackPreset(presetRef.current);
        if (gainNodeRef.current) {
          gainNodeRef.current.gain.cancelScheduledValues(readyCtx.currentTime);
          gainNodeRef.current.gain.setValueAtTime(1, readyCtx.currentTime);
        }
        if (useNativeNow) {
          if (workletNodeRef.current) {
            workletNodeRef.current.port.postMessage({ type: 'pause', seekSample: 0, immediate: true });
          }
          setEngineRoutingGains('native', false);
          startNativeSource(readyCtx, decoded, startPos, presetRef.current.speed);
        } else if (workletNodeRef.current) {
          setEngineRoutingGains('worklet', false);
          const startSample = Math.round(startPos * decoded.sampleRate);
          postLoadToWorklet(trackId, entry, startSample, {
            autoPlay: true,
            preset: presetRef.current,
          });
          syncWorkletParams(presetRef.current);
        }
        needsHalFlushOnNextPlayRef.current = false;
        needsStreamResetRef.current = false;
        interruptedPosRef.current = null;
        hasPlayedInSessionRef.current = true;
        isPlayingRef.current = true;
        setIsPlaying(true);
      };

      if (!shouldAutoPlay) {
        const useNativeNow = !workletNodeRef.current || isNaturalPlaybackPreset(presetRef.current);
        if (useNativeNow) {
          if (workletNodeRef.current) {
            workletNodeRef.current.port.postMessage({ type: 'pause', seekSample: 0, immediate: true });
          }
          setEngineRoutingGains('native', false);
        } else if (workletNodeRef.current) {
          setEngineRoutingGains('worklet', false);
          const startSample = Math.round(startPos * decoded.sampleRate);
          postLoadToWorklet(trackId, entry, startSample, {
            autoPlay: false,
            preset: presetRef.current,
          });
          syncWorkletParams(presetRef.current);
        }
        isPlayingRef.current = false;
        setIsPlaying(false);
        return;
      }

      const needsWakeOrFlush =
        ctx.state !== 'running' ||
        needsHalFlushOnNextPlayRef.current ||
        needsStreamResetRef.current;

      if (!needsWakeOrFlush) {
        startEntryPlayback(ctx);
        return;
      }

      const pendingResume = ctx.state !== 'running' ? resumeAudioContextSafe(ctx) : null;
      void (async () => {
        try {
          if (pendingResume) await pendingResume;
          if (cancelled || activeTrackIdRef.current !== trackId) return;
          let readyCtx: AudioContext | null = ctx;
          if (needsHalFlushOnNextPlayRef.current || needsStreamResetRef.current) {
            readyCtx = await flushAudioHardware(ctx);
          } else if (ctx.state !== 'running') {
            const ok = await resumeAudioContextSafe(ctx);
            readyCtx = ok ? ctx : null;
          }
          if (cancelled || activeTrackIdRef.current !== trackId) return;
          if (!readyCtx || readyCtx.state !== 'running') {
            isPlayingRef.current = false;
            setIsPlaying(false);
            return;
          }
          startEntryPlayback(readyCtx);
        } catch {
          if (!cancelled) {
            isPlayingRef.current = false;
            setIsPlaying(false);
          }
        }
      })();
    };

    const needsWorkletForPreset = !isNaturalPlaybackPreset(presetRef.current);
    if (existingCtx && cachedEntry && (!needsWorkletForPreset || workletNodeRef.current)) {
      decodedCacheRef.current.delete(trackId);
      decodedCacheRef.current.set(trackId, cachedEntry);
      setIsLoadingAudio(false);
      applyLoadedEntry(existingCtx, cachedEntry);
      return () => {
        cancelled = true;
      };
    }

    loadedBufferTrackIdRef.current = null;
    audioBufferRef.current = null;
    isPlayingRef.current = false;
    setIsPlaying(false);
    if (workletNodeRef.current) {
      workletNodeRef.current.port.postMessage({ type: 'pause', seekSample: 0, immediate: true });
    }

    const load = async () => {
      setIsLoadingAudio(true);
      try {
        const ctx = await ensureAudioGraph(false);
        if (cancelled) return;

        if (!isNaturalPlaybackPreset(presetRef.current) && !workletNodeRef.current) {
          await ensureWorkletNode(ctx);
          if (cancelled) return;
        }

        const entry = await getOrDecodeTrack(trackId, ctx);
        if (cancelled) return;
        if (!entry) {
          if (autoPlayOnLoadRef) autoPlayOnLoadRef.current = false;
          return;
        }

        if (!isNaturalPlaybackPreset(presetRef.current) && !workletNodeRef.current) {
          await ensureWorkletNode(ctx);
          if (cancelled) return;
        }

        applyLoadedEntry(ctx, entry);
      } catch {
        if (autoPlayOnLoadRef) autoPlayOnLoadRef.current = false;
      } finally {
        if (!cancelled) setIsLoadingAudio(false);
      }
    };

    load();

    return () => {
      cancelled = true;
    };
  }, [
    trackId,
    deferLoad,
    autoPlayOnLoadRef,
    applyDecodedEntryMeta,
    commitDiscreteTime,
    ensureAudioGraph,
    ensureWorkletNode,
    flushAudioHardware,
    getOrDecodeTrack,
    postLoadToWorklet,
    setEngineRoutingGains,
    startNativeSource,
    stopNativeSource,
    syncWorkletParams,
  ]);

  // Gentle pre-warm for immediate next track ONLY when Auto-Advance is active (avoids audio thread spikes on song start)
  useEffect(() => {
    if (deferLoad || !trackId || isLoadingAudio) return;

    if (!nextTrackId || nextTrackId === trackId) {
      if (workletNodeRef.current && stagedWorkletIdRef.current) {
        workletNodeRef.current.port.postMessage({ type: 'clearStaged' });
        stagedWorkletIdRef.current = null;
      }
      return;
    }

    if (!autoAdvance) {
      if (workletNodeRef.current && stagedWorkletIdRef.current) {
        workletNodeRef.current.port.postMessage({ type: 'clearStaged' });
        stagedWorkletIdRef.current = null;
      }
      return;
    }

    let cancelled = false;
    const cooldownRemaining = Math.max(0, foregroundCooldownUntilRef.current - Date.now());
    const delayMs = Math.max(isPlaying ? 2200 : 1400, cooldownRemaining + 250);
    const timerId = window.setTimeout(async () => {
      try {
        if (cancelled || recoveryInFlightRef.current) return;
        const ctx = audioCtxRef.current ?? (await ensureAudioGraph(false));
        if (!ctx || cancelled || activeTrackIdRef.current !== trackId) return;

        const nextEntry = await getOrDecodeTrack(nextTrackId, ctx);
        if (cancelled || !nextEntry || activeTrackIdRef.current !== trackId) return;

        // Only load/transfer Worklet channels if Worklet will actually be used for next track
        const needsWorkletStage =
          engineModeRef.current === 'worklet' || !isNaturalPlaybackPreset(nextPresetRef.current);
        const worklet = needsWorkletStage
          ? workletNodeRef.current ?? (await ensureWorkletNode(ctx))
          : null;
        if (cancelled || !worklet || activeTrackIdRef.current !== trackId) return;

        if (stagedWorkletIdRef.current !== nextTrackId) {
          const { ch0Copy, ch1Copy, transfer } = cloneWorkletChannels(nextEntry);
          const np = nextPresetRef.current;

          worklet.port.postMessage(
            {
              type: 'stageNext',
              id: nextTrackId,
              ch0: ch0Copy,
              ch1: ch1Copy,
              sampleRate: nextEntry.buffer.sampleRate,
              speed: np ? Math.max(0.25, Math.min(2.5, np.speed)) : 1,
              semitones: np ? np.pitchSemitones + np.pitchCents / 100 : 0,
            },
            transfer
          );
          stagedWorkletIdRef.current = nextTrackId;
          syncWorkletParams(presetRef.current);
        }
      } catch {
        // Ignore background staging failures
      }
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
    };
  }, [
    deferLoad,
    trackId,
    isLoadingAudio,
    isPlaying,
    autoAdvance,
    nextTrackId,
    ensureAudioGraph,
    ensureWorkletNode,
    getOrDecodeTrack,
    syncWorkletParams,
  ]);

  // Real-time speed, pitch, auto-advance, and seamless Native -> Worklet handoff if Pitch/BPM edited live
  useEffect(() => {
    const worklet = workletNodeRef.current;
    const ctx = audioCtxRef.current;
    const nowPreset = presetRef.current;
    const needsWorklet = !isNaturalPlaybackPreset(nowPreset);

    const performNativeToWorkletHandoff = (readyWorklet: AudioWorkletNode, activeCtx: AudioContext) => {
      if (!audioBufferRef.current || !activeTrackIdRef.current) return;
      const pNow = presetRef.current;
      const dur = durationRef.current || audioBufferRef.current.duration;
      const rate = Math.max(0.25, nativePlaybackRateRef.current || 1);
      const elapsed = Math.max(0, activeCtx.currentTime - nativeStartCtxTimeRef.current);
      const exactSec = Math.max(0, Math.min(dur, nativeOffsetSecRef.current + elapsed * rate));
      const activeId = activeTrackIdRef.current;
      const cached =
        decodedCacheRef.current.get(activeId) ?? makeCachedEntryFromBuffer(audioBufferRef.current);
      const startSample = Math.round(exactSec * cached.buffer.sampleRate);

      cancelScheduledNextNative();

      if (loadedWorkletIdRef.current === activeId) {
        readyWorklet.port.postMessage({
          type: 'play',
          fromSample: startSample,
          quickFade: true,
        });
        syncWorkletParams(pNow);
        workletAnchorSecRef.current = exactSec;
        workletAnchorPerfMsRef.current = performance.now();
      } else {
        postLoadToWorklet(activeId, cached, startSample, {
          autoPlay: true,
          quickFade: true,
          preset: pNow,
        });
        syncWorkletParams(pNow);
      }

      setEngineRoutingGains('worklet', true);

      if (nativeStopCleanupTimerRef.current !== null) {
        window.clearTimeout(nativeStopCleanupTimerRef.current);
      }
      nativeStopCleanupTimerRef.current = window.setTimeout(() => {
        nativeStopCleanupTimerRef.current = null;
        if (engineModeRef.current === 'worklet') {
          stopNativeSource(true);
        }
      }, 65);
    };

    if (needsWorklet && ctx && !worklet) {
      let cancelledLazy = false;
      ensureWorkletNode(ctx)
        .then((loadedWorklet) => {
          if (cancelledLazy || !loadedWorklet || audioCtxRef.current !== ctx) return;
          if (isNaturalPlaybackPreset(presetRef.current)) return;

          if (isPlayingRef.current && engineModeRef.current === 'native') {
            performNativeToWorkletHandoff(loadedWorklet, ctx);
          } else if (
            !isPlayingRef.current &&
            activeTrackIdRef.current &&
            audioBufferRef.current
          ) {
            const activeId = activeTrackIdRef.current;
            const cached =
              decodedCacheRef.current.get(activeId) ??
              makeCachedEntryFromBuffer(audioBufferRef.current);
            const startSample = Math.round(currentTimeRef.current * cached.buffer.sampleRate);
            setEngineRoutingGains('worklet', false);
            postLoadToWorklet(activeId, cached, startSample, {
              autoPlay: false,
              preset: presetRef.current,
            });
            syncWorkletParams(presetRef.current);
          }
        })
        .catch(() => {});

      return () => {
        cancelledLazy = true;
      };
    }

    if (isPlayingRef.current && engineModeRef.current === 'native' && needsWorklet && worklet && ctx) {
      performNativeToWorkletHandoff(worklet, ctx);
      return;
    }

    syncWorkletParams(nowPreset);
    if (!worklet && nativeSourceRef.current && ctx) {
      const nextRate = Math.max(0.25, Math.min(2.5, nowPreset.speed));
      if (Math.abs(nextRate - nativePlaybackRateRef.current) > 0.0002) {
        const nowCtx = ctx.currentTime;
        const dur = durationRef.current || audioBufferRef.current?.duration || 0;
        const elapsed = Math.max(0, nowCtx - nativeStartCtxTimeRef.current);
        nativeOffsetSecRef.current = Math.min(
          dur,
          nativeOffsetSecRef.current + elapsed * (nativePlaybackRateRef.current || 1)
        );
        nativeStartCtxTimeRef.current = nowCtx;
        nativePlaybackRateRef.current = nextRate;
        nativeSourceRef.current.playbackRate.value = nextRate;
      }
    }
  }, [
    preset.speed,
    preset.pitchSemitones,
    preset.pitchCents,
    autoAdvance,
    nextPreset?.speed,
    nextPreset?.pitchSemitones,
    nextPreset?.pitchCents,
    cancelScheduledNextNative,
    ensureWorkletNode,
    postLoadToWorklet,
    setEngineRoutingGains,
    stopNativeSource,
    syncWorkletParams,
  ]);

  // Real-time L/R levels and clickless L/R channel swap via smooth gain ramps
  useEffect(() => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const now = ctx.currentTime;

    const vL = Math.max(0, Math.min(1.5, preset.volumeL ?? 1));
    const vR = Math.max(0, Math.min(1.5, preset.volumeR ?? 1));
    const swap = Boolean(settings.swapLR);

    if (gainLLRef.current) {
      gainLLRef.current.gain.setTargetAtTime(swap ? 0 : vL, now, 0.012);
    }
    if (gainLRRef.current) {
      gainLRRef.current.gain.setTargetAtTime(swap ? vL : 0, now, 0.012);
    }
    if (gainRLRef.current) {
      gainRLRef.current.gain.setTargetAtTime(swap ? vR : 0, now, 0.012);
    }
    if (gainRRRef.current) {
      gainRRRef.current.gain.setTargetAtTime(swap ? 0 : vR, now, 0.012);
    }
  }, [preset.volumeL, preset.volumeR, settings.swapLR]);

  const seekTo = useCallback(
    (sec: number) => {
      const dur = durationRef.current || 0;
      const target = Math.max(0, Math.min(dur, sec));
      commitDiscreteTime(target);
      cancelScheduledNextNative();

      if (engineModeRef.current === 'worklet' && workletNodeRef.current) {
        workletAnchorSecRef.current = target;
        workletAnchorPerfMsRef.current = performance.now();
        workletNodeRef.current.port.postMessage({
          type: 'seek',
          sample: Math.round(target * (sampleRateRef.current || 48000)),
        });
      } else if (isPlayingRef.current && audioCtxRef.current && audioBufferRef.current) {
        startNativeSource(audioCtxRef.current, audioBufferRef.current, target, presetRef.current.speed);
      }

      onTimeUpdatePersistRef.current?.(target);
    },
    [cancelScheduledNextNative, commitDiscreteTime, startNativeSource]
  );

  const play = useCallback(
    async (startAtSec?: number) => {
      const reqId = ++playReqSeqRef.current;
      const targetTrackId = activeTrackIdRef.current;
      let existingCtx = audioCtxRef.current;
      if (existingCtx && (existingCtx.state as string) === 'closed') {
        resetAudioGraphRefs(false);
        existingCtx = null;
      }

      // Synchronously start context resume inside the user gesture token before any await
      const pendingGestureResume =
        existingCtx && existingCtx.state !== 'running'
          ? resumeAudioContextSafe(existingCtx)
          : null;

      const readyWorklet = workletNodeRef.current;
      const preferNative = !readyWorklet || isNaturalPlaybackPreset(presetRef.current);
      const canUseImmediateSyncPath = Boolean(
        existingCtx &&
          existingCtx.state === 'running' &&
          !needsHalFlushOnNextPlayRef.current &&
          !needsStreamResetRef.current &&
          !recoveryInFlightRef.current
      );

      // Zero-latency synchronous play dispatch in Native C++ mode when AudioContext HAL is already healthy
      if (
        canUseImmediateSyncPath &&
        existingCtx &&
        preferNative &&
        audioBufferRef.current &&
        targetTrackId &&
        loadedBufferTrackIdRef.current === targetTrackId
      ) {
        if (!silentUnlockedRef.current) {
          silentUnlockedRef.current = true;
          playSilentAudioUnlock(existingCtx);
        }
        if (readyWorklet) {
          readyWorklet.port.postMessage({ type: 'pause', seekSample: 0, immediate: true });
        }
        if (gainNodeRef.current) {
          gainNodeRef.current.gain.cancelScheduledValues(existingCtx.currentTime);
          gainNodeRef.current.gain.setValueAtTime(1, existingCtx.currentTime);
        }

        const dur = durationRef.current || audioBufferRef.current.duration;
        const targetPos =
          typeof startAtSec === 'number'
            ? Math.max(0, Math.min(dur, startAtSec))
            : currentTimeRef.current;
        commitDiscreteTime(targetPos);
        setEngineRoutingGains('native', false);
        startNativeSource(existingCtx, audioBufferRef.current, targetPos, presetRef.current.speed);
        needsHalFlushOnNextPlayRef.current = false;
        needsStreamResetRef.current = false;
        interruptedPosRef.current = null;
        hasPlayedInSessionRef.current = true;
        isPlayingRef.current = true;
        setIsPlaying(true);
        return;
      }

      // Zero-latency synchronous play dispatch in Worklet mode when AudioContext HAL is already healthy
      if (
        canUseImmediateSyncPath &&
        existingCtx &&
        !preferNative &&
        readyWorklet &&
        targetTrackId &&
        loadedWorkletIdRef.current === targetTrackId
      ) {
        stopNativeSource(true);
        if (!silentUnlockedRef.current) {
          silentUnlockedRef.current = true;
          playSilentAudioUnlock(existingCtx);
        }
        if (gainNodeRef.current) {
          gainNodeRef.current.gain.cancelScheduledValues(existingCtx.currentTime);
          gainNodeRef.current.gain.setValueAtTime(1, existingCtx.currentTime);
        }
        const dur = durationRef.current || 0;
        const targetPos =
          typeof startAtSec === 'number'
            ? Math.max(0, Math.min(dur, startAtSec))
            : currentTimeRef.current;
        commitDiscreteTime(targetPos);
        setEngineRoutingGains('worklet', false);
        workletAnchorSecRef.current = targetPos;
        workletAnchorPerfMsRef.current = performance.now();

        syncWorkletParams(presetRef.current);
        readyWorklet.port.postMessage({
          type: 'play',
          fromSample: Math.round(targetPos * (sampleRateRef.current || 48000)),
        });
        needsHalFlushOnNextPlayRef.current = false;
        needsStreamResetRef.current = false;
        interruptedPosRef.current = null;
        hasPlayedInSessionRef.current = true;
        isPlayingRef.current = true;
        setIsPlaying(true);
        return;
      }

      try {
        if (pendingGestureResume) {
          await pendingGestureResume;
          if (reqId !== playReqSeqRef.current || activeTrackIdRef.current !== targetTrackId) return;
        }

        let ctx = await ensureAudioGraph(true);
        if (reqId !== playReqSeqRef.current || activeTrackIdRef.current !== targetTrackId) return;

        if (needsHalFlushOnNextPlayRef.current || needsStreamResetRef.current) {
          const flushed = await flushAudioHardware(ctx);
          if (!flushed) {
            isPlayingRef.current = false;
            setIsPlaying(false);
            return;
          }
          ctx = flushed;
          if (reqId !== playReqSeqRef.current || activeTrackIdRef.current !== targetTrackId) return;
        } else if (ctx.state !== 'running') {
          const resumed = await resumeAudioContextSafe(ctx);
          if (!resumed) {
            isPlayingRef.current = false;
            setIsPlaying(false);
            return;
          }
          if (reqId !== playReqSeqRef.current || activeTrackIdRef.current !== targetTrackId) return;
        }

        if (!silentUnlockedRef.current) {
          silentUnlockedRef.current = true;
          playSilentAudioUnlock(ctx);
        }

        const useNaturalNow = isNaturalPlaybackPreset(presetRef.current);
        const workletPromise =
          !useNaturalNow && !workletNodeRef.current ? ensureWorkletNode(ctx) : null;

        let entry = targetTrackId ? decodedCacheRef.current.get(targetTrackId) : undefined;
        if (targetTrackId && (!audioBufferRef.current || !entry)) {
          const decodedEntry = await getOrDecodeTrack(targetTrackId, ctx);
          if (
            reqId !== playReqSeqRef.current ||
            !decodedEntry ||
            activeTrackIdRef.current !== targetTrackId
          ) {
            return;
          }
          entry = decodedEntry;
          applyDecodedEntryMeta(decodedEntry);
        }

        const activeWorklet = useNaturalNow
          ? null
          : workletPromise
            ? await workletPromise
            : workletNodeRef.current ?? (await ensureWorkletNode(ctx));
        if (reqId !== playReqSeqRef.current || activeTrackIdRef.current !== targetTrackId) return;

        if (!entry && audioBufferRef.current) {
          entry = makeCachedEntryFromBuffer(audioBufferRef.current);
        }
        if (!entry || !targetTrackId) return;

        const dur = durationRef.current || entry.buffer.duration;
        const targetPos =
          typeof startAtSec === 'number'
            ? Math.max(0, Math.min(dur, startAtSec))
            : currentTimeRef.current;

        if (gainNodeRef.current) {
          gainNodeRef.current.gain.cancelScheduledValues(ctx.currentTime);
          gainNodeRef.current.gain.setValueAtTime(1, ctx.currentTime);
        }
        commitDiscreteTime(targetPos);

        if (useNaturalNow || !activeWorklet) {
          if (workletNodeRef.current) {
            workletNodeRef.current.port.postMessage({ type: 'pause', seekSample: 0, immediate: true });
          }
          setEngineRoutingGains('native', false);
          startNativeSource(ctx, entry.buffer, targetPos, presetRef.current.speed);
        } else {
          stopNativeSource(true);
          setEngineRoutingGains('worklet', false);
          const startSample = Math.round(targetPos * entry.buffer.sampleRate);
          if (loadedWorkletIdRef.current !== targetTrackId) {
            postLoadToWorklet(targetTrackId, entry, startSample, {
              autoPlay: true,
              preset: presetRef.current,
            });
          } else {
            workletAnchorSecRef.current = targetPos;
            workletAnchorPerfMsRef.current = performance.now();
            activeWorklet.port.postMessage({
              type: 'play',
              fromSample: startSample,
            });
          }
          syncWorkletParams(presetRef.current);
        }

        needsHalFlushOnNextPlayRef.current = false;
        needsStreamResetRef.current = false;
        interruptedPosRef.current = null;
        hasPlayedInSessionRef.current = true;
        isPlayingRef.current = true;
        setIsPlaying(true);
      } catch {
        isPlayingRef.current = false;
        setIsPlaying(false);
      }
    },
    [
      applyDecodedEntryMeta,
      commitDiscreteTime,
      ensureAudioGraph,
      ensureWorkletNode,
      flushAudioHardware,
      getOrDecodeTrack,
      postLoadToWorklet,
      resetAudioGraphRefs,
      setEngineRoutingGains,
      startNativeSource,
      stopNativeSource,
      syncWorkletParams,
    ]
  );

  const pause = useCallback(() => {
    playReqSeqRef.current++;
    if (autoPlayOnLoadRef) {
      autoPlayOnLoadRef.current = false;
    }

    let nextPos = currentTimeRef.current;
    if (
      engineModeRef.current === 'native' &&
      audioCtxRef.current &&
      nativeSourceRef.current &&
      isPlayingRef.current
    ) {
      const rate = Math.max(0.25, nativePlaybackRateRef.current || 1);
      const elapsed = Math.max(0, audioCtxRef.current.currentTime - nativeStartCtxTimeRef.current);
      nextPos = Math.min(durationRef.current || 0, nativeOffsetSecRef.current + elapsed * rate);
    }

    stopNativeSource(true);
    isPlayingRef.current = false;
    setIsPlaying(false);

    if (workletNodeRef.current) {
      workletNodeRef.current.port.postMessage({
        type: 'pause',
        seekSample: Math.round(nextPos * (sampleRateRef.current || 48000)),
      });
    }

    commitDiscreteTime(nextPos);
    onTimeUpdatePersistRef.current?.(nextPos);
  }, [autoPlayOnLoadRef, commitDiscreteTime, stopNativeSource]);

  const stop = useCallback(() => {
    playReqSeqRef.current++;
    if (autoPlayOnLoadRef) {
      autoPlayOnLoadRef.current = false;
    }
    stopNativeSource(true);
    isPlayingRef.current = false;
    setIsPlaying(false);

    if (workletNodeRef.current) {
      workletNodeRef.current.port.postMessage({
        type: 'pause',
        seekSample: 0,
      });
    }

    workletAnchorSecRef.current = 0;
    commitDiscreteTime(0);
    onTimeUpdatePersistRef.current?.(0);
  }, [autoPlayOnLoadRef, commitDiscreteTime, stopNativeSource]);

  // High-smoothness animation loop updating canvas/timecode via ref listeners WITHOUT triggering <App> re-renders
  useEffect(() => {
    if (!isPlaying) return;

    let rafId: number;
    const tick = (now: number) => {
      const ctx = audioCtxRef.current;
      const dur = durationRef.current || 0;
      const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible';

      if (engineModeRef.current === 'native' && ctx && nativeSourceRef.current) {
        const rate = Math.max(0.25, nativePlaybackRateRef.current || 1);
        const elapsed = Math.max(0, ctx.currentTime - nativeStartCtxTimeRef.current);
        const nowPos = Math.min(dur, nativeOffsetSecRef.current + elapsed * rate);
        if (isVisible) {
          notifyTimeListeners(nowPos);
        } else {
          currentTimeRef.current = nowPos;
        }

        // Schedule next track cleanly on hardware audio clock ~1.2s before track end for 0.0ms gap auto-advance
        const rem = dur - nowPos;
        const nextId = nextTrackIdRef.current;
        if (
          rem > 0.05 &&
          rem <= 1.25 &&
          autoAdvancePropRef.current &&
          nextId &&
          !scheduledNextNativeRef.current &&
          isNaturalPlaybackPreset(nextPresetRef.current)
        ) {
          const nextEntry = decodedCacheRef.current.get(nextId);
          const natGain = nativeGainRef.current;
          if (nextEntry && natGain) {
            const exactEndCtxTime =
              nativeStartCtxTimeRef.current + (dur - nativeOffsetSecRef.current) / rate;
            if (exactEndCtxTime >= ctx.currentTime - 0.02) {
              const nextSrc = ctx.createBufferSource();
              nextSrc.buffer = nextEntry.buffer;
              nextSrc.connect(natGain);
              const startAt = Math.max(ctx.currentTime, exactEndCtxTime);
              nextSrc.start(startAt, 0);
              scheduledNextNativeRef.current = {
                id: nextId,
                source: nextSrc,
                startCtxTime: startAt,
                buffer: nextEntry.buffer,
              };
            }
          }
        }
      } else if (engineModeRef.current === 'worklet' && workletNodeRef.current) {
        const dtSec = Math.min(0.12, Math.max(0, (now - workletAnchorPerfMsRef.current) / 1000));
        const speed = Math.max(0.25, presetRef.current.speed || 1);
        const smoothPos = Math.min(dur, workletAnchorSecRef.current + dtSec * speed);
        if (isVisible) {
          notifyTimeListeners(smoothPos);
        } else {
          currentTimeRef.current = smoothPos;
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, notifyTimeListeners]);

  // Keep stage screen awake during active live playback
  useEffect(() => {
    setPlaybackKeepScreenOn(isPlaying);
    return () => {
      if (isPlaying) {
        setPlaybackKeepScreenOn(false);
      }
    };
  }, [isPlaying]);

  // Cleanup on unmount
  useEffect(() => {
    const timeListeners = timeListenersRef.current;
    const cache = decodedCacheRef.current;
    const inflight = inflightDecodeRef.current;
    return () => {
      setPlaybackKeepScreenOn(false);
      timeListeners.clear();
      cache.clear();
      inflight.clear();
      resetAudioGraphRefs(true);
    };
  }, [resetAudioGraphRefs]);

  return useMemo(
    () => ({
      isPlaying,
      isLoadingAudio,
      currentTime,
      hasPlaybackProgress,
      duration,
      peaks,
      audioBuffer,
      play,
      pause,
      stop,
      seekTo,
      getCurrentTime,
      subscribeTime,
      unlockAudio,
      prewarmTrack,
      prefetchTracks,
      evictTrackCache,
    }),
    [
      isPlaying,
      isLoadingAudio,
      currentTime,
      hasPlaybackProgress,
      duration,
      peaks,
      audioBuffer,
      play,
      pause,
      stop,
      seekTo,
      getCurrentTime,
      subscribeTime,
      unlockAudio,
      prewarmTrack,
      prefetchTracks,
      evictTrackCache,
    ]
  );
}
