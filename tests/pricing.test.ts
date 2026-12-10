import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildHistoryCsv,
  computeHistoryStats,
  createHistoryRecord,
  formatRecordCents,
  sanitizeHistoryRecords,
} from '../webview/history.ts';
import {
  getLocalDateKey,
  parseFrankfurterRate,
  parseJsdelivrCurrencyApiRate,
  parseOpenErApiRate,
} from '../webview/exchange-rate.ts';
import {
  detectItemModifiers,
  extractMarketableAssets,
  extractMarketableAssetsFromApiPage,
  extractSteamSessionFromCookie,
  extractSteamVarsFromScriptText,
  groupInventoryAssets,
  type SteamInventoryObject,
} from '../webview/inventory.ts';
import {
  decodeSteamListingCurrencyId,
  groupMarketListings,
  interpretUpdateSellListingPriceResult,
  parseMyListingsResponse,
  parseSsrMyListingsResponse,
  parseSsrOrderBookPayload,
} from '../webview/market-api.ts';
import {
  buildSteamMultisellUrl,
  checkAbnormalLowPrice,
  computeBatchRestMs,
  computeNextPriceDelayMs,
  computeNextSellDelayMs,
} from '../webview/pacing.ts';
import {
  calculateBalanceRatio,
  calculateBuyerPaysFromSellerReceives,
  calculateSellerReceivesFromBuyerPays,
  centsToCnyYuan,
  createWalletFeeConfig,
  detectPriceUndercut,
  formatCents,
  formatCnyYuan,
  formatSellDepthTooltip,
  parseSellOrderGraph,
  parseSteamPriceToCents,
  resolveListingRepricePrice,
  resolveStrategyPrice,
} from '../webview/pricing.ts';

const CNY_WALLET = createWalletFeeConfig({
  wallet_currency: 23,
  wallet_country: 'CN',
  wallet_fee_percent: '0.05',
  wallet_publisher_fee_percent_default: '0.10',
  wallet_fee_minimum: '1',
  wallet_fee_base: '0',
});

test('Steam fee forward and inverse calculation matches Steam rules', () => {
  // Minimum price ¥0.03 -> seller receives ¥0.01 + ¥0.01 Steam + ¥0.01 Publisher
  const minCalc = calculateSellerReceivesFromBuyerPays(3, 0.1, CNY_WALLET);
  assert.equal(minCalc.sellerReceivesCents, 1);
  assert.equal(minCalc.steamFeeCents, 1);
  assert.equal(minCalc.publisherFeeCents, 1);
  assert.equal(minCalc.buyerPaysCents, 3);

  // ¥0.23 -> seller receives ¥0.20 + ¥0.01 Steam + ¥0.02 Publisher
  const calc23 = calculateSellerReceivesFromBuyerPays(23, 0.1, CNY_WALLET);
  assert.equal(calc23.sellerReceivesCents, 20);
  assert.equal(calc23.buyerPaysCents, 23);

  // ¥1.15 -> seller receives ¥1.00 + ¥0.05 + ¥0.10 = ¥1.15
  const calc115 = calculateSellerReceivesFromBuyerPays(115, 0.1, CNY_WALLET);
  assert.equal(calc115.sellerReceivesCents, 100);
  assert.equal(calc115.buyerPaysCents, 115);

  // Unreachable fee gap ¥1.14 -> must never exceed ¥1.14 (lands on ¥1.12, seller receives ¥0.99)
  const calc114 = calculateSellerReceivesFromBuyerPays(114, 0.1, CNY_WALLET);
  assert.ok(calc114.buyerPaysCents <= 114);
  assert.equal(calc114.sellerReceivesCents, 99);
  assert.equal(calc114.buyerPaysCents, 112);

  // Verify next cent above 99 indeed exceeds 114
  const nextAbove99 = calculateBuyerPaysFromSellerReceives(100, 0.1, CNY_WALLET);
  assert.equal(nextAbove99.buyerPaysCents, 115);
});

test('Pricing strategies: lowest_sell, lowest_sell_minus_1, highest_buy', () => {
  const quote = {
    lowestSellCents: 28,
    highestBuyCents: 25,
    medianCents: 27,
    source: 'histogram' as const,
    fetchedAt: Date.now(),
  };

  const s1 = resolveStrategyPrice('lowest_sell', quote, null, 0.1, CNY_WALLET);
  assert.ok(s1);
  assert.equal(s1.buyerPaysCents, 28);

  const s2 = resolveStrategyPrice('lowest_sell_minus_1', quote, null, 0.1, CNY_WALLET);
  assert.ok(s2);
  assert.equal(s2.buyerPaysCents, 27);

  const s3 = resolveStrategyPrice('highest_buy', quote, null, 0.1, CNY_WALLET);
  assert.ok(s3);
  assert.equal(s3.buyerPaysCents, 25);

  // Floor protection: lowest_sell_minus_1 on ¥0.03 stays at minimum ¥0.03
  const floorQuote = { ...quote, lowestSellCents: 3 };
  const floorPrice = resolveStrategyPrice('lowest_sell_minus_1', floorQuote, null, 0.1, CNY_WALLET);
  assert.ok(floorPrice);
  assert.equal(floorPrice.buyerPaysCents, 3);
  assert.equal(floorPrice.sellerReceivesCents, 1);

  // Manual override takes priority over strategy
  const manual = resolveStrategyPrice('highest_buy', quote, 50, 0.1, CNY_WALLET);
  assert.ok(manual);
  assert.equal(manual.buyerPaysCents, 50);

  // Missing buy order returns null instead of listing at 0
  const noBuyQuote = { ...quote, highestBuyCents: null };
  assert.equal(resolveStrategyPrice('highest_buy', noBuyQuote, null, 0.1, CNY_WALLET), null);
});

test('Custom pricing strategy supports fixed buyer, fixed seller, offset, and percent modes', () => {
  // 1. Fixed buyer price works even WITHOUT fetching market quote (quote = null)
  const fixedBuyer = resolveStrategyPrice('custom', null, null, 0.1, CNY_WALLET, {
    mode: 'fixed_buyer',
    fixedPriceCents: 115,
    offsetCents: 0,
    percent: 100,
  });
  assert.ok(fixedBuyer);
  assert.equal(fixedBuyer.buyerPaysCents, 115);
  assert.equal(fixedBuyer.sellerReceivesCents, 100);

  // 2. Fixed seller payout works without quote and adds exact Steam + publisher fee
  const fixedSeller = resolveStrategyPrice('custom', null, null, 0.1, CNY_WALLET, {
    mode: 'fixed_seller',
    fixedPriceCents: 100,
    offsetCents: 0,
    percent: 100,
  });
  assert.ok(fixedSeller);
  assert.equal(fixedSeller.sellerReceivesCents, 100);
  assert.equal(fixedSeller.buyerPaysCents, 115);

  const quote = {
    lowestSellCents: 200,
    highestBuyCents: 180,
    medianCents: 195,
    source: 'histogram' as const,
    fetchedAt: Date.now(),
  };

  // 3. Offset from lowest sell price (-0.05 -> ¥1.95)
  const offsetMinus = resolveStrategyPrice('custom', quote, null, 0.1, CNY_WALLET, {
    mode: 'offset_lowest_sell',
    fixedPriceCents: 100,
    offsetCents: -5,
    percent: 100,
  });
  assert.ok(offsetMinus);
  assert.ok(offsetMinus.buyerPaysCents <= 195);
  assert.ok(offsetMinus.buyerPaysCents >= 193);

  // Offset requires quote
  assert.equal(
    resolveStrategyPrice('custom', null, null, 0.1, CNY_WALLET, {
      mode: 'offset_lowest_sell',
      fixedPriceCents: 100,
      offsetCents: -5,
      percent: 100,
    }),
    null,
  );

  // 4. Percentage of lowest sell price (90% of ¥2.00 = ¥1.80)
  const pct90 = resolveStrategyPrice('custom', quote, null, 0.1, CNY_WALLET, {
    mode: 'percent_lowest_sell',
    fixedPriceCents: 100,
    offsetCents: 0,
    percent: 90,
  });
  assert.ok(pct90);
  assert.ok(pct90.buyerPaysCents <= 180);
  assert.ok(pct90.buyerPaysCents >= 178);
});

test('parseSteamPriceToCents handles multi-currency formats accurately', () => {
  assert.equal(parseSteamPriceToCents('¥ 0.28'), 28);
  assert.equal(parseSteamPriceToCents('¥ 1,234.56'), 123456);
  assert.equal(parseSteamPriceToCents('$12.34'), 1234);
  assert.equal(parseSteamPriceToCents('12,50€'), 1250);
  assert.equal(parseSteamPriceToCents('1.234,56€'), 123456);
  assert.equal(parseSteamPriceToCents('12,--€'), 1200);
  assert.equal(parseSteamPriceToCents('45,90 pуб.'), 4590);
  assert.equal(parseSteamPriceToCents('S/. 12.50'), 1250);
  assert.equal(parseSteamPriceToCents(''), null);
  assert.equal(formatCents(128, CNY_WALLET), '¥ 1.28');
});

test('CS2 / Dota 2 / TF2 modifier detection isolates valuable modified items', () => {
  const cs2StickerHints = detectItemModifiers(730, {
    descriptions: [{ value: '<div id="sticker_info">印花: Katowice 2014</div>' }],
    fraudwarnings: ['名称标签：“AK神枪”'],
  });
  assert.ok(cs2StickerHints.includes('含印花'));
  assert.ok(cs2StickerHints.includes('改名标签'));

  const dotaGemHints = detectItemModifiers(570, {
    descriptions: [{ value: '动能宝石: 破阵' }],
  });
  assert.ok(dotaGemHints.includes('含宝石/签名'));

  const tf2Hints = detectItemModifiers(440, {
    descriptions: [{ value: 'Killstreak: Specialized' }],
  });
  assert.ok(tf2Hints.includes('含涂色/部件/咒语'));
});

test('Steam 753 child inventory extraction and grouping keeps modified items separate', () => {
  const mockSteam753: SteamInventoryObject = {
    appid: 753,
    contextid: '6',
    m_rgAssets: {},
    m_rgChildInventories: {
      '6': {
        appid: 753,
        contextid: '6',
        m_rgAssets: {
          a1: {
            assetid: 'a1',
            appid: 753,
            contextid: '6',
            amount: '1',
            description: {
              marketable: 1,
              commodity: 1,
              market_hash_name: '730-Anarchist',
              market_name: 'Anarchist (集换式卡牌)',
              type: 'Counter-Strike 2 集换式卡牌',
            },
          },
          a2: {
            assetid: 'a2',
            appid: 753,
            contextid: '6',
            amount: '1',
            description: {
              marketable: 1,
              commodity: 1,
              market_hash_name: '730-Anarchist',
              market_name: 'Anarchist (集换式卡牌)',
              type: 'Counter-Strike 2 集换式卡牌',
            },
          },
          a3: {
            assetid: 'a3',
            appid: 753,
            contextid: '6',
            amount: '1',
            description: {
              marketable: 0,
              market_hash_name: 'Non-Marketable Gem',
              market_name: '不可出售物品',
            },
          },
        },
      },
    },
  };

  const { assets, totalScanned } = extractMarketableAssets(mockSteam753, CNY_WALLET);
  assert.equal(totalScanned, 3);
  assert.equal(assets.length, 2);

  const groups = groupInventoryAssets(assets);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].assets.length, 2);
  assert.equal(groups[0].contextid, '6');

  // Verify CS2 modified gun is split from plain gun with identical market_hash_name
  const cs2Inv: SteamInventoryObject = {
    appid: 730,
    contextid: '2',
    m_rgAssets: {
      g1: {
        assetid: 'g1',
        appid: 730,
        contextid: '2',
        description: {
          marketable: 1,
          market_hash_name: 'AK-47 | Redline (Field-Tested)',
          market_name: 'AK-47 | 红线 (久经沙场)',
        },
      },
      g2: {
        assetid: 'g2',
        appid: 730,
        contextid: '2',
        description: {
          marketable: 1,
          market_hash_name: 'AK-47 | Redline (Field-Tested)',
          market_name: 'AK-47 | 红线 (久经沙场)',
          descriptions: [{ value: '<div id="sticker_info">Sticker: Titan</div>' }],
        },
      },
    },
  };

  const cs2Extracted = extractMarketableAssets(cs2Inv, CNY_WALLET);
  const cs2Groups = groupInventoryAssets(cs2Extracted.assets);
  assert.equal(cs2Groups.length, 2);
  assert.equal(cs2Groups.filter((g) => g.hasModifier).length, 1);
  assert.equal(cs2Groups.filter((g) => !g.hasModifier).length, 1);
});

test('Human-like pacing delays, batch rest, low-price guard, and official multisell URL', () => {
  // Fixed mode returns exact sellDelayMs
  assert.equal(
    computeNextSellDelayMs({
      humanMode: false,
      sellDelayMs: 1200,
      sellDelayMinMs: 2200,
      sellDelayMaxMs: 5200,
    }),
    1200,
  );

  // Human mode stays within bounds (no hesitation when rng >= 0.12)
  const deterministicRng = () => 0.5;
  const midDelay = computeNextSellDelayMs(
    {
      humanMode: true,
      sellDelayMs: 1200,
      sellDelayMinMs: 2000,
      sellDelayMaxMs: 5000,
    },
    deterministicRng,
  );
  assert.equal(midDelay, 3500);

  // Price jitter respects ±35% around base
  const midPriceDelay = computeNextPriceDelayMs(
    { humanMode: true, priceDelayMs: 2000 },
    () => 0.5,
  );
  assert.equal(midPriceDelay, 2000);
  const lowPriceDelay = computeNextPriceDelayMs(
    { humanMode: true, priceDelayMs: 2000 },
    () => 0,
  );
  assert.equal(lowPriceDelay, 1300);

  // Batch rest stays within [minSec, maxSec]
  assert.equal(
    computeBatchRestMs({ batchRestMinSec: 30, batchRestMaxSec: 60 }, () => 0.5),
    45000,
  );

  // Abnormal low price guard catches >30% discount (<70%)
  const quote = {
    lowestSellCents: 1000,
    highestBuyCents: 900,
    medianCents: 980,
    source: 'histogram' as const,
    fetchedAt: Date.now(),
  };
  const warn = checkAbnormalLowPrice(600, quote, 70);
  assert.ok(warn);
  assert.equal(warn.ratioPercent, 60);
  assert.equal(checkAbnormalLowPrice(800, quote, 70), null);

  // Official Steam multisell URL builder
  const url = buildSteamMultisellUrl(730, '2', [
    { marketHashName: 'Revolution Case', quantity: 12 },
    { marketHashName: 'Kilowatt Case', quantity: 5 },
  ]);
  assert.equal(
    url,
    'https://steamcommunity.com/market/multisell?appid=730&contextid=2&items[]=Revolution%20Case&qty[]=12&items[]=Kilowatt%20Case&qty[]=5',
  );
});

test('Isolated-world script/cookie extraction and Inventory JSON API parser work reliably', () => {
  const sampleScript = `
    var g_steamID = "76561198012345678";
    var g_sessionID = "abcdef0123456789abcdef01";
    var g_bViewingOwnProfile = true;
    var g_rgWalletInfo = {"wallet_currency":23,"wallet_country":"CN","wallet_fee_percent":"0.05","wallet_publisher_fee_percent_default":"0.10","wallet_fee_minimum":"1"};
    var g_rgAppContextData = {"730":{"appid":730,"name":"Counter-Strike 2","rgContexts":{"2":{"id":"2","asset_count":42}}}};
  `;

  const parsed = extractSteamVarsFromScriptText(sampleScript);
  assert.equal(parsed.steamId, '76561198012345678');
  assert.equal(parsed.sessionId, 'abcdef0123456789abcdef01');
  assert.equal(parsed.viewingOwnProfile, true);
  assert.equal(parsed.walletInfo?.wallet_currency, 23);
  assert.equal(parsed.appContextData?.['730']?.name, 'Counter-Strike 2');

  assert.equal(
    extractSteamSessionFromCookie('timezoneOffset=28800,0; sessionid=deadbeef1234; steamCountry=CN'),
    'deadbeef1234',
  );

  const apiRes = extractMarketableAssetsFromApiPage(
    {
      success: 1,
      assets: [
        { appid: 730, contextid: '2', assetid: '1001', classid: 'c1', instanceid: '0', amount: '1' },
        { appid: 730, contextid: '2', assetid: '1002', classid: 'c2', instanceid: '0', amount: '1' },
      ],
      descriptions: [
        {
          classid: 'c1',
          instanceid: '0',
          marketable: 1,
          commodity: 1,
          market_hash_name: 'Revolution Case',
          market_name: '变革武器箱',
          type: '普通级 容器',
        },
        {
          classid: 'c2',
          instanceid: '0',
          marketable: 0,
          market_hash_name: 'Service Medal',
          market_name: '服役勋章',
        },
      ],
    },
    730,
    '2',
    CNY_WALLET,
  );

  assert.equal(apiRes.totalScanned, 2);
  assert.equal(apiRes.assets.length, 1);
  assert.equal(apiRes.assets[0].assetid, '1001');
  assert.equal(apiRes.assets[0].displayName, '变革武器箱');
  assert.equal(apiRes.assets[0].commodity, true);
});

test('Whole-unit currency snapping, daily FX parsing, CNY conversion, and 3-decimal balance ratio', () => {
  const inrWallet = createWalletFeeConfig({
    wallet_currency: 24,
    wallet_country: 'IN',
    wallet_fee_percent: '0.05',
    wallet_publisher_fee_percent_default: '0.10',
    wallet_fee_minimum: '1',
    wallet_fee_base: '0',
  });
  assert.equal(inrWallet.currencyCode, 'INR');
  assert.equal(inrWallet.steamWholeUnitsHint, true);
  assert.equal(inrWallet.walletDetected, true);

  // Force whole-unit snapping ensures sellerReceives is a multiple of 100 (whole rupees)
  const wholeCalc = calculateSellerReceivesFromBuyerPays(7998, 0.1, inrWallet, true);
  assert.equal(wholeCalc.sellerReceivesCents % 100, 0);
  assert.ok(wholeCalc.buyerPaysCents <= 7998);

  // Zero-decimal currency (JPY) ALWAYS snaps sellerReceives to multiples of 100
  const jpyWallet = createWalletFeeConfig({
    wallet_currency: 8,
    wallet_country: 'JP',
    wallet_fee_percent: '0.05',
    wallet_publisher_fee_percent_default: '0.10',
    wallet_fee_minimum: '100',
    wallet_fee_base: '0',
  });
  const jpyCalc = calculateSellerReceivesFromBuyerPays(11500, 0.1, jpyWallet);
  assert.equal(jpyCalc.sellerReceivesCents % 100, 0);
  assert.equal(jpyCalc.sellerReceivesCents, 10000);
  assert.equal(jpyCalc.buyerPaysCents, 11500);

  // Daily FX API parsers
  assert.equal(parseOpenErApiRate('{"result":"success","rates":{"CNY":0.072326}}'), 0.072326);
  assert.equal(parseJsdelivrCurrencyApiRate('{"date":"2026-11-27","inr":{"cny":0.0721}}', 'INR'), 0.0721);
  assert.equal(parseFrankfurterRate('{"rates":{"CNY":0.0725}}'), 0.0725);
  assert.equal(getLocalDateKey(new Date(2026, 10, 27)), '2026-11-27');

  // CNY conversion + Balance ratio (user example: cost ¥1.00 / seller net ¥1.50 = 0.667)
  const netCny = centsToCnyYuan(6955, 0.072326);
  assert.ok(netCny !== null);
  assert.equal(formatCnyYuan(netCny), '¥5.03');

  const ratioExample = calculateBalanceRatio(1, 1.5);
  assert.ok(ratioExample);
  assert.equal(ratioExample.formatted, '0.667');

  assert.equal(calculateBalanceRatio(0, 1.5), null);
  assert.equal(calculateBalanceRatio(1, 0), null);
  assert.equal(calculateBalanceRatio(null, 1.5), null);
});

test('Listing history snapshot creation, stats aggregation, sanitization, and UTF-8 CSV export', () => {
  const inrWallet = createWalletFeeConfig({
    wallet_currency: 24,
    wallet_country: 'IN',
    wallet_fee_percent: '0.05',
    wallet_publisher_fee_percent_default: '0.10',
    wallet_fee_minimum: '1',
    wallet_fee_base: '0',
  });

  const rec1 = createHistoryRecord({
    timestamp: Date.UTC(2026, 10, 27, 5, 0, 0),
    appid: 730,
    appName: 'CS2',
    contextid: '2',
    assetid: '90001',
    marketHashName: 'Revolution Case',
    displayName: '变革武器箱',
    amount: 1,
    wallet: inrWallet,
    buyerPaysCents: 8000,
    sellerReceivesCents: 6957,
    fxRateToCny: 0.0723,
    costPriceCny: 3.5,
    strategy: 'lowest_sell_minus_1',
    strategyLabel: '最低卖价 -0.01',
  });

  assert.equal(rec1.currencyCode, 'INR');
  assert.equal(formatRecordCents(rec1.buyerPaysCents, rec1), '₹ 80.00');
  assert.ok(rec1.sellerReceivesCny !== null && Math.abs(rec1.sellerReceivesCny - 5.0299) < 0.001);
  assert.equal(rec1.balanceRatio, (3.5 / (69.57 * 0.0723)).toFixed(3));

  const rec2 = createHistoryRecord({
    timestamp: Date.UTC(2026, 10, 27, 5, 1, 0),
    appid: 753,
    appName: 'Steam 通用',
    contextid: '6',
    assetid: '90002',
    marketHashName: '730-Anarchist',
    displayName: 'Anarchist, "Special"',
    amount: 1,
    wallet: CNY_WALLET,
    buyerPaysCents: 173,
    sellerReceivesCents: 150,
    fxRateToCny: 1,
    costPriceCny: 1.0,
    strategy: 'custom',
    strategyLabel: '自定义价格 (固定卖家实收)',
  });

  assert.equal(rec2.balanceRatio, '0.667');

  const sanitized = sanitizeHistoryRecords([rec1, { bad: true }, rec2]);
  assert.equal(sanitized.length, 2);
  // Sorted newest first
  assert.equal(sanitized[0].assetid, '90002');
  assert.equal(sanitized[1].assetid, '90001');

  const stats = computeHistoryStats(sanitized);
  assert.equal(stats.count, 2);
  assert.equal(stats.cnyCoveredCount, 2);
  assert.equal(stats.totalCostCny, 4.5);
  assert.ok(stats.overallBalanceRatio !== null);

  const csv = buildHistoryCsv(sanitized);
  assert.ok(csv.startsWith('\uFEFF上架时间,游戏,AppID'));
  assert.ok(csv.includes('"Anarchist, ""Special"""'));
  assert.ok(csv.includes('最低卖价 -0.01'));
  assert.ok(!csv.includes('上架状态'));
});

test('Anti-undercut detection: orderbook bait, multi-tier bait, real crash, penny guard, median fallback, and auto-skip pricing', () => {
  // 1. Classic bait: 2 items at ¥9.00 while main tier is ¥10.00 (16 items)
  const levels = parseSellOrderGraph([
    [9.0, 2, '2 for ¥9.00'],
    [10.0, 18, '18 for ¥10.00'],
    [10.05, 35, '35 for ¥10.05'],
  ]);
  assert.equal(levels.length, 3);
  assert.equal(levels[0].tierQty, 2);
  assert.equal(levels[1].tierQty, 16);

  const baitQuote = {
    lowestSellCents: 900,
    highestBuyCents: 850,
    medianCents: 990,
    sellOrderLevels: levels,
    source: 'histogram' as const,
    fetchedAt: Date.now(),
  };

  const detected = detectPriceUndercut(baitQuote, CNY_WALLET, { maxQty: 3, minGapPercent: 5 });
  assert.ok(detected);
  assert.equal(detected.source, 'orderbook');
  assert.equal(detected.undercutQty, 2);
  assert.equal(detected.anchorPriceCents, 1000);
  assert.equal(detected.dropPercent, 10);

  // Tooltip renders top tiers with markers
  const tooltip = formatSellDepthTooltip(baitQuote, CNY_WALLET, detected);
  assert.ok(tooltip.includes('← 疑似压价'));
  assert.ok(tooltip.includes('← 主力参考档'));

  // With antiUndercutSkip = true, lowest_sell_minus_1 prices off ¥10.00 -> <= ¥9.99 (instead of ¥8.99!)
  const protectedPrice = resolveStrategyPrice('lowest_sell_minus_1', baitQuote, null, 0.1, CNY_WALLET, {
    mode: 'fixed_buyer',
    fixedPriceCents: 100,
    offsetCents: 0,
    percent: 100,
    antiUndercutSkip: true,
    antiUndercutMaxQty: 3,
    antiUndercutMinGapPercent: 5,
  });
  assert.ok(protectedPrice);
  assert.ok(protectedPrice.buyerPaysCents >= 997 && protectedPrice.buyerPaysCents <= 999);

  // With antiUndercutSkip = false, prices off ¥9.00 -> <= ¥8.99
  const rawPrice = resolveStrategyPrice('lowest_sell_minus_1', baitQuote, null, 0.1, CNY_WALLET, {
    mode: 'fixed_buyer',
    fixedPriceCents: 100,
    offsetCents: 0,
    percent: 100,
    antiUndercutSkip: false,
  });
  assert.ok(rawPrice);
  assert.ok(rawPrice.buyerPaysCents >= 897 && rawPrice.buyerPaysCents <= 899);

  // 2. Real market crash (15 items at ¥9.00 > maxQty 3) -> NOT flagged as bait
  const crashQuote = {
    ...baitQuote,
    sellOrderLevels: parseSellOrderGraph([
      [9.0, 15],
      [10.0, 35],
    ]),
  };
  assert.equal(detectPriceUndercut(crashQuote, CNY_WALLET, { maxQty: 3, minGapPercent: 5 }), null);

  // 3. Tight normal spread (¥9.95 x 2 vs ¥10.00 x 15, only 0.5% diff) -> NOT flagged
  const tightQuote = {
    ...baitQuote,
    lowestSellCents: 995,
    sellOrderLevels: parseSellOrderGraph([
      [9.95, 2],
      [10.0, 17],
    ]),
  };
  assert.equal(detectPriceUndercut(tightQuote, CNY_WALLET, { maxQty: 3, minGapPercent: 5 }), null);

  // 4. Penny item (¥0.03 x 2 vs ¥0.04 x 20, only 1 cent diff) -> ignored by minAbsDiff guard
  const pennyQuote = {
    ...baitQuote,
    lowestSellCents: 3,
    sellOrderLevels: parseSellOrderGraph([
      [0.03, 2],
      [0.04, 22],
    ]),
  };
  assert.equal(detectPriceUndercut(pennyQuote, CNY_WALLET, { maxQty: 3, minGapPercent: 5 }), null);

  // 5. Non-commodity item without sellOrderLevels -> falls back to median comparison
  const skinQuote = {
    lowestSellCents: 880,
    highestBuyCents: 820,
    medianCents: 1000,
    sellOrderLevels: [],
    source: 'hybrid' as const,
    fetchedAt: Date.now(),
  };
  const medianWarn = detectPriceUndercut(skinQuote, CNY_WALLET, { maxQty: 3, minGapPercent: 5 });
  assert.ok(medianWarn);
  assert.equal(medianWarn.source, 'median');
  assert.equal(medianWarn.dropPercent, 12);
});

test('parseMyListingsResponse extracts active, to_confirm, and on_hold listings with exact buyer/seller totals', () => {
  const parsed = parseMyListingsResponse({
    success: true,
    total_count: 2,
    listings: [
      {
        listingid: '4123456789',
        time_created: 1733500000,
        price: 1000,
        fee: 150,
        asset: {
          appid: 730,
          contextid: '2',
          id: '99001',
          market_hash_name: 'Revolution Case',
          market_name: '变革武器箱',
          icon_url: 'abc123',
        },
      },
    ],
    listings_to_confirm: [
      {
        listingid: '4123456790',
        time_created: 1733500100,
        price: 200,
        steam_fee: 10,
        publisher_fee: 20,
        asset: {
          appid: 753,
          contextid: '6',
          id: '99002',
          market_hash_name: '730-Anarchist',
          market_name: 'Anarchist',
        },
      },
    ],
    listings_on_hold: [],
  });

  assert.equal(parsed.totalCount, 2);
  assert.equal(parsed.active.length, 1);
  assert.equal(parsed.active[0].listingid, '4123456789');
  assert.equal(parsed.active[0].appName, 'CS2');
  assert.equal(parsed.active[0].sellerReceivesCents, 1000);
  assert.equal(parsed.active[0].buyerPaysCents, 1150);
  assert.equal(parsed.active[0].status, 'active');

  assert.equal(parsed.toConfirm.length, 1);
  assert.equal(parsed.toConfirm[0].appName, 'Steam 通用');
  assert.equal(parsed.toConfirm[0].feeCents, 30);
  assert.equal(parsed.toConfirm[0].buyerPaysCents, 230);
  assert.equal(parsed.toConfirm[0].status, 'to_confirm');

  // Also test Steam's standard results_html + assets + hovers response format
  const htmlParsed = parseMyListingsResponse({
    success: true,
    total_count: 1,
    assets: {
      '730': {
        '2': {
          '555001': {
            appid: 730,
            contextid: '2',
            id: '555001',
            market_hash_name: 'Kilowatt Case',
            market_name: '千瓦武器箱',
            icon_url: 'icon_kw',
          },
        },
      },
    },
    hovers: `CreateItemHoverFromContainer( g_rgAssets, 'mylisting_5111222333_name', 730, '2', '555001', 0 );`,
    results_html: `
      <div class="market_listing_row market_recent_listing_row" id="mylisting_5111222333">
        <div class="market_listing_price_listings_block">
          <div class="market_listing_right_cell market_listing_my_price">
            <span class="market_table_value">
              <span title="这是买家支付的价格。">₹ 80.56</span>
              <br/>
              <span style="color: #AFAFAF">(<span title="这是您将收到的金额。">₹ 70.06</span>)</span>
            </span>
          </div>
        </div>
        <div class="market_listing_item_name_block">
          <span id="mylisting_5111222333_name" class="market_listing_item_name">
            <a class="market_listing_item_name_link" href="#">千瓦武器箱</a>
          </span>
        </div>
        <a href="javascript:RemoveMarketListing('mylisting', '5111222333', 730, '2', '555001')">移除</a>
      </div>
    `,
  });

  assert.equal(htmlParsed.active.length, 1);
  assert.equal(htmlParsed.active[0].listingid, '5111222333');
  assert.equal(htmlParsed.active[0].appid, 730);
  assert.equal(htmlParsed.active[0].appName, 'CS2');
  assert.equal(htmlParsed.active[0].marketHashName, 'Kilowatt Case');
  assert.equal(htmlParsed.active[0].displayName, '千瓦武器箱');
  assert.equal(htmlParsed.active[0].buyerPaysCents, 8056);
  assert.equal(htmlParsed.active[0].sellerReceivesCents, 7006);
  assert.equal(htmlParsed.active[0].feeCents, 1050);
});

test('parseSsrMyListingsResponse parses Steam 2026 SSR QueryMyListings payload with market_low and currencyid', () => {
  assert.equal(decodeSteamListingCurrencyId(2023), 23);
  assert.equal(decodeSteamListingCurrencyId('2024'), 24);
  assert.equal(decodeSteamListingCurrencyId(1), 1);

  const ssrParsed = parseSsrMyListingsResponse(
    {
      eResult: 1,
      bMore: true,
      cTotalListings: 44,
      rgListings: [
        {
          listing: {
            listingid: '698765432101',
            time_created: 1796550000,
            currencyid: '2024',
            price: '7000',
            steam_fee: '350',
            publisher_fee: '700',
            status: 1,
          },
          description: {
            appid: 730,
            market_hash_name: 'Kilowatt Case',
            market_name: '千瓦武器箱',
            type: '普通级 容器',
            icon_url: 'icon_ssr_kw',
            name_color: 'D2D2D2',
          },
          asset: {
            appid: 730,
            contextid: '2',
            id: '888001',
            amount: '1',
          },
          market_low: 7900,
          recent_price: 8000,
          recent_price_currency: 24,
        },
        {
          listing: {
            listingid: '698765432102',
            time_created: 1796550100,
            currencyid: 2023,
            original_price_per_unit: '100',
            steam_fee_per_unit: '5',
            publisher_fee_per_unit: '10',
            status: 17,
            asset: {
              appid: 753,
              contextid: '6',
              id: '888002',
              amount: '1',
            },
          },
          description: {
            appid: 753,
            market_hash_name: '730-Anarchist',
            market_name: 'Anarchist',
          },
          market_low: null,
        },
      ],
    },
    'active',
  );

  assert.equal(ssrParsed.eResult, 1);
  assert.equal(ssrParsed.hasMore, true);
  assert.equal(ssrParsed.totalListings, 44);
  assert.equal(ssrParsed.items.length, 2);

  const first = ssrParsed.items[0];
  assert.equal(first.listingid, '698765432101');
  assert.equal(first.status, 'active');
  assert.equal(first.appid, 730);
  assert.equal(first.appName, 'CS2');
  assert.equal(first.currencyId, 24);
  assert.equal(first.sellerReceivesCents, 7000);
  assert.equal(first.feeCents, 1050);
  assert.equal(first.buyerPaysCents, 8050);
  assert.equal(first.currentLowestCents, 7900);
  assert.equal(first.rawCurrencyId, 2024);
  assert.equal(first.canReprice, true);
  assert.equal(first.hasPendingPriceChange, false);

  const second = ssrParsed.items[1];
  assert.equal(second.listingid, '698765432102');
  assert.equal(second.status, 'to_confirm');
  assert.equal(second.canReprice, false);
  assert.equal(second.currencyId, 23);
  assert.equal(second.rawCurrencyId, 2023);
  assert.equal(second.sellerReceivesCents, 100);
  assert.equal(second.buyerPaysCents, 115);
  assert.equal(second.currentLowestCents, null);

  // Steam 2026-12-10+ paginated QueryMyListings schema (`rgItems` + `cTotal`, without `bMore`)
  const dec10Page1 = parseSsrMyListingsResponse(
    {
      eResult: 1,
      cTotal: 60,
      rgItems: [
        {
          listing: {
            listingid: '7990000001',
            time_created: 1796900000,
            currencyid: '2023',
            price: '100',
            steam_fee: '5',
            publisher_fee: '10',
            status: 1,
          },
          description: {
            appid: 730,
            market_hash_name: 'Revolution Case',
            market_name: '变革武器箱',
          },
          market_low: 112,
          recent_price_currency: 23,
        },
      ],
    },
    'active',
    0,
  );
  assert.equal(dec10Page1.eResult, 1);
  assert.equal(dec10Page1.totalListings, 60);
  assert.equal(dec10Page1.hasMore, true);
  assert.equal(dec10Page1.items.length, 1);
  assert.equal(dec10Page1.items[0].listingid, '7990000001');
  assert.equal(dec10Page1.items[0].currentLowestCents, 112);

  const dec10LastPage = parseSsrMyListingsResponse(
    {
      eResult: 1,
      cTotal: 51,
      rgItems: [
        {
          listing: {
            listingid: '7990000051',
            time_created: 1796900051,
            currencyid: '2023',
            price: '100',
            steam_fee: '5',
            publisher_fee: '10',
            status: 1,
          },
          description: {
            appid: 730,
            market_hash_name: 'Revolution Case',
            market_name: '变革武器箱',
          },
        },
      ],
    },
    'active',
    50,
  );
  assert.equal(dec10LastPage.hasMore, false);
});

test('Batch reprice calculator and Steam 2026 UpdateSellListingPrice response interpreter', () => {
  const baseParams = {
    currentBuyerPerUnitCents: 1000,
    currentLowestCents: 950,
    publisherFeePercent: 0.1,
  };
  const baseOpts = {
    offsetCents: -50,
    percent: 90,
    fixedPriceCents: 800,
    roundToWholeUnits: false,
  };

  // lowest_sell_minus_1 -> <= 949
  const undercutLowest = resolveListingRepricePrice('lowest_sell_minus_1', baseParams, CNY_WALLET, baseOpts);
  assert.ok(undercutLowest);
  assert.ok(undercutLowest.buyerPaysCents <= 949 && undercutLowest.buyerPaysCents >= 947);

  // lowest_sell -> <= 950
  const followLowest = resolveListingRepricePrice('lowest_sell', baseParams, CNY_WALLET, baseOpts);
  assert.ok(followLowest);
  assert.ok(followLowest.buyerPaysCents <= 950 && followLowest.buyerPaysCents >= 948);

  // offset_current (-50 cents from 1000 -> ~950)
  const offsetRes = resolveListingRepricePrice('offset_current', baseParams, CNY_WALLET, baseOpts);
  assert.ok(offsetRes);
  assert.ok(offsetRes.buyerPaysCents <= 950 && offsetRes.buyerPaysCents >= 948);

  // percent_current (90% of 1000 -> ~900)
  const pctRes = resolveListingRepricePrice('percent_current', baseParams, CNY_WALLET, baseOpts);
  assert.ok(pctRes);
  assert.ok(pctRes.buyerPaysCents <= 900 && pctRes.buyerPaysCents >= 898);

  // fixed_buyer (800) & fixed_seller (800 -> buyer 920)
  const fixedBuyer = resolveListingRepricePrice('fixed_buyer', baseParams, CNY_WALLET, baseOpts);
  assert.ok(fixedBuyer && fixedBuyer.buyerPaysCents <= 800 && fixedBuyer.buyerPaysCents >= 798);
  const fixedSeller = resolveListingRepricePrice('fixed_seller', baseParams, CNY_WALLET, baseOpts);
  assert.ok(fixedSeller);
  assert.equal(fixedSeller.sellerReceivesCents, 800);
  assert.equal(fixedSeller.buyerPaysCents, 920);

  // Per-row manual override takes priority over strategy
  const manualRes = resolveListingRepricePrice(
    'lowest_sell',
    { ...baseParams, manualNewBuyerCents: 1200 },
    CNY_WALLET,
    baseOpts,
  );
  assert.ok(manualRes && manualRes.buyerPaysCents <= 1200 && manualRes.buyerPaysCents >= 1198);

  // Whole-unit snapping snaps sellerReceives to multiples of 100
  const wholeRes = resolveListingRepricePrice(
    'lowest_sell_minus_1',
    baseParams,
    CNY_WALLET,
    { ...baseOpts, roundToWholeUnits: true },
  );
  assert.ok(wholeRes);
  assert.equal(wholeRes.sellerReceivesCents % 100, 0);

  // Interpret UpdateSellListingPrice responses
  const okNow = interpretUpdateSellListingPriceResult(
    { eResult: 1, eUpdateResult: 1, nPrice: 825, bRequiresConfirmation: false },
    825,
  );
  assert.equal(okNow.ok, true);
  assert.equal(okNow.requiresConfirmation, false);
  assert.equal(okNow.finalSellerPriceCents, 825);

  const okMobile = interpretUpdateSellListingPriceResult(
    { eResult: 1, eUpdateResult: 1, nPrice: 700, bRequiresConfirmation: true, eConfirmationMethod: 2 },
    700,
  );
  assert.equal(okMobile.ok, true);
  assert.equal(okMobile.requiresConfirmation, true);
  assert.equal(okMobile.confirmationMethod, 'mobile');

  const cooldown = interpretUpdateSellListingPriceResult(
    { eResult: 1, eUpdateResult: 84, csecCooldown: 185 },
    700,
  );
  assert.equal(cooldown.ok, false);
  assert.equal(cooldown.rateLimited, true);
  assert.equal(cooldown.cooldownSec, 185);
  assert.ok(cooldown.message.includes('4 分钟'));

  const walletLimit = interpretUpdateSellListingPriceResult({ eResult: 1, eUpdateResult: 78 }, 999999);
  assert.equal(walletLimit.ok, false);
  assert.equal(walletLimit.rateLimited, false);
  assert.ok(walletLimit.message.includes('钱包限额'));
});

test('groupMarketListings stacks identical listings highest-price-first and preserves quantity selection; buy_order_graph parses descending tiers', () => {
  const raw = parseSsrMyListingsResponse(
    {
      eResult: 1,
      bMore: false,
      cTotalListings: 3,
      rgListings: [
        {
          listing: { listingid: 'L1', time_created: 200, currencyid: '2023', price: '85', steam_fee: '5', publisher_fee: '10', status: 1 },
          description: { appid: 753, market_hash_name: 'Card-A', market_name: '卡牌 A' },
        },
        {
          listing: { listingid: 'L2', time_created: 100, currencyid: '2023', price: '100', steam_fee: '5', publisher_fee: '10', status: 1 },
          description: { appid: 753, market_hash_name: 'Card-A', market_name: '卡牌 A' },
        },
        {
          listing: { listingid: 'L3', time_created: 150, currencyid: '2023', price: '100', steam_fee: '5', publisher_fee: '10', status: 17 },
          description: { appid: 753, market_hash_name: 'Card-A', market_name: '卡牌 A' },
        },
      ],
    },
    'active',
  );

  const groups = groupMarketListings(raw.items);
  assert.equal(groups.length, 2); // active group (2 items) + to_confirm group (1 item)
  const activeGroup = groups.find((g) => g.status === 'active')!;
  assert.equal(activeGroup.items.length, 2);
  assert.equal(activeGroup.quantityToProcess, 2);
  // Highest buyer price first: L2 (115) before L1 (100)
  assert.equal(activeGroup.items[0].listingid, 'L2');
  assert.equal(activeGroup.items[1].listingid, 'L1');

  // Preserve selection, manual price, and clamp quantityToProcess after one item is removed
  activeGroup.selected = true;
  activeGroup.quantityToProcess = 2;
  activeGroup.manualNewBuyerCents = 94;
  const remaining = raw.items.filter((x) => x.listingid !== 'L2');
  const nextGroups = groupMarketListings(remaining, groups);
  const nextActive = nextGroups.find((g) => g.status === 'active')!;
  assert.equal(nextActive.selected, true);
  assert.equal(nextActive.quantityToProcess, 1);
  assert.equal(nextActive.manualNewBuyerCents, 94);

  // Descending buy_order_graph tiers (cumulative quantities)
  const buyLevels = parseSellOrderGraph(
    [
      [0.82, 27, '27 buy orders at ¥0.82 or higher'],
      [0.81, 34, '34 buy orders at ¥0.81 or higher'],
      [0.80, 39, '39 buy orders at ¥0.80 or higher'],
    ],
    10,
  );
  assert.equal(buyLevels.length, 3);
  assert.equal(buyLevels[0].priceCents, 82);
  assert.equal(buyLevels[0].tierQty, 27);
  assert.equal(buyLevels[1].priceCents, 81);
  assert.equal(buyLevels[1].tierQty, 7);
  assert.equal(buyLevels[2].priceCents, 80);
  assert.equal(buyLevels[2].tierQty, 5);

  // Steam 2026 SSR `/market/orderbook?q=Load` compact pair arrays (non-cumulative per-tier counts)
  const ob = parseSsrOrderBookPayload({
    success: true,
    data: {
      amtMaxBuyOrder: 82,
      amtMinSellOrder: 95,
      eCurrency: 23,
      rgCompactSellOrders: [95, 7, 96, 7, 99, 2, 103, 1],
      rgCompactBuyOrders: [82, 27, 81, 7, 80, 5],
    },
  });
  assert.equal(ob.ok, true);
  assert.equal(ob.eCurrency, 23);
  assert.equal(ob.lowestSellCents, 95);
  assert.equal(ob.highestBuyCents, 82);
  assert.equal(ob.sellOrderLevels.length, 4);
  assert.equal(ob.sellOrderLevels[0].priceCents, 95);
  assert.equal(ob.sellOrderLevels[0].tierQty, 7);
  assert.equal(ob.sellOrderLevels[1].cumulativeQty, 14);
  assert.equal(ob.buyOrderLevels.length, 3);
  assert.equal(ob.buyOrderLevels[0].priceCents, 82);
  assert.equal(ob.buyOrderLevels[0].tierQty, 27);
  assert.equal(ob.buyOrderLevels[2].cumulativeQty, 39);

  // INR wallet_market_minimum = 100 (₹1.00 each for Steam fee & publisher fee => ₹2.00 minimum total fee)
  const inrMinWallet = createWalletFeeConfig({
    wallet_currency: 24,
    wallet_country: 'IN',
    wallet_market_minimum: '100',
  });
  assert.equal(inrMinWallet.feeMinimum, 100);
  // Buyer ₹4.46 => seller ₹2.46 + Steam ₹1.00 + CS2 ₹1.00
  const inr446 = calculateSellerReceivesFromBuyerPays(446, 0.1, inrMinWallet, false);
  assert.equal(inr446.buyerPaysCents, 446);
  assert.equal(inr446.sellerReceivesCents, 246);
  assert.equal(inr446.steamFeeCents, 100);
  assert.equal(inr446.publisherFeeCents, 100);
  // Buyer ₹3.00 (floor) => seller ₹1.00 + Steam ₹1.00 + CS2 ₹1.00
  const inr300 = calculateSellerReceivesFromBuyerPays(300, 0.1, inrMinWallet, false);
  assert.equal(inr300.buyerPaysCents, 300);
  assert.equal(inr300.sellerReceivesCents, 100);
  assert.equal(inr300.totalFeeCents, 200);
});
