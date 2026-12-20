import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  scheduleUndoableAction,
  cancelUndoableAction,
  getPendingUndoActions,
  clearAllPendingUndoActions,
} from './undo-queue.ts';

describe('Console 3-second Undo Action Queue', () => {
  it('cancels API execution and runs onUndo when Undo is clicked before 3s elapse', () => {
    mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
    clearAllPendingUndoActions();

    let executed = 0;
    let undone = 0;

    const id = scheduleUndoableAction({
      label: 'Mark Table T04 Cleaned',
      delayMs: 3000,
      onExecute: () => {
        executed += 1;
      },
      onUndo: () => {
        undone += 1;
      },
    });

    assert.equal(getPendingUndoActions().length, 1);
    assert.equal(getPendingUndoActions()[0]?.secondsLeft, 3);

    mock.timers.tick(1000);
    assert.equal(getPendingUndoActions()[0]?.secondsLeft, 2);

    const cancelled = cancelUndoableAction(id);
    assert.equal(cancelled, true);
    assert.equal(undone, 1);
    assert.equal(getPendingUndoActions().length, 0);

    // Advance past 3s -> must NEVER execute after Undo
    mock.timers.tick(5000);
    assert.equal(executed, 0);

    clearAllPendingUndoActions();
    mock.timers.reset();
  });

  it('commits action automatically after 3 seconds if not undone', () => {
    mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
    clearAllPendingUndoActions();

    let executed = 0;

    scheduleUndoableAction({
      label: 'Save Org Settings',
      delayMs: 3000,
      onExecute: () => {
        executed += 1;
      },
    });

    mock.timers.tick(2000);
    assert.equal(executed, 0);
    assert.equal(getPendingUndoActions()[0]?.secondsLeft, 1);

    mock.timers.tick(1000);
    assert.equal(executed, 1);
    assert.equal(getPendingUndoActions().length, 0);

    clearAllPendingUndoActions();
    mock.timers.reset();
  });
});
