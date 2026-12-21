import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildUpiAppDeepLinks,
  formatCountdownMmSs,
  isMobileOrAndroidUserAgent,
  isSafeRedirectUrl,
} from './checkout-utils.ts';

test('formatCountdownMmSs formats 5-minute countdown and clamps cleanly at 00:00', () => {
  assert.equal(formatCountdownMmSs(5 * 60 * 1000), '05:00');
  assert.equal(formatCountdownMmSs(61 * 1000), '01:01');
  assert.equal(formatCountdownMmSs(9 * 1000), '00:09');
  assert.equal(formatCountdownMmSs(0), '00:00');
  assert.equal(formatCountdownMmSs(-4000), '00:00');
});

test('isMobileOrAndroidUserAgent distinguishes Desktop vs Android mobile UA', () => {
  assert.deepEqual(
    isMobileOrAndroidUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
    ),
    { isMobile: false, isAndroid: false },
  );
  assert.deepEqual(
    isMobileOrAndroidUserAgent(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
    ),
    { isMobile: true, isAndroid: true },
  );
});

test('buildUpiAppDeepLinks builds PhonePe, GPay, Paytm, and generic UPI app URLs', () => {
  const uri = 'upi://pay?pa=PGTESTPAYUAT86%40ybl&pn=DineFlow%20Bistro&am=1490.00&cu=INR';
  const links = buildUpiAppDeepLinks(uri);
  assert.equal(links.genericUpi, uri);
  assert.ok(links.phonePe.startsWith('phonepe://pay?'));
  assert.ok(links.googlePay.startsWith('tez://upi/pay?'));
  assert.ok(links.paytm.startsWith('paytmmp://pay?'));
});

test('isSafeRedirectUrl allows https and rejects javascript:/http: external URLs', () => {
  assert.equal(isSafeRedirectUrl('https://mercury.phonepe.com/transact/123'), true);
  assert.equal(isSafeRedirectUrl('javascript:alert(1)'), false);
  assert.equal(isSafeRedirectUrl('http://evil.example.com/pay'), false);
  assert.equal(isSafeRedirectUrl(''), false);
});
