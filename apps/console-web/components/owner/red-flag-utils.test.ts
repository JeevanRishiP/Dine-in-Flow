import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRedFlagEmptyMessage,
  filterRedFlagAlerts,
  formatCurrencyPaise,
  formatPrepDuration,
  formatSlaCompliance,
  sortRedFlagAlerts,
  type RedFlagAlertItem,
} from './red-flag-utils.ts';

const baseAlert = (overrides: Partial<RedFlagAlertItem>): RedFlagAlertItem => ({
  alertKey: 'UNSTARTED_KOT:item-1',
  alertType: 'UNSTARTED_KOT',
  severity: 'WARNING',
  status: 'OPEN',
  title: 'Unstarted KOT',
  summary: 'Waiting in queue',
  occurredAt: '2026-12-02T12:00:00.000Z',
  elapsedMinutes: 9,
  valuePaise: null,
  tableId: 't1',
  tableNumber: '1',
  orderId: 'o1',
  orderDisplayId: 'ORD-0001',
  itemId: 'item-1',
  dishName: 'Dal Makhani',
  stationId: null,
  stationName: null,
  stationColor: null,
  actorStaffId: null,
  actorStaffName: null,
  voidReason: null,
  acknowledgedByStaffId: null,
  acknowledgedByName: null,
  acknowledgementNotes: null,
  acknowledgedAt: null,
  ...overrides,
});

describe('Owner Red-Flag Panel Utilities (red-flag-utils.test.ts)', () => {
  it('sorts OPEN before ACKNOWLEDGED/RESOLVED and CRITICAL before WARNING deterministically', () => {
    const a1 = baseAlert({
      alertKey: 'ACK_CRIT',
      status: 'ACKNOWLEDGED',
      severity: 'CRITICAL',
      occurredAt: '2026-12-02T12:15:00.000Z',
    });
    const a2 = baseAlert({
      alertKey: 'OPEN_WARN',
      status: 'OPEN',
      severity: 'WARNING',
      occurredAt: '2026-12-02T12:05:00.000Z',
    });
    const a3 = baseAlert({
      alertKey: 'OPEN_CRIT',
      status: 'OPEN',
      severity: 'CRITICAL',
      occurredAt: '2026-12-02T12:01:00.000Z',
    });
    const a4 = baseAlert({
      alertKey: 'RES_CRIT',
      status: 'RESOLVED',
      severity: 'CRITICAL',
    });

    const sorted = sortRedFlagAlerts([a1, a2, a4, a3]);
    assert.deepEqual(
      sorted.map((x) => x.alertKey),
      ['OPEN_CRIT', 'OPEN_WARN', 'ACK_CRIT', 'RES_CRIT'],
    );
  });

  it('filters cleanly between OPEN, ACKNOWLEDGED, and ALL views', () => {
    const openItem = baseAlert({ alertKey: 'K1', status: 'OPEN' });
    const ackItem = baseAlert({ alertKey: 'K2', status: 'ACKNOWLEDGED' });
    const resolvedItem = baseAlert({ alertKey: 'K3', status: 'RESOLVED' });

    assert.deepEqual(
      filterRedFlagAlerts([openItem, ackItem, resolvedItem], 'OPEN').map((x) => x.alertKey),
      ['K1'],
    );
    assert.deepEqual(
      filterRedFlagAlerts([openItem, ackItem, resolvedItem], 'ACKNOWLEDGED').map((x) => x.alertKey),
      ['K2'],
    );
    assert.equal(filterRedFlagAlerts([openItem, ackItem, resolvedItem], 'ALL').length, 3);
  });

  it('formats integer paise currency values cleanly without float drift', () => {
    assert.equal(formatCurrencyPaise(0), '₹0');
    assert.equal(formatCurrencyPaise(100000), '₹1,000');
    assert.equal(formatCurrencyPaise(45250), '₹452.50');
    assert.equal(formatCurrencyPaise(null), '—');
  });

  it('renders clean empty states and "—" when zero completed dishes or SLA metrics exist', () => {
    assert.equal(formatSlaCompliance(null), '—');
    assert.equal(formatSlaCompliance(92), '92%');
    assert.equal(formatPrepDuration(null), '—');
    assert.equal(formatPrepDuration(14), '14m');
    assert.equal(buildRedFlagEmptyMessage('OPEN'), 'All clear — no active red-flag alerts');
  });
});
