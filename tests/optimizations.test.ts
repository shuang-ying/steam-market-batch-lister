import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeCsvCell, buildHistoryCsv, filterTombstonedRecords } from '../webview/history';
import {
  extractItemModifierDetails,
  getGroupTotalUnits,
  groupInventoryAssets,
} from '../webview/inventory';
import { parseSsrMyListingsResponse, parseSsrOrderBookPayload } from '../webview/market-api';
import {
  createWalletFeeConfig,
  getBalanceRatioClass,
  isHighValueListing,
  parseSteamPriceToCents,
  resolveListingRepricePrice,
} from '../webview/pricing';
import { sanitizeSettings } from '../webview/settings';
import { escapeHtml, nowTimeStr, debounce, withTimeout } from '../webview/dom-utils';
import { BatchTaskController } from '../webview/task-runner';
import {
  DEFAULT_SETTINGS,
  type InventoryAssetItem,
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
    symbolPrefix: true,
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

test('parseSteamPriceToCents accurately parses multi-thousands dot and comma currencies without truncation', () => {
  // Multi-dot thousands separators (IDR, VND, CLP, COP)
  assert.equal(parseSteamPriceToCents('Rp 1.250.000'), 125000000);
  assert.equal(parseSteamPriceToCents('Rp 12.500'), 1250000);
  assert.equal(parseSteamPriceToCents('1.500₫'), 150000);
  assert.equal(parseSteamPriceToCents('1.500.000₫'), 150000000);
  assert.equal(parseSteamPriceToCents('CLP$ 25.000'), 2500000);

  // Multi-comma thousands separators (JPY, KRW, TWD)
  assert.equal(parseSteamPriceToCents('¥ 1,234'), 123400);
  assert.equal(parseSteamPriceToCents('₩ 1,250,000'), 125000000);
  assert.equal(parseSteamPriceToCents('NT$ 3,500'), 350000);

  // Standard decimal formats remain intact
  assert.equal(parseSteamPriceToCents('¥ 0.28'), 28);
  assert.equal(parseSteamPriceToCents('$1,234.56'), 123456);
  assert.equal(parseSteamPriceToCents('1.234.567,89€'), 123456789);
});

test('isHighValueListing converts non-CNY wallets via FX rate and avoids zero-decimal false positives', () => {
  const cnyWallet = createWalletFeeConfig({ wallet_currency: 23, wallet_country: 'CN' });
  const idrWallet = createWalletFeeConfig({ wallet_currency: 10, wallet_country: 'ID' });
  const usdWallet = createWalletFeeConfig({ wallet_currency: 1, wallet_country: 'US' });

  // CNY direct comparison against ¥100.00 (10000 cents)
  assert.equal(isHighValueListing(9999, 10000, cnyWallet, 1), false);
  assert.equal(isHighValueListing(10000, 10000, cnyWallet, 1), true);

  // IDR: Rp 10,000 (1,000,000 minor units) at 0.00045 CNY/IDR = ¥4.50 -> NOT high value!
  assert.equal(isHighValueListing(1000000, 10000, idrWallet, 0.00045), false);
  // IDR: Rp 300,000 (30,000,000 minor units) at 0.00045 CNY/IDR = ¥135.00 -> high value!
  assert.equal(isHighValueListing(30000000, 10000, idrWallet, 0.00045), true);
  // Offline zero-decimal fallback without FX does not trigger false positives
  assert.equal(isHighValueListing(500000, 10000, idrWallet, null), false);

  // USD: $15.00 (1500 cents) at 7.20 CNY/USD = ¥108.00 -> high value!
  assert.equal(isHighValueListing(1500, 10000, usdWallet, 7.2), true);
  assert.equal(isHighValueListing(1000, 10000, usdWallet, 7.2), false);

  // Balance ratio CSS helper
  assert.equal(getBalanceRatioClass(0.68), 'smbl-ratio-good');
  assert.equal(getBalanceRatioClass(0.8), 'smbl-ratio-mid');
  assert.equal(getBalanceRatioClass(0.95), 'smbl-ratio-warn');
  assert.equal(getBalanceRatioClass(1.15), 'smbl-ratio-bad');
});

test('resolveListingRepricePrice skips orderbook bait tiers and supports highest_buy instant reprice', () => {
  const wallet = createWalletFeeConfig();
  const quote: MarketPriceQuote = {
    lowestSellCents: 800,
    highestBuyCents: 920,
    medianCents: 1000,
    volume: '120',
    sellOrderLevels: [
      { priceCents: 800, cumulativeQty: 1, tierQty: 1 },
      { priceCents: 1000, cumulativeQty: 25, tierQty: 24 },
    ],
    source: 'histogram',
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

  // Instant sell into highest buy order (920 cents -> seller 800, buyer 920)
  const highestBuyReprice = resolveListingRepricePrice(
    'highest_buy',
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
    },
  );
  assert.ok(highestBuyReprice);
  assert.equal(highestBuyReprice.buyerPaysCents, 920);
  assert.equal(highestBuyReprice.sellerReceivesCents, 800);
});

test('extractItemModifierDetails and single-assetid stackable getGroupTotalUnits work properly', () => {
  const details = extractItemModifierDetails(730, {
    fraudwarnings: ['名称标签：“Katowice 收藏”'],
    descriptions: [
      { value: '<div id="sticker_info">印花: Titan (Holo) | Katowice 2014, Crown (Foil)</div>' },
      { value: '<div id="keychain_info">挂件: Lil\' Monster</div>' },
    ],
  });
  assert.equal(details.length, 3);
  assert.ok(details[0].includes('Katowice 收藏'));
  assert.ok(details[1].includes('Titan (Holo)'));
  assert.ok(details[2].includes("Lil' Monster"));

  // Single assetid with stack amount = 12
  const stackedAsset: InventoryAssetItem = {
    assetid: 'stack_1',
    classid: 'c_stack',
    instanceid: '0',
    appid: 753,
    contextid: '6',
    amount: 12,
    marketHashName: 'Sack of Gems',
    displayName: '一袋宝石',
    typeText: 'Steam 物品',
    iconUrl: '',
    nameColor: '#d2d2d2',
    commodity: true,
    publisherFeePercent: 0.1,
    hasModifier: false,
    modifierHints: [],
  };
  const groupsAll = groupInventoryAssets([stackedAsset], { keepOneDuplicate: false });
  assert.equal(groupsAll.length, 1);
  assert.equal(getGroupTotalUnits(groupsAll[0]), 12);
  assert.equal(groupsAll[0].quantityToSell, 12);

  const groupsKeepOne = groupInventoryAssets([stackedAsset], { keepOneDuplicate: true });
  assert.equal(groupsKeepOne[0].quantityToSell, 11);
});

test('SSR empty orderbook detection, per-item market_fee parsing, and history deletion tombstones', () => {
  // Authoritative empty SSR orderbook (0 sell orders, 0 buy orders)
  const emptyOb = parseSsrOrderBookPayload({
    success: true,
    data: {
      amtMaxBuyOrder: 0,
      amtMinSellOrder: 0,
      eCurrency: 23,
      cBuyOrders: 0,
      cSellOrders: 0,
      rgCompactBuyOrders: [],
      rgCompactSellOrders: [],
    },
  });
  assert.equal(emptyOb.ok, true);
  assert.equal(emptyOb.hasExplicitOrderBook, true);
  assert.equal(emptyOb.lowestSellCents, null);
  assert.equal(emptyOb.highestBuyCents, null);

  // Per-item publisher fee (`description.market_fee = "0.05"`) parsed in QueryMyListings
  const parsedListings = parseSsrMyListingsResponse(
    {
      eResult: 1,
      cTotal: 1,
      rgItems: [
        {
          listing: {
            listingid: 'L_custom_fee',
            time_created: 1796900000,
            currencyid: '2023',
            price: '100',
            steam_fee: '5',
            publisher_fee: '5',
            status: 1,
          },
          description: {
            appid: 753,
            market_hash_name: 'Custom Fee Item',
            market_name: '自定义费率物品',
            market_fee: '0.05',
          },
        },
      ],
    },
    'active',
  );
  assert.equal(parsedListings.items.length, 1);
  assert.equal(parsedListings.items[0].publisherFeePercent, 0.05);

  // History tombstones prevent deleted or cleared records from resurrecting
  const makeRec = (id: string, ts: number): ListingHistoryRecord => ({
    id,
    timestamp: ts,
    appid: 730,
    appName: 'CS2',
    contextid: '2',
    assetid: id,
    marketHashName: 'Case',
    displayName: '武器箱',
    amount: 1,
    currencyCode: 'CNY',
    currencySymbol: '¥ ',
    symbolPrefix: true,
    zeroDecimal: false,
    buyerPaysCents: 100,
    sellerReceivesCents: 87,
    fxRateToCny: 1,
    buyerPaysCny: 1,
    sellerReceivesCny: 0.87,
    costPriceCny: null,
    balanceRatio: null,
    strategy: 'lowest_sell',
    strategyLabel: '最低卖价',
  });
  const records = [makeRec('r3', 3000), makeRec('r2', 2000), makeRec('r1', 1000)];
  const filtered = filterTombstonedRecords(records, {
    clearedBeforeTs: 1500,
    deletedIds: ['r3'],
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, 'r2');
});

test('BatchTaskController supports zero-delay cache skips and preserves 429 circuit-breaker pause label', async () => {
  const controller = new BatchTaskController<'pricing' | 'selling'>(null);

  // 1. skipDelay: true skips inter-item sleep completely
  let delayCalls = 0;
  const start = Date.now();
  await controller.runQueue({
    mode: 'pricing',
    items: ['cached-1', 'cached-2', 'cached-3'],
    initialLabel: '查价中',
    circuitBreakerMax429: 2,
    getDelayMs: () => {
      delayCalls += 1;
      return 5000;
    },
    onCircuitBreakerTrip: (n) => ({ progressLabel: `熔断 ${n}` }),
    executeItem: async () => ({ skipDelay: true }),
  });
  assert.equal(delayCalls, 0);
  assert.ok(Date.now() - start < 200);

  // 2. Consecutive 429 circuit breaker auto-pauses and preserves trip label without overwriting it
  let observedPausedLabel = '';
  await controller.runQueue({
    mode: 'selling',
    items: ['item-1', 'item-2', 'item-3'],
    initialLabel: '上架中',
    circuitBreakerMax429: 2,
    getDelayMs: () => 10,
    getWaitLabel: () => '等待下一次上架...',
    onCircuitBreakerTrip: (count) => ({
      progressLabel: `🛑 熔断暂停：连续 ${count} 次限流`,
      onTripped: () => {
        setTimeout(() => {
          observedPausedLabel = controller.progressLabel;
          // Resume after verifying paused state & preserved label
          controller.togglePause();
        }, 25);
      },
    }),
    executeItem: async (_item, idx) => {
      if (idx < 2) return { rateLimited: true };
      return { countForBatchRest: true };
    },
  });
  assert.equal(observedPausedLabel, '🛑 熔断暂停：连续 2 次限流');
  assert.equal(controller.isBusy, false);
});

test('sanitizeSettings clamps out-of-range values and persists reprice strategy options', () => {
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
    repriceStrategy: 'highest_buy',
    repriceOffsetCents: -25,
    repricePercent: 88,
    repriceFixedCents: 350,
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
  assert.equal(sanitized.repriceStrategy, 'highest_buy');
  assert.equal(sanitized.repriceOffsetCents, -25);
  assert.equal(sanitized.repricePercent, 88);
  assert.equal(sanitized.repriceFixedCents, 350);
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
