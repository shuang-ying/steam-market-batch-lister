import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeCsvCell, buildHistoryCsv } from '../webview/history';
import { createWalletFeeConfig, resolveListingRepricePrice } from '../webview/pricing';
import { sanitizeSettings } from '../webview/settings';
import { escapeHtml, nowTimeStr, debounce, withTimeout } from '../webview/dom-utils';
import {
  DEFAULT_SETTINGS,
  type ListingHistoryRecord,
  type MarketPriceQuote,
} from '../webview/types';

test('escapeCsvCell neutralizes spreadsheet formula injection while preserving normal cells', () => {
  assert.equal(escapeCsvCell('=CMD()'), "'=CMD()");
  assert.equal(escapeCsvCell('+1+2'), "'+1+2");
  assert.equal(escapeCsvCell('-SUM(A1:A2)'), "'-SUM(A1:A2)");
  assert.equal(escapeCsvCell('@HYPERLINK("http://evil")'), `"'@HYPERLINK(""http://evil"")"`);
  assert.equal(escapeCsvCell('\t=1+1'), "'\t=1+1");
  assert.equal(escapeCsvCell('\r=1+1'), `"'` + '\r=1+1"');
  // Normal strings and numbers remain unprefixed
  assert.equal(escapeCsvCell('AK-47 | Redline'), 'AK-47 | Redline');
  assert.equal(escapeCsvCell(-12.34), '-12.34');
  assert.equal(escapeCsvCell(100), '100');
  assert.equal(escapeCsvCell('a,b'), '"a,b"');
});

test('buildHistoryCsv protects malicious item names from formula injection', () => {
  const record: ListingHistoryRecord = {
    id: 'rec-1',
    timestamp: Date.UTC(2026, 0, 1, 12, 0, 0),
    appid: 730,
    appName: '=EVIL()',
    contextid: '2',
    assetid: '12345',
    marketHashName: '+100*2',
    displayName: '@Malicious Item',
    amount: 1,
    currencyCode: 'CNY',
    currencySymbol: '¥',
    zeroDecimal: false,
    buyerPaysCents: 1000,
    sellerReceivesCents: 870,
    fxRateToCny: 1,
    buyerPaysCny: 10,
    sellerReceivesCny: 8.7,
    costPriceCny: null,
    balanceRatio: null,
    strategy: 'lowest_sell',
    strategyLabel: '最低卖价',
  };

  const csv = buildHistoryCsv([record]);
  assert.ok(csv.includes("'=EVIL()"));
  assert.ok(csv.includes("'+100*2"));
  assert.ok(csv.includes("'@Malicious Item"));
});

test('resolveListingRepricePrice skips orderbook bait tiers when antiUndercutSkip is enabled', () => {
  const wallet = createWalletFeeConfig();
  const quote: MarketPriceQuote = {
    lowestSellCents: 800,
    highestBuyCents: 920,
    medianCents: 1000,
    volume: 120,
    sellOrderLevels: [
      { priceCents: 800, cumulativeQty: 1, tierQty: 1 },
      { priceCents: 1000, cumulativeQty: 25, tierQty: 24 },
    ],
    source: 'orderbook',
    fetchedAt: Date.now(),
  };

  const withoutGuard = resolveListingRepricePrice(
    'lowest_sell_minus_1',
    {
      currentBuyerPerUnitCents: 1050,
      currentLowestCents: 800,
      currentQuote: quote,
      publisherFeePercent: 0.1,
    },
    wallet,
    {
      offsetCents: 0,
      percent: 100,
      fixedPriceCents: 100,
      antiUndercutSkip: false,
    },
  );
  assert.ok(withoutGuard);
  assert.equal(withoutGuard.buyerPaysCents, 799);

  const withGuardMinus1 = resolveListingRepricePrice(
    'lowest_sell_minus_1',
    {
      currentBuyerPerUnitCents: 1050,
      currentLowestCents: 800,
      currentQuote: quote,
      publisherFeePercent: 0.1,
    },
    wallet,
    {
      offsetCents: 0,
      percent: 100,
      fixedPriceCents: 100,
      antiUndercutSkip: true,
      antiUndercutMaxQty: 3,
      antiUndercutMinGapPercent: 5,
    },
  );
  assert.ok(withGuardMinus1);
  // 999 cents falls on a Steam 15% fee quantization gap (869 -> 998, 870 -> 1000)
  assert.equal(withGuardMinus1.buyerPaysCents, 998);

  const withGuardMatch = resolveListingRepricePrice(
    'lowest_sell',
    {
      currentBuyerPerUnitCents: 1050,
      currentLowestCents: 800,
      currentQuote: quote,
      publisherFeePercent: 0.1,
    },
    wallet,
    {
      offsetCents: 0,
      percent: 100,
      fixedPriceCents: 100,
      antiUndercutSkip: true,
      antiUndercutMaxQty: 3,
      antiUndercutMinGapPercent: 5,
    },
  );
  assert.ok(withGuardMatch);
  assert.equal(withGuardMatch.buyerPaysCents, 1000);
});

test('sanitizeSettings clamps out-of-range values and falls back on invalid inputs', () => {
  assert.deepEqual(sanitizeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(sanitizeSettings('invalid'), DEFAULT_SETTINGS);

  const sanitized = sanitizeSettings({
    strategy: 'unknown_strategy',
    customPriceMode: 'unknown_mode',
    customPercent: 9999,
    priceDelayMs: 10,
    circuitBreakerMax429: -5,
    antiUndercutMaxQty: 99,
    antiUndercutMinGapPercent: 0,
    manualFxRateToCny: Number.NaN,
    humanMode: 'yes',
    keepOneDuplicate: true,
  });

  assert.equal(sanitized.strategy, DEFAULT_SETTINGS.strategy);
  assert.equal(sanitized.customPriceMode, DEFAULT_SETTINGS.customPriceMode);
  assert.equal(sanitized.customPercent, 500);
  assert.equal(sanitized.priceDelayMs, 500);
  assert.equal(sanitized.circuitBreakerMax429, 0);
  assert.equal(sanitized.antiUndercutMaxQty, 20);
  assert.equal(sanitized.antiUndercutMinGapPercent, 1);
  assert.equal(sanitized.manualFxRateToCny, DEFAULT_SETTINGS.manualFxRateToCny);
  assert.equal(sanitized.humanMode, DEFAULT_SETTINGS.humanMode);
  assert.equal(sanitized.keepOneDuplicate, true);
});

test('dom-utils escapeHtml, nowTimeStr, and debounce work as expected', async () => {
  assert.equal(
    escapeHtml(`<script attr="1" data='2'>&</script>`),
    '&lt;script attr=&quot;1&quot; data=&#39;2&#39;&gt;&amp;&lt;/script&gt;',
  );

  const formatted = nowTimeStr(new Date(2026, 0, 1, 9, 5, 3));
  assert.equal(formatted, '09:05:03');

  const calls: string[] = [];
  const debounced = debounce((val: string) => {
    calls.push(val);
  }, 30);

  debounced('a');
  debounced('b');
  debounced('c');
  assert.deepEqual(calls, []);

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(calls, ['c']);

  // withTimeout resolves fast promises and rejects hanging ones
  assert.equal(await withTimeout(Promise.resolve(42), 100), 42);
  await assert.rejects(
    () => withTimeout(new Promise(() => {}), 25),
    /IPC timeout after 25ms/,
  );
});
