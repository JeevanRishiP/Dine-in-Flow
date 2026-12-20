'use client';

import React, { useEffect, useState } from 'react';
import {
  cancelUndoableAction,
  getPendingUndoActions,
  getUndoNotices,
  subscribeUndoQueue,
  type UndoQueueEntry,
  type UndoToastNotice,
} from '../lib/undo-queue';

export function UndoActionHost() {
  const [pending, setPending] = useState<UndoQueueEntry[]>([]);
  const [notices, setNotices] = useState<UndoToastNotice[]>([]);

  useEffect(() => {
    const sync = () => {
      setPending(getPendingUndoActions());
      setNotices(getUndoNotices());
    };
    sync();
    return subscribeUndoQueue(sync);
  }, []);

  if (pending.length === 0 && notices.length === 0) return null;

  return (
    <div
      style={{
        position: 'fixed',
        bottom: '20px',
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 9999,
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        width: 'min(92vw, 460px)',
        pointerEvents: 'none',
      }}
      aria-live="polite"
    >
      {pending.map((item) => (
        <div
          key={item.id}
          style={{
            pointerEvents: 'auto',
            background: '#0f172a',
            border: '1.5px solid #f59e0b',
            borderRadius: '12px',
            padding: '10px 14px',
            boxShadow: '0 10px 28px rgba(0, 0, 0, 0.55)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            color: '#f8fafc',
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: '0.82rem', fontWeight: 800, color: '#fbbf24' }}>
              ⏳ {item.label}
            </div>
            <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
              Saving to system in {item.secondsLeft}s...
            </div>
          </div>

          <button
            type="button"
            onClick={() => cancelUndoableAction(item.id)}
            style={{
              background: '#ef4444',
              color: '#fff',
              border: 'none',
              borderRadius: '8px',
              padding: '6px 14px',
              fontSize: '0.78rem',
              fontWeight: 900,
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            ↩ Undo
          </button>
        </div>
      ))}

      {notices.map((notice) => (
        <div
          key={notice.id}
          style={{
            pointerEvents: 'auto',
            background: 'rgba(16, 185, 129, 0.18)',
            border: '1px solid rgba(16, 185, 129, 0.5)',
            borderRadius: '10px',
            padding: '8px 14px',
            color: '#34d399',
            fontSize: '0.78rem',
            fontWeight: 800,
            textAlign: 'center',
          }}
        >
          {notice.message}
        </div>
      ))}
    </div>
  );
}

export default UndoActionHost;
