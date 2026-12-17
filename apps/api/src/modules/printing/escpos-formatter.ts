import { GstRegime, PrinterPaperWidth } from '@dineflow/contracts';

// Exact ESC/POS Hardware Command Bytes (Epson / Star / TVSE / Rugtek compatible)
export const ESCPOS_CMD = {
  INIT: [0x1b, 0x40] as const, // ESC @
  ALIGN_LEFT: [0x1b, 0x61, 0x00] as const, // ESC a 0
  ALIGN_CENTER: [0x1b, 0x61, 0x01] as const, // ESC a 1
  ALIGN_RIGHT: [0x1b, 0x61, 0x02] as const, // ESC a 2
  BOLD_ON: [0x1b, 0x45, 0x01] as const, // ESC E 1
  BOLD_OFF: [0x1b, 0x45, 0x00] as const, // ESC E 0
  DOUBLE_SIZE_ON: [0x1d, 0x21, 0x11] as const, // GS ! 0x11
  NORMAL_SIZE: [0x1d, 0x21, 0x00] as const, // GS ! 0x00
  FEED_3_LINES: [0x1b, 0x64, 0x03] as const, // ESC d 3
  CUT_PARTIAL: [0x1d, 0x56, 0x42, 0x00] as const, // GS V 66 0
  CASH_DRAWER_KICK: [0x1b, 0x70, 0x00, 0x19, 0xfa] as const, // ESC p 0 25 250
} as const;

export interface EscPosFormatOptions {
  paperWidth: PrinterPaperWidth;
  headerLines?: string[];
  footerLines?: string[];
  cutPaper?: boolean;
  openCashDrawerOnCash?: boolean;
}

export interface EscPosFormattedOutput {
  escposBytes: Uint8Array;
  escposBase64: string;
  previewText: string;
  previewLines: string[];
  columns: 32 | 48;
  drawerKickIncluded: boolean;
}

export interface GstReceiptItemLine {
  name: string;
  quantity: number;
  unitPricePaise: number;
  lineTotalPaise: number;
  gstRateBps?: number | null;
  modifiers?: string[];
}

export interface GstReceiptTenderLine {
  method: string;
  amountPaise: number;
  referenceCode?: string | null;
}

export interface GstReceiptPrintData {
  outletName: string;
  orgName?: string | null;
  outletAddress?: string | null;
  gstin?: string | null;
  fssaiNumber?: string | null;
  gstRegime: string;
  gstMode: string;
  invoiceRef?: string | null;
  orderDisplayId: string;
  tableLabel: string;
  orderType: string;
  issuedAtIso: string;
  timezone?: string;
  cashierName?: string | null;
  customerName?: string | null;
  reprintNumber: number;
  items: GstReceiptItemLine[];
  subtotalPaise: number;
  discountPaise: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  taxPaise: number;
  tipPaise: number;
  totalPaise: number;
  paidPaise: number;
  balancePaise: number;
  tenders: GstReceiptTenderLine[];
  hasCashTender: boolean;
}

export interface KitchenKotItemLine {
  dishName: string;
  quantity: number;
  courseLabel?: string | null;
  modifiers?: string[];
  notes?: string | null;
  dinerLabel?: string | null;
}

export interface KitchenKotPrintData {
  outletName: string;
  stationName: string;
  stationCode?: string | null;
  kotNumberLabel: string;
  orderDisplayId: string;
  tableLabel: string;
  orderType: string;
  firedAtIso: string;
  timezone?: string;
  serverName?: string | null;
  dinerLabel?: string | null;
  orderNotes?: string | null;
  reprintNumber: number;
  items: KitchenKotItemLine[];
}

export interface ZReportPrintData {
  outletName: string;
  orgName?: string | null;
  outletAddress?: string | null;
  gstin?: string | null;
  fssaiNumber?: string | null;
  shiftNumber: number;
  status: string;
  openedAtIso: string;
  closedAtIso?: string | null;
  openedByName?: string | null;
  closedByName?: string | null;
  timezone?: string;
  reprintNumber: number;
  orderCount: number;
  paidOrderCount: number;
  cancelledOrderCount: number;
  grossSalesPaise: number;
  discountsPaise: number;
  netSalesPaise: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalTaxPaise: number;
  grandTotalCollectedPaise: number;
  postFireVoidCount: number;
  postFireVoidValuePaise: number;
  tenderBreakdown: {
    cashPaise: number;
    counterUpiPaise: number;
    cardPaise: number;
    onlineGatewayPaise: number;
  };
  drawerSummary: {
    openingFloatPaise: number;
    floatTopUpPaise: number;
    cashSalesPaise: number;
    safeDropPaise: number;
    pettyCashOutPaise: number;
    expectedCashPaise: number;
    countedCashPaise: number | null;
    variancePaise: number | null;
  };
}

/**
 * Strips all ASCII control bytes (< 0x20) and non-ASCII bytes (>= 0x7F) after
 * safe Unicode transliteration (e.g. INR sign -> "Rs."). Prevents ESC/POS
 * control command injection (like ESC p drawer kicks or GS V cuts) from untrusted
 * menu names, customer notes, or outlet fields.
 */
export function sanitizeEscPosText(input: string | null | undefined): string {
  if (!input) return '';
  return String(input)
    .replace(/\u20B9/g, 'Rs.')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00D7/g, 'x')
    .replace(/\u2022/g, '*')
    .replace(/\u2713|\u2714/g, 'OK')
    .replace(/\u00A0/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7e]/g, '')
    .trim();
}

export function getColumnsForWidth(paperWidth: PrinterPaperWidth): 32 | 48 {
  return paperWidth === PrinterPaperWidth.MM_58 ? 32 : 48;
}

/** Integer-only paise formatter (`12345` -> `"Rs.123.45"`). Zero floating point math. */
export function formatPaiseAscii(paise: number): string {
  const rounded = Number.isFinite(paise) ? Math.round(paise) : 0;
  const sign = rounded < 0 ? '-' : '';
  const abs = Math.abs(rounded);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  return `${sign}Rs.${whole}.${String(frac).padStart(2, '0')}`;
}

export function wrapSanitizedText(raw: string, cols: number): string[] {
  const clean = sanitizeEscPosText(raw);
  if (!clean) return [];
  const words = clean.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (word.length > cols) {
      if (current) {
        lines.push(current);
        current = '';
      }
      for (let i = 0; i < word.length; i += cols) {
        lines.push(word.slice(i, i + cols));
      }
      continue;
    }

    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= cols) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }

  if (current) {
    lines.push(current);
  }
  return lines;
}

export function formatTwoColLines(
  rawLeft: string,
  rawRight: string,
  cols: number,
): string[] {
  const right = sanitizeEscPosText(rawRight);
  const cleanLeft = sanitizeEscPosText(rawLeft);
  const minGap = 1;

  if (!cleanLeft) {
    const pad = Math.max(0, cols - right.length);
    return [`${' '.repeat(pad)}${right.slice(0, cols)}`];
  }

  if (cleanLeft.length + minGap + right.length <= cols) {
    const spaces = cols - cleanLeft.length - right.length;
    return [`${cleanLeft}${' '.repeat(spaces)}${right}`];
  }

  // Wrap left column so right value sits flush on the final line
  const maxFirstWidth = Math.max(8, cols - right.length - minGap);
  const wrappedLeft = wrapSanitizedText(cleanLeft, cols);
  const lastIdx = wrappedLeft.length - 1;
  const lastLeft = wrappedLeft[lastIdx] ?? '';

  if (lastLeft.length + minGap + right.length <= cols) {
    const spaces = cols - lastLeft.length - right.length;
    wrappedLeft[lastIdx] = `${lastLeft}${' '.repeat(spaces)}${right}`;
    return wrappedLeft;
  }

  const head = wrappedLeft.slice(0, lastIdx);
  const splitLast = wrapSanitizedText(lastLeft, maxFirstWidth);
  for (let i = 0; i < splitLast.length - 1; i++) {
    head.push(splitLast[i]!);
  }
  const tailLeft = splitLast[splitLast.length - 1] ?? '';
  const spaces = Math.max(minGap, cols - tailLeft.length - right.length);
  head.push(`${tailLeft}${' '.repeat(spaces)}${right}`);
  return head;
}

function centerAscii(raw: string, cols: number): string {
  const clean = sanitizeEscPosText(raw).slice(0, cols);
  const leftPad = Math.max(0, Math.floor((cols - clean.length) / 2));
  return `${' '.repeat(leftPad)}${clean}`;
}

function divider(cols: number, ch: '-' | '=' = '-'): string {
  return ch.repeat(cols);
}

function formatIsoTimestampAscii(iso: string | null | undefined, timezone = 'Asia/Kolkata'): string {
  if (!iso) return 'N/A';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return sanitizeEscPosText(iso);
  try {
    const formatted = new Intl.DateTimeFormat('en-IN', {
      timeZone: timezone,
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(dt);
    return sanitizeEscPosText(formatted);
  } catch {
    return sanitizeEscPosText(dt.toISOString());
  }
}

class EscPosBuilder {
  private readonly chunks: number[] = [];
  private readonly previewLines: string[] = [];

  constructor(private readonly cols: 32 | 48) {
    this.pushCmd(ESCPOS_CMD.INIT);
  }

  private pushCmd(bytes: readonly number[]): void {
    for (const b of bytes) {
      this.chunks.push(b & 0xff);
    }
  }

  private pushAsciiLine(line: string, addToPreview = true): void {
    const safeLine = line.replace(/[^\x20-\x7e]/g, '');
    for (let i = 0; i < safeLine.length; i++) {
      this.chunks.push(safeLine.charCodeAt(i) & 0x7f);
    }
    this.chunks.push(0x0a); // LF
    if (addToPreview) {
      this.previewLines.push(safeLine);
    }
  }

  divider(ch: '-' | '=' = '-'): this {
    this.pushCmd(ESCPOS_CMD.ALIGN_LEFT);
    this.pushAsciiLine(divider(this.cols, ch));
    return this;
  }

  centerLine(raw: string, opts?: { bold?: boolean; doubleSize?: boolean }): this {
    const lines = wrapSanitizedText(raw, opts?.doubleSize ? Math.floor(this.cols / 2) : this.cols);
    this.pushCmd(ESCPOS_CMD.ALIGN_CENTER);
    if (opts?.bold) this.pushCmd(ESCPOS_CMD.BOLD_ON);
    if (opts?.doubleSize) this.pushCmd(ESCPOS_CMD.DOUBLE_SIZE_ON);
    for (const l of lines) {
      this.pushAsciiLine(l, false);
      this.previewLines.push(centerAscii(l, this.cols));
    }
    if (opts?.doubleSize) this.pushCmd(ESCPOS_CMD.NORMAL_SIZE);
    if (opts?.bold) this.pushCmd(ESCPOS_CMD.BOLD_OFF);
    this.pushCmd(ESCPOS_CMD.ALIGN_LEFT);
    return this;
  }

  leftWrapped(raw: string, opts?: { bold?: boolean; doubleSize?: boolean }): this {
    const maxCols = opts?.doubleSize ? Math.floor(this.cols / 2) : this.cols;
    const lines = wrapSanitizedText(raw, maxCols);
    this.pushCmd(ESCPOS_CMD.ALIGN_LEFT);
    if (opts?.bold) this.pushCmd(ESCPOS_CMD.BOLD_ON);
    if (opts?.doubleSize) this.pushCmd(ESCPOS_CMD.DOUBLE_SIZE_ON);
    for (const l of lines) {
      this.pushAsciiLine(l);
    }
    if (opts?.doubleSize) this.pushCmd(ESCPOS_CMD.NORMAL_SIZE);
    if (opts?.bold) this.pushCmd(ESCPOS_CMD.BOLD_OFF);
    return this;
  }

  twoCol(left: string, right: string, opts?: { bold?: boolean }): this {
    const lines = formatTwoColLines(left, right, this.cols);
    this.pushCmd(ESCPOS_CMD.ALIGN_LEFT);
    if (opts?.bold) this.pushCmd(ESCPOS_CMD.BOLD_ON);
    for (const l of lines) {
      this.pushAsciiLine(l);
    }
    if (opts?.bold) this.pushCmd(ESCPOS_CMD.BOLD_OFF);
    return this;
  }

  blank(): this {
    this.chunks.push(0x0a);
    this.previewLines.push('');
    return this;
  }

  finalize(options: {
    cutPaper?: boolean;
    kickCashDrawer?: boolean;
  }): EscPosFormattedOutput {
    this.pushCmd(ESCPOS_CMD.FEED_3_LINES);
    let drawerKickIncluded = false;
    if (options.kickCashDrawer) {
      this.pushCmd(ESCPOS_CMD.CASH_DRAWER_KICK);
      drawerKickIncluded = true;
    }
    if (options.cutPaper !== false) {
      this.pushCmd(ESCPOS_CMD.CUT_PARTIAL);
    }
    const escposBytes = Uint8Array.from(this.chunks);
    return {
      escposBytes,
      escposBase64: Buffer.from(escposBytes).toString('base64'),
      previewText: this.previewLines.join('\n'),
      previewLines: [...this.previewLines],
      columns: this.cols,
      drawerKickIncluded,
    };
  }
}

export function formatGstReceiptEscPos(
  data: GstReceiptPrintData,
  options: EscPosFormatOptions,
): EscPosFormattedOutput {
  const cols = getColumnsForWidth(options.paperWidth);
  const builder = new EscPosBuilder(cols);

  const isRegularGst =
    data.gstRegime !== GstRegime.COMPOSITION &&
    data.gstRegime !== GstRegime.UNREGISTERED;

  builder.centerLine(data.outletName, { bold: true });
  if (data.orgName && sanitizeEscPosText(data.orgName) !== sanitizeEscPosText(data.outletName)) {
    builder.centerLine(data.orgName);
  }
  if (data.outletAddress) {
    for (const addrLine of data.outletAddress.split(/\r?\n/)) {
      if (sanitizeEscPosText(addrLine)) {
        builder.centerLine(addrLine);
      }
    }
  }
  if (data.gstin && sanitizeEscPosText(data.gstin)) {
    builder.centerLine(`GSTIN: ${data.gstin}`);
  }
  if (data.fssaiNumber && sanitizeEscPosText(data.fssaiNumber)) {
    builder.centerLine(`FSSAI Lic: ${data.fssaiNumber}`);
  }
  for (const h of options.headerLines ?? []) {
    if (sanitizeEscPosText(h)) {
      builder.centerLine(h);
    }
  }

  builder.divider('=');
  if (isRegularGst) {
    builder.centerLine('TAX INVOICE', { bold: true });
  } else {
    builder.centerLine('BILL OF SUPPLY', { bold: true });
    if (data.gstRegime === GstRegime.COMPOSITION) {
      builder.centerLine('Composition Dealer - No GST Charged');
    } else {
      builder.centerLine('Unregistered - No GST Charged');
    }
  }

  if (data.reprintNumber > 0) {
    builder.centerLine(`** DUPLICATE COPY #${data.reprintNumber} **`, { bold: true });
  }
  builder.divider('=');

  if (data.invoiceRef) {
    builder.twoCol('Invoice:', data.invoiceRef);
  }
  builder.twoCol('Order:', data.orderDisplayId);
  builder.twoCol('Table:', data.tableLabel);
  builder.twoCol('Date:', formatIsoTimestampAscii(data.issuedAtIso, data.timezone));
  if (data.cashierName) {
    builder.twoCol('Cashier:', data.cashierName);
  }
  if (data.customerName) {
    builder.twoCol('Guest:', data.customerName);
  }

  builder.divider('-');
  builder.twoCol('QTY x ITEM', 'AMOUNT', { bold: true });
  builder.divider('-');

  for (const item of data.items) {
    const qtyPrefix = `${item.quantity}x ${item.name}`;
    builder.twoCol(qtyPrefix, formatPaiseAscii(item.lineTotalPaise));
    if (item.modifiers && item.modifiers.length > 0) {
      builder.leftWrapped(`   + ${item.modifiers.join(', ')}`);
    }
    if (isRegularGst && typeof item.gstRateBps === 'number') {
      const pctWhole = Math.floor(item.gstRateBps / 100);
      const pctDec = item.gstRateBps % 100;
      const pctText = pctDec === 0 ? `${pctWhole}%` : `${pctWhole}.${String(pctDec).padStart(2, '0')}%`;
      builder.leftWrapped(`   [GST @ ${pctText} ${data.gstMode === 'INCLUSIVE' ? 'Incl.' : 'Excl.'}]`);
    }
  }

  builder.divider('-');
  builder.twoCol('Item Subtotal', formatPaiseAscii(data.subtotalPaise));
  if (data.discountPaise > 0) {
    builder.twoCol('Discount', `-${formatPaiseAscii(data.discountPaise)}`);
  }

  if (isRegularGst) {
    builder.twoCol('Taxable Value', formatPaiseAscii(data.taxablePaise));
    builder.twoCol('CGST', formatPaiseAscii(data.cgstPaise));
    builder.twoCol('SGST', formatPaiseAscii(data.sgstPaise));
  }

  if (data.tipPaise > 0) {
    builder.twoCol('Tip / Gratuity', formatPaiseAscii(data.tipPaise));
  }

  builder.divider('=');
  builder.twoCol('TOTAL PAYABLE', formatPaiseAscii(data.totalPaise), { bold: true });
  builder.divider('=');

  if (data.tenders.length > 0) {
    builder.leftWrapped('Payment Settlement:', { bold: true });
    for (const tender of data.tenders) {
      const refSuffix = tender.referenceCode ? ` (${tender.referenceCode})` : '';
      builder.twoCol(`${tender.method}${refSuffix}`, formatPaiseAscii(tender.amountPaise));
    }
    if (data.balancePaise > 0) {
      builder.twoCol('Balance Due', formatPaiseAscii(data.balancePaise), { bold: true });
    }
  } else if (data.paidPaise >= data.totalPaise) {
    builder.twoCol('Paid', formatPaiseAscii(data.paidPaise), { bold: true });
  } else {
    builder.twoCol('Payment Status', 'UNPAID / OPEN', { bold: true });
  }

  if (data.reprintNumber > 0) {
    builder.divider('-');
    builder.centerLine(`** DUPLICATE COPY #${data.reprintNumber} **`, { bold: true });
  }

  if ((options.footerLines ?? []).some((f) => sanitizeEscPosText(f))) {
    builder.divider('-');
    for (const footer of options.footerLines ?? []) {
      if (sanitizeEscPosText(footer)) {
        builder.centerLine(footer);
      }
    }
  } else {
    builder.blank();
    builder.centerLine('Thank you for dining with us!');
  }

  return builder.finalize({
    cutPaper: options.cutPaper,
    kickCashDrawer: options.openCashDrawerOnCash === true && data.hasCashTender === true,
  });
}

export function formatKitchenKotEscPos(
  data: KitchenKotPrintData,
  options: EscPosFormatOptions,
): EscPosFormattedOutput {
  const cols = getColumnsForWidth(options.paperWidth);
  const builder = new EscPosBuilder(cols);

  builder.centerLine('KITCHEN ORDER TICKET', { bold: true });
  builder.centerLine(
    data.stationCode ? `${data.stationName} [${data.stationCode}]` : data.stationName,
    { bold: true },
  );

  if (data.reprintNumber > 0) {
    builder.centerLine(`** REPRINT #${data.reprintNumber} **`, { bold: true });
  }

  builder.divider('=');
  builder.centerLine(`${data.tableLabel}`, { bold: true, doubleSize: true });
  builder.centerLine(`${data.orderDisplayId} | ${data.orderType}`, { bold: true });
  builder.twoCol('KOT:', data.kotNumberLabel);
  builder.twoCol('Time:', formatIsoTimestampAscii(data.firedAtIso, data.timezone));
  if (data.serverName) {
    builder.twoCol('Staff:', data.serverName);
  }
  if (data.dinerLabel) {
    builder.twoCol('Diner:', data.dinerLabel);
  }
  builder.divider('=');

  for (const item of data.items) {
    const coursePrefix = item.courseLabel ? `[${item.courseLabel}] ` : '';
    builder.leftWrapped(`${item.quantity}x ${coursePrefix}${item.dishName}`, { bold: true });
    if (item.dinerLabel) {
      builder.leftWrapped(`   Diner: ${item.dinerLabel}`);
    }
    if (item.modifiers && item.modifiers.length > 0) {
      for (const mod of item.modifiers) {
        builder.leftWrapped(`   + ${mod}`);
      }
    }
    if (item.notes && sanitizeEscPosText(item.notes)) {
      builder.leftWrapped(`   ! NOTE: ${item.notes}`, { bold: true });
    }
    builder.divider('-');
  }

  if (data.orderNotes && sanitizeEscPosText(data.orderNotes)) {
    builder.leftWrapped(`ORDER NOTE: ${data.orderNotes}`, { bold: true });
    builder.divider('-');
  }

  if (data.reprintNumber > 0) {
    builder.centerLine(`** REPRINT #${data.reprintNumber} **`, { bold: true });
  }

  // KOT printers never fire cash drawer pulses
  return builder.finalize({
    cutPaper: options.cutPaper,
    kickCashDrawer: false,
  });
}

export function formatZReportEscPos(
  data: ZReportPrintData,
  options: EscPosFormatOptions,
): EscPosFormattedOutput {
  const cols = getColumnsForWidth(options.paperWidth);
  const builder = new EscPosBuilder(cols);

  builder.centerLine(data.outletName, { bold: true });
  if (data.gstin) {
    builder.centerLine(`GSTIN: ${data.gstin}`);
  }
  builder.divider('=');
  builder.centerLine('END-OF-DAY Z-REPORT', { bold: true });
  builder.centerLine(`SHIFT #${data.shiftNumber} (${data.status})`, { bold: true });
  if (data.reprintNumber > 0) {
    builder.centerLine(`** DUPLICATE COPY #${data.reprintNumber} **`, { bold: true });
  }
  builder.divider('=');

  builder.twoCol('Opened:', formatIsoTimestampAscii(data.openedAtIso, data.timezone));
  if (data.openedByName) builder.twoCol('Opened By:', data.openedByName);
  builder.twoCol(
    'Closed:',
    data.closedAtIso ? formatIsoTimestampAscii(data.closedAtIso, data.timezone) : 'OPEN SHIFT',
  );
  if (data.closedByName) builder.twoCol('Closed By:', data.closedByName);

  builder.divider('-');
  builder.leftWrapped('SALES & GST SUMMARY', { bold: true });
  builder.twoCol('Orders (Paid/Tot)', `${data.paidOrderCount}/${data.orderCount}`);
  builder.twoCol('Gross Sales', formatPaiseAscii(data.grossSalesPaise));
  builder.twoCol('Discounts', `-${formatPaiseAscii(data.discountsPaise)}`);
  builder.twoCol('Net Sales', formatPaiseAscii(data.netSalesPaise));
  builder.twoCol('Taxable Value', formatPaiseAscii(data.taxablePaise));
  builder.twoCol('CGST', formatPaiseAscii(data.cgstPaise));
  builder.twoCol('SGST', formatPaiseAscii(data.sgstPaise));
  builder.twoCol('Total Collected', formatPaiseAscii(data.grandTotalCollectedPaise), { bold: true });
  builder.twoCol(
    `Post-Fire Voids (${data.postFireVoidCount})`,
    formatPaiseAscii(data.postFireVoidValuePaise),
  );

  builder.divider('-');
  builder.leftWrapped('PAYMENT MODE SPLIT', { bold: true });
  builder.twoCol('Cash Drawer', formatPaiseAscii(data.tenderBreakdown.cashPaise));
  builder.twoCol('Counter UPI QR', formatPaiseAscii(data.tenderBreakdown.counterUpiPaise));
  builder.twoCol('Card POS', formatPaiseAscii(data.tenderBreakdown.cardPaise));
  builder.twoCol('Online Gateway', formatPaiseAscii(data.tenderBreakdown.onlineGatewayPaise));

  builder.divider('-');
  builder.leftWrapped('CASH DRAWER RECONCILIATION', { bold: true });
  builder.twoCol('Opening Float', formatPaiseAscii(data.drawerSummary.openingFloatPaise));
  builder.twoCol('Float Top-Up (+)', formatPaiseAscii(data.drawerSummary.floatTopUpPaise));
  builder.twoCol('Cash Sales (+)', formatPaiseAscii(data.drawerSummary.cashSalesPaise));
  builder.twoCol('Safe Drops (-)', formatPaiseAscii(data.drawerSummary.safeDropPaise));
  builder.twoCol('Petty Cash (-)', formatPaiseAscii(data.drawerSummary.pettyCashOutPaise));
  builder.divider('-');
  builder.twoCol('Expected Cash', formatPaiseAscii(data.drawerSummary.expectedCashPaise), {
    bold: true,
  });
  builder.twoCol(
    'Counted Cash',
    data.drawerSummary.countedCashPaise !== null
      ? formatPaiseAscii(data.drawerSummary.countedCashPaise)
      : 'PENDING',
  );
  builder.twoCol(
    'Variance',
    data.drawerSummary.variancePaise !== null
      ? formatPaiseAscii(data.drawerSummary.variancePaise)
      : 'PENDING',
    { bold: true },
  );

  builder.divider('=');
  if (data.reprintNumber > 0) {
    builder.centerLine(`** DUPLICATE COPY #${data.reprintNumber} **`, { bold: true });
  }
  builder.centerLine('Generated by DineFlow POS');

  return builder.finalize({
    cutPaper: options.cutPaper,
    kickCashDrawer: false,
  });
}
