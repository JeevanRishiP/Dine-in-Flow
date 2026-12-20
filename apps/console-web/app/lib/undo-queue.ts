export interface UndoQueueEntry {
  id: string;
  label: string;
  secondsLeft: number;
  createdAt: number;
}

export interface UndoToastNotice {
  id: string;
  message: string;
}

export interface ScheduleUndoOptions {
  id?: string;
  label: string;
  delayMs?: number;
  onExecute: () => Promise<void> | void;
  onUndo?: () => void;
}

interface InternalEntry {
  entry: UndoQueueEntry;
  onExecute: () => Promise<void> | void;
  onUndo?: () => void;
  intervalHandle: ReturnType<typeof setInterval>;
}

const pendingMap = new Map<string, InternalEntry>();
const notices: UndoToastNotice[] = [];
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // Ignore subscriber errors
    }
  });
}

function pushNotice(message: string) {
  const id = `notice-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  notices.push({ id, message });
  notify();
  setTimeout(() => {
    const idx = notices.findIndex((n) => n.id === id);
    if (idx >= 0) {
      notices.splice(idx, 1);
      notify();
    }
  }, 2500);
}

/**
 * Schedules a console submit/state-change action after a 3-second Undo grace window.
 * No API mutation executes if `cancelUndoableAction(id)` is called before countdown finishes.
 */
export function scheduleUndoableAction(opts: ScheduleUndoOptions): string {
  const delayMs = opts.delayMs ?? 3000;
  const totalSeconds = Math.max(1, Math.ceil(delayMs / 1000));
  const id =
    opts.id || `undo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  // If re-scheduled with the same explicit id, replace any previous pending item cleanly
  if (pendingMap.has(id)) {
    const existing = pendingMap.get(id)!;
    clearInterval(existing.intervalHandle);
    pendingMap.delete(id);
  }

  const entry: UndoQueueEntry = {
    id,
    label: opts.label,
    secondsLeft: totalSeconds,
    createdAt: Date.now(),
  };

  const intervalHandle = setInterval(() => {
    const current = pendingMap.get(id);
    if (!current) return;
    if (current.entry.secondsLeft <= 1) {
      clearInterval(current.intervalHandle);
      pendingMap.delete(id);
      notify();
      void Promise.resolve(current.onExecute()).catch(() => {
        // Handler reports its own error to console/toast
      });
      return;
    }
    current.entry = {
      ...current.entry,
      secondsLeft: current.entry.secondsLeft - 1,
    };
    notify();
  }, 1000);

  pendingMap.set(id, {
    entry,
    onExecute: opts.onExecute,
    onUndo: opts.onUndo,
    intervalHandle,
  });
  notify();
  return id;
}

export function cancelUndoableAction(id: string): boolean {
  const current = pendingMap.get(id);
  if (!current) return false;
  clearInterval(current.intervalHandle);
  pendingMap.delete(id);
  try {
    current.onUndo?.();
  } finally {
    pushNotice(`↩ Undone: ${current.entry.label}`);
    notify();
  }
  return true;
}

export function getPendingUndoActions(): UndoQueueEntry[] {
  return Array.from(pendingMap.values()).map((item) => item.entry);
}

export function getUndoNotices(): UndoToastNotice[] {
  return [...notices];
}

export function subscribeUndoQueue(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function clearAllPendingUndoActions(): void {
  for (const item of pendingMap.values()) {
    clearInterval(item.intervalHandle);
  }
  pendingMap.clear();
  notices.length = 0;
  notify();
}
