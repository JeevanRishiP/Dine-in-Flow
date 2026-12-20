import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PrinterPaperWidth, PrintDocumentType } from '@dineflow/contracts';
import {
  buildEscPosDownloadFilename,
  decodeBase64ToBytes,
  formatPaiseRupees,
  formatReprintBadge,
  getPaperColumns,
  getPaperPixelWidth,
} from './print-utils.ts';

describe('Thermal Print Utils (Phase 6)', () => {
  it('computes 58mm and 80mm thermal roll dimensions cleanly', () => {
    assert.equal(getPaperColumns(PrinterPaperWidth.MM_58), 32);
    assert.equal(getPaperColumns(PrinterPaperWidth.MM_80), 48);
    assert.equal(getPaperPixelWidth(PrinterPaperWidth.MM_58), 268);
    assert.equal(getPaperPixelWidth(PrinterPaperWidth.MM_80), 352);
  });

  it('formats reprint copy badge only for reprints > 0', () => {
    assert.equal(formatReprintBadge(0), null);
    assert.equal(formatReprintBadge(-1), null);
    assert.equal(formatReprintBadge(1), 'DUPLICATE COPY #1');
    assert.equal(formatReprintBadge(3), 'DUPLICATE COPY #3');
  });

  it('formats paise integers into INR strings cleanly without float drift', () => {
    assert.equal(formatPaiseRupees(0), '₹0.00');
    assert.equal(formatPaiseRupees(25050), '₹250.50');
    assert.equal(formatPaiseRupees(125005), '₹1,250.05');
    assert.equal(formatPaiseRupees(-99), '-₹0.99');
  });

  it('decodes Base64 ESC/POS bytes accurately and preserves hardware opcodes', () => {
    // ESC @ (0x1B 0x40), 'HI\n', GS V 66 0 (0x1D 0x56 0x42 0x00)
    const raw = Uint8Array.from([0x1b, 0x40, 0x48, 0x49, 0x0a, 0x1d, 0x56, 0x42, 0x00]);
    const b64 = Buffer.from(raw).toString('base64');
    const decoded = decodeBase64ToBytes(b64);
    assert.deepEqual(Array.from(decoded), Array.from(raw));
  });

  it('builds descriptive safe .bin filenames for receipt, KOT, and Z-Report jobs', () => {
    assert.equal(
      buildEscPosDownloadFilename({
        documentType: PrintDocumentType.GST_RECEIPT,
        referenceId: '11111111-1111-1111-1111-111111111111',
        reprintNumber: 0,
        structuredPayload: { orderDisplayId: 'ORD-0142' },
      }),
      'gst-receipt-ord-0142.bin',
    );
    assert.equal(
      buildEscPosDownloadFilename({
        documentType: PrintDocumentType.KITCHEN_KOT,
        referenceId: '22222222-2222-2222-2222-222222222222',
        reprintNumber: 2,
        structuredPayload: { orderDisplayId: 'ORD-0142' },
      }),
      'kot-ord-0142-copy-2.bin',
    );
    assert.equal(
      buildEscPosDownloadFilename({
        documentType: PrintDocumentType.Z_REPORT,
        referenceId: '33333333-3333-3333-3333-333333333333',
        reprintNumber: 1,
        structuredPayload: { shiftNumber: 7 },
      }),
      'z-report-shift-7-copy-1.bin',
    );
  });
});
