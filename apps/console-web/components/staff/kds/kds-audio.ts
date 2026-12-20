/**
 * Pure Web Audio API KDS Chime Synthesizer & Persistent Preferences
 * SSR-safe, browser-only AudioContext initialization with polite resume().
 */

export interface KdsAudioPrefs {
  muted: boolean;
  volume: number; // 0.0 - 1.0
}

const STORAGE_KEY = 'dineflow_kds_audio_prefs';
const DEFAULT_PREFS: KdsAudioPrefs = { muted: false, volume: 0.7 };

let sharedAudioCtx: AudioContext | null = null;
let fallbackPrefs: KdsAudioPrefs = { ...DEFAULT_PREFS };

function clampVolume(v: unknown): number {
  const num = typeof v === 'number' && Number.isFinite(v) ? v : DEFAULT_PREFS.volume;
  return Math.max(0, Math.min(1, Number(num.toFixed(2))));
}

export function getKdsAudioPrefs(): KdsAudioPrefs {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { ...fallbackPrefs };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...fallbackPrefs };
    const parsed = JSON.parse(raw) as Partial<KdsAudioPrefs>;
    return {
      muted: Boolean(parsed.muted),
      volume: clampVolume(parsed.volume),
    };
  } catch {
    return { ...fallbackPrefs };
  }
}

export function setKdsAudioPrefs(patch: Partial<KdsAudioPrefs>): KdsAudioPrefs {
  const current = getKdsAudioPrefs();
  const next: KdsAudioPrefs = {
    muted: patch.muted !== undefined ? Boolean(patch.muted) : current.muted,
    volume: patch.volume !== undefined ? clampVolume(patch.volume) : current.volume,
  };
  fallbackPrefs = next;
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore quota / privacy mode errors
    }
  }
  return next;
}

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx) {
    try {
      sharedAudioCtx = new AudioCtx();
    } catch {
      return null;
    }
  }
  if (sharedAudioCtx.state === 'suspended') {
    sharedAudioCtx.resume().catch(() => {
      // Autoplay gesture not yet received; safely no-op
    });
  }
  return sharedAudioCtx;
}

function scheduleTone(
  ctx: AudioContext,
  freq: number,
  startOffsetSec: number,
  durationSec: number,
  peakGain: number,
  type: OscillatorType = 'triangle',
): void {
  const start = ctx.currentTime + startOffsetSec;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, start);

  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.001, peakGain), start + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(start);
  osc.stop(start + durationSec + 0.02);
}

function resolvePlaybackGain(volumeOverride?: number): number | null {
  const prefs = getKdsAudioPrefs();
  if (prefs.muted) return null;
  const effectiveVol = volumeOverride !== undefined ? clampVolume(volumeOverride) : prefs.volume;
  if (effectiveVol <= 0) return null;
  return effectiveVol * 0.22;
}

/**
 * Rising two-note chime for standard newly fired KOT tickets.
 */
export function playNewOrderChime(volumeOverride?: number): boolean {
  const gain = resolvePlaybackGain(volumeOverride);
  if (gain === null) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;
  try {
    scheduleTone(ctx, 523.25, 0, 0.18, gain, 'triangle'); // C5
    scheduleTone(ctx, 659.25, 0.14, 0.24, gain * 1.1, 'sine'); // E5
    return true;
  } catch {
    return false;
  }
}

/**
 * Distinct 3-note rising staccato chime when an existing open session adds dishes.
 */
export function playAddOnChime(volumeOverride?: number): boolean {
  const gain = resolvePlaybackGain(volumeOverride);
  if (gain === null) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;
  try {
    scheduleTone(ctx, 783.99, 0, 0.09, gain * 0.95, 'sine'); // G5
    scheduleTone(ctx, 987.77, 0.11, 0.09, gain, 'sine'); // B5
    scheduleTone(ctx, 1174.66, 0.22, 0.16, gain * 1.15, 'triangle'); // D6
    return true;
  } catch {
    return false;
  }
}

/**
 * Low urgent double-pulse chime when an item crosses into RED SLA breach.
 */
export function playSlaBreachChime(volumeOverride?: number): boolean {
  const gain = resolvePlaybackGain(volumeOverride);
  if (gain === null) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;
  try {
    scheduleTone(ctx, 220, 0, 0.18, gain * 1.2, 'sawtooth'); // A3
    scheduleTone(ctx, 207.65, 0.24, 0.22, gain * 1.2, 'sawtooth'); // G#3
    return true;
  } catch {
    return false;
  }
}

/**
 * Gentle two-note pass pickup bell for Captain/Waiter Food Pass when kitchen marks a dish READY.
 */
export function playDishReadyPassChime(volumeOverride?: number): boolean {
  const gain = resolvePlaybackGain(volumeOverride);
  if (gain === null) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;
  try {
    scheduleTone(ctx, 783.99, 0, 0.14, gain * 0.9, 'sine'); // G5
    scheduleTone(ctx, 987.77, 0.12, 0.22, gain * 1.0, 'triangle'); // B5
    return true;
  } catch {
    return false;
  }
}

/**
 * Crisp bright confirmation triad when Cashier POS settles a bill / multi-tender split.
 */
export function playPaymentConfirmedChime(volumeOverride?: number): boolean {
  const gain = resolvePlaybackGain(volumeOverride);
  if (gain === null) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;
  try {
    scheduleTone(ctx, 659.25, 0, 0.1, gain, 'sine'); // E5
    scheduleTone(ctx, 987.77, 0.09, 0.16, gain * 1.1, 'triangle'); // B5
    return true;
  } catch {
    return false;
  }
}

/**
 * Distinct three-note reception bell chime when a diner calls a waiter ("Ask for Water", etc.).
 */
export function playServiceBellChime(volumeOverride?: number): boolean {
  const gain = resolvePlaybackGain(volumeOverride);
  if (gain === null) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;
  try {
    scheduleTone(ctx, 1046.5, 0, 0.16, gain * 1.0, 'sine'); // C6
    scheduleTone(ctx, 1318.51, 0.11, 0.18, gain * 1.05, 'triangle'); // E6
    scheduleTone(ctx, 1567.98, 0.22, 0.26, gain * 1.1, 'sine'); // G6
    return true;
  } catch {
    return false;
  }
}
