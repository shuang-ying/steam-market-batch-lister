import type {
  CalculatedListingPrice,
  CustomPriceMode,
  MarketPriceQuote,
  PricingStrategy,
  RepriceStrategy,
  SellOrderLevel,
  UndercutAnalysis,
  WalletFeeConfig,
} from './types';

export interface UndercutDetectOptions {
  maxQty: number;
  minGapPercent: number;
}

export interface CustomPriceOptions {
  mode: CustomPriceMode;
  fixedPriceCents: number;
  offsetCents: number;
  percent: number;
  roundToWholeUnits?: boolean;
  antiUndercutSkip?: boolean;
  antiUndercutMaxQty?: number;
  antiUndercutMinGapPercent?: number;
}

export interface CurrencyMetaEntry {
  code: string;
  symbol: string;
  prefix: boolean;
  /** True for currencies with no decimal subdivisions on Steam Market (JPY/KRW/IDR/VND/CLP/COP/TWD/CRC/UYU) */
  zeroDecimal?: boolean;
  /** Mirrors Steam global.js g_rgCurrencyData.bWholeUnitsOnly */
  steamWholeUnitsOnly?: boolean;
  /** Fallback Steam wallet_market_minimum (minor units) when page wallet_info omits it (e.g. INR = 100 = ₹1.00) */
  defaultFeeMinimum?: number;
}

export const CURRENCY_META: Record<number, CurrencyMetaEntry> = {
  1: { code: 'USD', symbol: '$', prefix: true },
  2: { code: 'GBP', symbol: '£', prefix: true },
  3: { code: 'EUR', symbol: '€', prefix: false },
  4: { code: 'CHF', symbol: 'CHF ', prefix: true },
  5: { code: 'RUB', symbol: ' руб.', prefix: false, steamWholeUnitsOnly: true },
  6: { code: 'PLN', symbol: ' zł', prefix: false },
  7: { code: 'BRL', symbol: 'R$ ', prefix: true },
  8: { code: 'JPY', symbol: '¥ ', prefix: true, zeroDecimal: true, steamWholeUnitsOnly: true },
  9: { code: 'NOK', symbol: ' kr', prefix: false },
  10: { code: 'IDR', symbol: 'Rp ', prefix: true, zeroDecimal: true, steamWholeUnitsOnly: true },
  11: { code: 'MYR', symbol: 'RM', prefix: true },
  12: { code: 'PHP', symbol: '₱', prefix: true },
  13: { code: 'SGD', symbol: 'S$', prefix: true },
  14: { code: 'THB', symbol: '฿', prefix: true },
  15: { code: 'VND', symbol: '₫', prefix: false, zeroDecimal: true, steamWholeUnitsOnly: true },
  16: { code: 'KRW', symbol: '₩ ', prefix: true, zeroDecimal: true, steamWholeUnitsOnly: true },
  17: { code: 'TRY', symbol: ' TL', prefix: false },
  18: { code: 'UAH', symbol: '₴', prefix: false, steamWholeUnitsOnly: true },
  19: { code: 'MXN', symbol: 'Mex$ ', prefix: true },
  20: { code: 'CAD', symbol: 'CDN$ ', prefix: true },
  21: { code: 'AUD', symbol: 'A$ ', prefix: true },
  22: { code: 'NZD', symbol: 'NZ$ ', prefix: true },
  23: { code: 'CNY', symbol: '¥ ', prefix: true },
  24: { code: 'INR', symbol: '₹ ', prefix: true, steamWholeUnitsOnly: true, defaultFeeMinimum: 100 },
  25: { code: 'CLP', symbol: 'CLP$ ', prefix: true, zeroDecimal: true, steamWholeUnitsOnly: true },
  26: { code: 'PEN', symbol: 'S/.', prefix: true },
  27: { code: 'COP', symbol: 'COL$ ', prefix: true, zeroDecimal: true, steamWholeUnitsOnly: true },
  28: { code: 'ZAR', symbol: 'R ', prefix: true },
  29: { code: 'HKD', symbol: 'HK$ ', prefix: true },
  30: { code: 'TWD', symbol: 'NT$ ', prefix: true, zeroDecimal: true, steamWholeUnitsOnly: true },
  31: { code: 'SAR', symbol: ' SR', prefix: false },
  32: { code: 'AED', symbol: ' AED', prefix: false },
  33: { code: 'SEK', symbol: ' kr', prefix: false },
  34: { code: 'ARS', symbol: 'ARS$ ', prefix: true },
  35: { code: 'ILS', symbol: '₪', prefix: true },
  36: { code: 'BYN', symbol: 'Br', prefix: true },
  37: { code: 'KZT', symbol: '₸', prefix: false, steamWholeUnitsOnly: true },
  38: { code: 'KWD', symbol: ' KD', prefix: false },
  39: { code: 'QAR', symbol: ' QR', prefix: false },
  40: { code: 'CRC', symbol: '₡', prefix: true, zeroDecimal: true, steamWholeUnitsOnly: true },
  41: { code: 'UYU', symbol: '$U', prefix: true, zeroDecimal: true, steamWholeUnitsOnly: true },
  42: { code: 'BGN', symbol: ' лв', prefix: false },
  44: { code: 'CZK', symbol: ' Kč', prefix: false },
  45: { code: 'DKK', symbol: ' kr.', prefix: false },
  46: { code: 'HUF', symbol: ' Ft', prefix: false },
  47: { code: 'RON', symbol: ' lei', prefix: false },
};

export function createWalletFeeConfig(rawWallet?: Record<string, unknown> | null): WalletFeeConfig {
  const walletDetected = Boolean(rawWallet && Number(rawWallet.wallet_currency) > 0);
  const currency = Number(rawWallet?.wallet_currency) || 23;
  const meta = CURRENCY_META[currency] || { code: 'CNY', symbol: '¥ ', prefix: true };
  const country =
    typeof rawWallet?.wallet_country === 'string' && rawWallet.wallet_country
      ? rawWallet.wallet_country
      : 'CN';

  const steamFeePercent = parseFloat(String(rawWallet?.wallet_fee_percent ?? '0.05'));
  const publisherFeePercentDefault = parseFloat(
    String(rawWallet?.wallet_publisher_fee_percent_default ?? '0.10'),
  );
  const defaultMin = meta.defaultFeeMinimum ?? (meta.zeroDecimal ? 100 : 1);
  const rawFeeMin = rawWallet?.wallet_market_minimum ?? rawWallet?.wallet_fee_minimum;
  const parsedFeeMin = rawFeeMin !== undefined && rawFeeMin !== null ? parseInt(String(rawFeeMin), 10) : NaN;
  const feeMinimum = Math.max(1, Number.isFinite(parsedFeeMin) && parsedFeeMin > 0 ? parsedFeeMin : defaultMin);
  const feeBase = Math.max(0, parseInt(String(rawWallet?.wallet_fee_base ?? '0'), 10) || 0);

  return {
    currency,
    currencyCode: meta.code,
    country,
    steamFeePercent: Number.isFinite(steamFeePercent) ? steamFeePercent : 0.05,
    publisherFeePercentDefault: Number.isFinite(publisherFeePercentDefault)
      ? publisherFeePercentDefault
      : 0.1,
    feeMinimum,
    feeBase,
    currencySymbol: meta.symbol,
    symbolPrefix: meta.prefix,
    zeroDecimal: Boolean(meta.zeroDecimal),
    steamWholeUnitsHint: Boolean(meta.steamWholeUnitsOnly),
    walletDetected,
  };
}

function getUnitStep(wallet: WalletFeeConfig, forceWholeUnits?: boolean): number {
  return wallet.zeroDecimal || forceWholeUnits ? 100 : 1;
}

/**
 * Forward Steam Market fee calculation:
 * Given sellerReceivesCents, returns exact steamFee, publisherFee, and buyerPaysCents.
 * Matches Steam's economy.js CalculateAmountToSendForDesiredReceivedAmount.
 */
export function calculateBuyerPaysFromSellerReceives(
  sellerReceivesCents: number,
  publisherFeePercent: number,
  wallet: WalletFeeConfig,
  forceWholeUnits?: boolean,
): CalculatedListingPrice {
  const step = getUnitStep(wallet, forceWholeUnits);
  const minReceived = Math.max(step, wallet.feeMinimum);
  const received = Math.max(minReceived, Math.floor(sellerReceivesCents / step) * step);
  const steamFee = Math.floor(
    Math.max(received * wallet.steamFeePercent, wallet.feeMinimum) + wallet.feeBase,
  );
  const pubFee =
    publisherFeePercent > 0
      ? Math.floor(Math.max(received * publisherFeePercent, wallet.feeMinimum))
      : 0;
  const totalFee = steamFee + pubFee;
  return {
    buyerPaysCents: received + totalFee,
    sellerReceivesCents: received,
    steamFeeCents: steamFee,
    publisherFeeCents: pubFee,
    totalFeeCents: totalFee,
  };
}

/**
 * Minimum valid buyer-pays price (when seller receives the minimum unit).
 */
export function getMinimumBuyerPriceCents(
  publisherFeePercent: number,
  wallet: WalletFeeConfig,
  forceWholeUnits?: boolean,
): number {
  const step = getUnitStep(wallet, forceWholeUnits);
  const minReceived = Math.max(step, wallet.feeMinimum);
  return calculateBuyerPaysFromSellerReceives(minReceived, publisherFeePercent, wallet, forceWholeUnits)
    .buyerPaysCents;
}

/**
 * Inverse Steam Market fee calculation:
 * Given desired buyerPaysCents, computes the maximum valid sellerReceivesCents (snapped to
 * currency unitStep) such that actualBuyerPays <= desiredBuyerPaysCents.
 * Matches Steam's economy.js / 2026 SSR Pe() behavior including wallet_market_minimum & whole-unit handling.
 */
export function calculateSellerReceivesFromBuyerPays(
  desiredBuyerPaysCents: number,
  publisherFeePercent: number,
  wallet: WalletFeeConfig,
  forceWholeUnits?: boolean,
): CalculatedListingPrice {
  const step = getUnitStep(wallet, forceWholeUnits);
  const minReceived = Math.max(step, wallet.feeMinimum);
  const minCalc = calculateBuyerPaysFromSellerReceives(
    minReceived,
    publisherFeePercent,
    wallet,
    forceWholeUnits,
  );
  const target = Math.floor(desiredBuyerPaysCents);

  if (target <= minCalc.buyerPaysCents) {
    return minCalc;
  }

  const totalRate = wallet.steamFeePercent + (publisherFeePercent > 0 ? publisherFeePercent : 0);
  const minFeeCount = publisherFeePercent > 0 ? 2 : 1;
  const maxByMinFees = target - minFeeCount * wallet.feeMinimum - wallet.feeBase;
  const byRate = Math.floor((target - wallet.feeBase) / (1 + totalRate));
  const rawEstimated = Math.max(minReceived, Math.min(byRate, maxByMinFees));
  let estimated = Math.max(minReceived, Math.floor(rawEstimated / step) * step);

  let current = calculateBuyerPaysFromSellerReceives(
    estimated,
    publisherFeePercent,
    wallet,
    forceWholeUnits,
  );

  // Step down if we overshot target
  let guard = 0;
  while (current.buyerPaysCents > target && estimated > minReceived && guard < 200) {
    estimated = Math.max(minReceived, estimated - step);
    current = calculateBuyerPaysFromSellerReceives(
      estimated,
      publisherFeePercent,
      wallet,
      forceWholeUnits,
    );
    guard += 1;
  }

  // Step up while next candidate still does not exceed target
  guard = 0;
  while (guard < 200) {
    const next = calculateBuyerPaysFromSellerReceives(
      estimated + step,
      publisherFeePercent,
      wallet,
      forceWholeUnits,
    );
    if (next.buyerPaysCents <= target) {
      estimated += step;
      current = next;
    } else {
      break;
    }
    guard += 1;
  }

  return current;
}

/**
 * Parses Steam's `itemordershistogram` `sell_order_graph` tuples `[priceMajor, cumulativeQty, label]`
 * into structured price tiers with per-tier and cumulative quantities.
 */
export function parseSellOrderGraph(rawGraph: unknown, maxLevels = 8): SellOrderLevel[] {
  if (!Array.isArray(rawGraph)) return [];
  const levels: SellOrderLevel[] = [];
  let prevCum = 0;

  for (const entry of rawGraph) {
    if (levels.length >= maxLevels) break;
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const priceMajor = Number(entry[0]);
    const cumQty = Math.floor(Number(entry[1]));
    if (!Number.isFinite(priceMajor) || priceMajor <= 0 || !Number.isFinite(cumQty) || cumQty <= 0) {
      continue;
    }
    const priceCents = Math.round(priceMajor * 100);
    const tierQty = Math.max(1, cumQty - prevCum);
    levels.push({
      priceCents,
      tierQty,
      cumulativeQty: cumQty,
    });
    prevCum = cumQty;
  }

  return levels;
}

/**
 * Parses Steam 2026 SSR `/market/orderbook?q=Load` compact arrays `[priceCents0, qty0, priceCents1, qty1, ...]`
 * (where quantities are already exact per-tier counts, not cumulative) into `SellOrderLevel[]`.
 */
export function parseCompactOrderBook(compactArr: unknown, maxLevels = 10): SellOrderLevel[] {
  if (!Array.isArray(compactArr) || compactArr.length < 2) return [];
  const levels: SellOrderLevel[] = [];
  let runningCum = 0;

  for (let i = 0; i + 1 < compactArr.length && levels.length < maxLevels; i += 2) {
    const priceCents = Math.round(Number(compactArr[i]));
    const tierQty = Math.floor(Number(compactArr[i + 1]));
    if (!Number.isFinite(priceCents) || priceCents <= 0 || !Number.isFinite(tierQty) || tierQty <= 0) {
      continue;
    }
    runningCum += tierQty;
    levels.push({
      priceCents,
      tierQty,
      cumulativeQty: runningCum,
    });
  }

  return levels;
}

/**
 * Detects suspected price suppression (undercutting / bait listings):
 * 1) Orderbook mode: checks if the first `<= maxQty` items are priced >= `minGapPercent`%
 *    below the next main price tier (ignoring tiny 1-2 cent rounding ticks on penny items).
 * 2) Median fallback (non-commodity items without sell_order_graph): flags if lowestSellCents
 *    is significantly below 24h medianCents (>= max(minGapPercent, 8)%).
 */
export function detectPriceUndercut(
  quote: MarketPriceQuote | null,
  wallet: WalletFeeConfig,
  options?: UndercutDetectOptions,
): UndercutAnalysis | null {
  if (!quote || quote.lowestSellCents === null || quote.lowestSellCents <= 0) {
    return null;
  }

  const maxQty = Math.max(1, Math.min(20, Math.round(options?.maxQty ?? 3)));
  const minGapPct = Math.max(1, Math.min(50, options?.minGapPercent ?? 5));
  const minAbsDiff = wallet.zeroDecimal ? 100 : 3;

  const levels = quote.sellOrderLevels;
  if (Array.isArray(levels) && levels.length >= 2) {
    const lowest = levels[0].priceCents;
    let anchorIdx: number | null = null;

    for (let i = 0; i < levels.length - 1; i += 1) {
      const cumBeforeNext = levels[i].cumulativeQty;
      if (cumBeforeNext > maxQty) {
        break;
      }
      const nextPrice = levels[i + 1].priceCents;
      if (nextPrice <= lowest) continue;

      const dropFromNext = ((nextPrice - lowest) / nextPrice) * 100;
      const stepDrop = ((nextPrice - levels[i].priceCents) / nextPrice) * 100;

      if (
        nextPrice - lowest >= minAbsDiff &&
        (dropFromNext >= minGapPct || stepDrop >= minGapPct)
      ) {
        anchorIdx = i + 1;
      }
    }

    if (anchorIdx !== null) {
      const anchorPrice = levels[anchorIdx].priceCents;
      const undercutQty = levels[anchorIdx - 1].cumulativeQty;
      const dropPercent = Math.round(((anchorPrice - lowest) / anchorPrice) * 1000) / 10;
      return {
        detected: true,
        source: 'orderbook',
        lowestPriceCents: lowest,
        anchorPriceCents: anchorPrice,
        undercutQty,
        dropPercent,
        anchorTierIndex: anchorIdx,
      };
    }
    return null;
  }

  // Fallback for non-commodity items without sell_order_graph: compare against 24h median price
  if (quote.medianCents !== null && quote.medianCents > quote.lowestSellCents) {
    const effectiveMinGap = Math.max(minGapPct, 8);
    const diff = quote.medianCents - quote.lowestSellCents;
    const dropPercent = Math.round((diff / quote.medianCents) * 1000) / 10;
    if (diff >= minAbsDiff && dropPercent >= effectiveMinGap) {
      return {
        detected: true,
        source: 'median',
        lowestPriceCents: quote.lowestSellCents,
        anchorPriceCents: quote.medianCents,
        undercutQty: null,
        dropPercent,
        anchorTierIndex: null,
      };
    }
  }

  return null;
}

/**
 * Returns the reference lowest sell price to use for pricing strategies:
 * If antiUndercutSkip is enabled and orderbook undercut is detected, returns the main anchor tier price.
 */
export function getEffectiveLowestSellCents(
  quote: MarketPriceQuote | null,
  wallet: WalletFeeConfig,
  customOptions?: CustomPriceOptions,
): number | null {
  if (!quote || quote.lowestSellCents === null) return null;
  if (customOptions?.antiUndercutSkip) {
    const undercut = detectPriceUndercut(quote, wallet, {
      maxQty: customOptions.antiUndercutMaxQty ?? 3,
      minGapPercent: customOptions.antiUndercutMinGapPercent ?? 5,
    });
    if (undercut && undercut.source === 'orderbook') {
      return undercut.anchorPriceCents;
    }
  }
  return quote.lowestSellCents;
}

/**
 * Formats a human-readable hover tooltip showing top 5 sell orderbook depth tiers.
 */
export function formatSellDepthTooltip(
  quote: MarketPriceQuote | null,
  wallet: WalletFeeConfig,
  undercut: UndercutAnalysis | null,
): string {
  if (!quote) return '尚未查价';

  const lines: string[] = [];
  const levels = quote.sellOrderLevels;
  if (Array.isArray(levels) && levels.length > 0) {
    lines.push('卖单深度（价格 × 数量）：');
    const top = levels.slice(0, 5);
    top.forEach((lv, idx) => {
      let tag = '';
      if (undercut?.source === 'orderbook' && undercut.anchorTierIndex !== null) {
        if (idx < undercut.anchorTierIndex) {
          tag = '  ← 疑似压价';
        } else if (idx === undercut.anchorTierIndex) {
          tag = '  ← 主力参考档';
        }
      }
      lines.push(`#${idx + 1}  ${formatCents(lv.priceCents, wallet)} × ${lv.tierQty} 件${tag}`);
    });
  } else {
    lines.push(`最低卖价：${formatCents(quote.lowestSellCents, wallet)}`);
    if (quote.medianCents !== null) {
      lines.push(`近期成交中位价：${formatCents(quote.medianCents, wallet)}`);
    }
    if (undercut?.source === 'median') {
      lines.push(`⚠ 当前最低卖价低于中位价 ${undercut.dropPercent.toFixed(1)}%`);
    }
  }

  return lines.join('\n');
}

/**
 * Computes the target listing price for a given strategy and quote.
 * Returns null if the quote doesn't contain the required price for the selected strategy.
 */
export function resolveStrategyPrice(
  strategy: PricingStrategy,
  quote: MarketPriceQuote | null,
  manualBuyerPriceCents: number | null,
  publisherFeePercent: number,
  wallet: WalletFeeConfig,
  customOptions?: CustomPriceOptions,
): CalculatedListingPrice | null {
  const forceWhole = Boolean(customOptions?.roundToWholeUnits);

  if (
    manualBuyerPriceCents !== null &&
    Number.isFinite(manualBuyerPriceCents) &&
    manualBuyerPriceCents > 0
  ) {
    return calculateSellerReceivesFromBuyerPays(
      manualBuyerPriceCents,
      publisherFeePercent,
      wallet,
      forceWhole,
    );
  }

  const step = getUnitStep(wallet, forceWhole);
  const minBuyer = getMinimumBuyerPriceCents(publisherFeePercent, wallet, forceWhole);
  const effectiveLowestSell = getEffectiveLowestSellCents(quote, wallet, customOptions);

  if (strategy === 'custom' && customOptions) {
    switch (customOptions.mode) {
      case 'fixed_buyer': {
        if (!Number.isFinite(customOptions.fixedPriceCents) || customOptions.fixedPriceCents <= 0) {
          return null;
        }
        return calculateSellerReceivesFromBuyerPays(
          Math.max(minBuyer, Math.floor(customOptions.fixedPriceCents)),
          publisherFeePercent,
          wallet,
          forceWhole,
        );
      }
      case 'fixed_seller': {
        if (!Number.isFinite(customOptions.fixedPriceCents) || customOptions.fixedPriceCents <= 0) {
          return null;
        }
        return calculateBuyerPaysFromSellerReceives(
          Math.max(step, Math.floor(customOptions.fixedPriceCents)),
          publisherFeePercent,
          wallet,
          forceWhole,
        );
      }
      case 'offset_lowest_sell': {
        if (effectiveLowestSell === null) return null;
        const target = Math.max(
          minBuyer,
          Math.round(effectiveLowestSell + customOptions.offsetCents),
        );
        return calculateSellerReceivesFromBuyerPays(target, publisherFeePercent, wallet, forceWhole);
      }
      case 'percent_lowest_sell': {
        if (effectiveLowestSell === null) return null;
        if (!Number.isFinite(customOptions.percent) || customOptions.percent <= 0) return null;
        const scaled = Math.round((effectiveLowestSell * customOptions.percent) / 100);
        const target = Math.max(minBuyer, scaled);
        return calculateSellerReceivesFromBuyerPays(target, publisherFeePercent, wallet, forceWhole);
      }
    }
  }

  if (!quote) {
    return null;
  }

  let targetBuyer: number | null = null;

  switch (strategy) {
    case 'lowest_sell':
      targetBuyer = effectiveLowestSell;
      break;
    case 'lowest_sell_minus_1':
      if (effectiveLowestSell !== null) {
        targetBuyer = Math.max(minBuyer, effectiveLowestSell - step);
      }
      break;
    case 'highest_buy':
      targetBuyer = quote.highestBuyCents;
      break;
    case 'custom':
      return null;
  }

  if (targetBuyer === null || !Number.isFinite(targetBuyer) || targetBuyer <= 0) {
    return null;
  }

  return calculateSellerReceivesFromBuyerPays(targetBuyer, publisherFeePercent, wallet, forceWhole);
}

/**
 * Parses formatted Steam price strings like "¥ 0.28", "$1,234.56", "1.234,56€", "12,--€", "45,90 руб."
 * into integer minor currency units (cents).
 */
export function parseSteamPriceToCents(priceStr: string | null | undefined): number | null {
  if (!priceStr || typeof priceStr !== 'string') {
    return null;
  }

  const normalized = priceStr.trim().replace(/--/g, '00');
  const numericCore = normalized.replace(/^[^0-9]+|[^0-9]+$/g, '');
  const cleaned = numericCore.replace(/[^0-9.,]/g, '');
  if (!cleaned) {
    return null;
  }

  const lastDot = cleaned.lastIndexOf('.');
  const lastComma = cleaned.lastIndexOf(',');

  let majorMinorNumber: number;

  if (lastDot !== -1 && lastComma !== -1) {
    if (lastDot > lastComma) {
      majorMinorNumber = parseFloat(cleaned.replace(/,/g, ''));
    } else {
      majorMinorNumber = parseFloat(cleaned.replace(/\./g, '').replace(',', '.'));
    }
  } else if (lastComma !== -1) {
    if (/^[1-9]\d{0,2}(,\d{3})+$/.test(cleaned)) {
      majorMinorNumber = parseFloat(cleaned.replace(/,/g, ''));
    } else {
      const afterComma = cleaned.slice(lastComma + 1);
      if (afterComma.length === 2 || afterComma.length === 1) {
        majorMinorNumber = parseFloat(cleaned.replace(',', '.'));
      } else {
        majorMinorNumber = parseFloat(cleaned.replace(/,/g, ''));
      }
    }
  } else if (lastDot !== -1) {
    if (/^[1-9]\d{0,2}(\.\d{3})+$/.test(cleaned)) {
      majorMinorNumber = parseFloat(cleaned.replace(/\./g, ''));
    } else {
      const afterDot = cleaned.slice(lastDot + 1);
      if (afterDot.length === 3 && cleaned.indexOf('.') === lastDot && cleaned.length > 4) {
        majorMinorNumber = parseFloat(cleaned.replace(/\./g, ''));
      } else {
        majorMinorNumber = parseFloat(cleaned);
      }
    }
  } else {
    majorMinorNumber = parseFloat(cleaned);
  }

  if (!Number.isFinite(majorMinorNumber) || majorMinorNumber < 0) {
    return null;
  }

  return Math.round(majorMinorNumber * 100);
}

/**
 * Format integer minor units (cents) for display.
 */
export function formatCents(cents: number | null | undefined, wallet: WalletFeeConfig): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) {
    return '--';
  }
  const value = wallet.zeroDecimal
    ? Math.round(cents / 100).toString()
    : (cents / 100).toFixed(2);
  return wallet.symbolPrefix
    ? `${wallet.currencySymbol}${value}`
    : `${value}${wallet.currencySymbol}`;
}

/**
 * Format cents as plain editable decimal input string (e.g. "0.28" or "150").
 */
export function centsToInputValue(cents: number | null | undefined, wallet: WalletFeeConfig): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) {
    return '';
  }
  return wallet.zeroDecimal ? Math.round(cents / 100).toString() : (cents / 100).toFixed(2);
}

/**
 * Parse plain user input string like "0.28" or "12.5" into integer cents.
 */
export function inputValueToCents(input: string): number | null {
  const trimmed = input.trim().replace(/,/g, '.');
  if (!trimmed) {
    return null;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) {
    return null;
  }
  return Math.round(num * 100);
}

/**
 * Parse signed numeric offset string like "-0.05" or "0.10" into integer cents.
 */
export function signedInputValueToCents(input: string): number | null {
  const trimmed = input.trim().replace(/,/g, '.');
  if (!trimmed) {
    return null;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return null;
  }
  return Math.round(num * 100);
}

/**
 * Convert wallet currency cents to CNY yuan using exchange rate `1 <walletCurrency> = rateToCny CNY`.
 */
export function centsToCnyYuan(
  cents: number | null | undefined,
  rateToCny: number | null | undefined,
): number | null {
  if (
    cents === null ||
    cents === undefined ||
    !Number.isFinite(cents) ||
    rateToCny === null ||
    rateToCny === undefined ||
    !Number.isFinite(rateToCny) ||
    rateToCny <= 0
  ) {
    return null;
  }
  return (cents / 100) * rateToCny;
}

export function formatCnyYuan(yuan: number | null | undefined): string {
  if (yuan === null || yuan === undefined || !Number.isFinite(yuan)) {
    return '--';
  }
  return `¥${yuan.toFixed(2)}`;
}

/**
 * Computes 余额率 = 成本价(CNY) / 实际获得价(CNY), formatted to 3 decimal places.
 * Example: cost = 1 CNY, seller net = 1.5 CNY -> ratio = 0.6666... -> "0.667".
 */
export function calculateBalanceRatio(
  costPriceCny: number | null | undefined,
  sellerReceivesCnyYuan: number | null | undefined,
): { ratio: number; formatted: string } | null {
  if (
    costPriceCny === null ||
    costPriceCny === undefined ||
    !Number.isFinite(costPriceCny) ||
    costPriceCny <= 0 ||
    sellerReceivesCnyYuan === null ||
    sellerReceivesCnyYuan === undefined ||
    !Number.isFinite(sellerReceivesCnyYuan) ||
    sellerReceivesCnyYuan <= 0
  ) {
    return null;
  }
  const ratio = costPriceCny / sellerReceivesCnyYuan;
  return {
    ratio,
    formatted: ratio.toFixed(3),
  };
}

export function getBalanceRatioClass(
  ratio: number | null | undefined,
  emptyClass = 'smbl-muted',
): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) {
    return emptyClass;
  }
  if (ratio <= 0.72) return 'smbl-ratio-good';
  if (ratio <= 0.85) return 'smbl-ratio-mid';
  if (ratio <= 1.0) return 'smbl-ratio-warn';
  return 'smbl-ratio-bad';
}

/**
 * Evaluates whether a listing price exceeds the user's high-value threshold (`highValueThresholdCents`,
 * configured in CNY minor units e.g. 10000 = ¥100.00).
 * Converts non-CNY wallet prices via `fxRateToCny` so low-unit currencies (JPY/KRW/IDR/VND)
 * do not falsely trigger red alerts on cheap items.
 */
export function isHighValueListing(
  buyerPaysCents: number,
  highValueThresholdCents: number,
  wallet: WalletFeeConfig,
  fxRateToCny: number | null,
): boolean {
  if (highValueThresholdCents <= 0 || !Number.isFinite(buyerPaysCents) || buyerPaysCents <= 0) {
    return false;
  }
  if (wallet.currencyCode === 'CNY') {
    return buyerPaysCents >= highValueThresholdCents;
  }
  if (fxRateToCny !== null && Number.isFinite(fxRateToCny) && fxRateToCny > 0) {
    return Math.round(buyerPaysCents * fxRateToCny) >= highValueThresholdCents;
  }
  if (wallet.zeroDecimal) {
    return false;
  }
  return buyerPaysCents >= highValueThresholdCents;
}

export function getCustomModeLabel(mode: CustomPriceMode): string {
  switch (mode) {
    case 'fixed_buyer':
      return '固定买家付';
    case 'fixed_seller':
      return '固定卖家实收';
    case 'offset_lowest_sell':
      return '最低卖价加减偏移';
    case 'percent_lowest_sell':
      return '最低卖价按比例';
  }
}

export function getStrategyLabel(strategy: PricingStrategy, customOptions?: CustomPriceOptions): string {
  switch (strategy) {
    case 'lowest_sell':
      return '最低卖价';
    case 'lowest_sell_minus_1':
      return '最低卖价 -0.01';
    case 'highest_buy':
      return '最高求购 (秒出)';
    case 'custom':
      return customOptions ? `自定义价格 (${getCustomModeLabel(customOptions.mode)})` : '自定义价格';
  }
}

export interface RepriceStrategyOptions {
  /** Signed buyer-price offset in minor units for `offset_current` (e.g. -10 = -0.10) */
  offsetCents: number;
  /** Percentage of current buyer price for `percent_current` (e.g. 95 = 95%) */
  percent: number;
  /** Fixed price in minor units for `fixed_buyer` / `fixed_seller` */
  fixedPriceCents: number;
  /** Force rounding seller payout to whole currency units */
  roundToWholeUnits?: boolean;
  /** Auto-skip low-volume undercut sell tiers when repricing off lowest sell */
  antiUndercutSkip?: boolean;
  /** Max cumulative items in front tiers to consider as price suppression bait (default 3) */
  antiUndercutMaxQty?: number;
  /** Min percentage gap between bait tier and main tier to flag as undercut (default 5%) */
  antiUndercutMinGapPercent?: number;
}

/**
 * Computes the target per-unit listing price for batch repricing an active market listing.
 * Returns null if required inputs (e.g. currentLowestCents) are missing.
 */
export function resolveListingRepricePrice(
  strategy: RepriceStrategy,
  params: {
    currentBuyerPerUnitCents: number;
    currentLowestCents: number | null;
    currentHighestBuyCents?: number | null;
    currentQuote?: MarketPriceQuote | null;
    manualNewBuyerCents?: number | null;
    publisherFeePercent: number;
  },
  wallet: WalletFeeConfig,
  options: RepriceStrategyOptions,
): CalculatedListingPrice | null {
  const forceWhole = Boolean(options.roundToWholeUnits);
  const step = getUnitStep(wallet, forceWhole);
  const minBuyer = getMinimumBuyerPriceCents(params.publisherFeePercent, wallet, forceWhole);

  if (
    params.manualNewBuyerCents !== undefined &&
    params.manualNewBuyerCents !== null &&
    Number.isFinite(params.manualNewBuyerCents) &&
    params.manualNewBuyerCents > 0
  ) {
    return calculateSellerReceivesFromBuyerPays(
      Math.max(minBuyer, Math.floor(params.manualNewBuyerCents)),
      params.publisherFeePercent,
      wallet,
      forceWhole,
    );
  }

  let effectiveLowestCents = params.currentLowestCents;
  if (options.antiUndercutSkip && params.currentQuote) {
    const undercut = detectPriceUndercut(params.currentQuote, wallet, {
      maxQty: options.antiUndercutMaxQty ?? 3,
      minGapPercent: options.antiUndercutMinGapPercent ?? 5,
    });
    if (undercut && undercut.source === 'orderbook') {
      effectiveLowestCents = undercut.anchorPriceCents;
    }
  }

  switch (strategy) {
    case 'lowest_sell': {
      if (effectiveLowestCents === null || effectiveLowestCents <= 0) return null;
      return calculateSellerReceivesFromBuyerPays(
        Math.max(minBuyer, Math.floor(effectiveLowestCents)),
        params.publisherFeePercent,
        wallet,
        forceWhole,
      );
    }
    case 'lowest_sell_minus_1': {
      if (effectiveLowestCents === null || effectiveLowestCents <= 0) return null;
      const target = Math.max(minBuyer, Math.floor(effectiveLowestCents) - step);
      return calculateSellerReceivesFromBuyerPays(
        target,
        params.publisherFeePercent,
        wallet,
        forceWhole,
      );
    }
    case 'highest_buy': {
      const highestBuy =
        params.currentHighestBuyCents ?? params.currentQuote?.highestBuyCents ?? null;
      if (highestBuy === null || highestBuy <= 0) return null;
      return calculateSellerReceivesFromBuyerPays(
        Math.max(minBuyer, Math.floor(highestBuy)),
        params.publisherFeePercent,
        wallet,
        forceWhole,
      );
    }
    case 'offset_current': {
      if (params.currentBuyerPerUnitCents <= 0 || !Number.isFinite(options.offsetCents)) {
        return null;
      }
      const target = Math.max(
        minBuyer,
        Math.round(params.currentBuyerPerUnitCents + options.offsetCents),
      );
      return calculateSellerReceivesFromBuyerPays(
        target,
        params.publisherFeePercent,
        wallet,
        forceWhole,
      );
    }
    case 'percent_current': {
      if (
        params.currentBuyerPerUnitCents <= 0 ||
        !Number.isFinite(options.percent) ||
        options.percent <= 0
      ) {
        return null;
      }
      const target = Math.max(
        minBuyer,
        Math.round((params.currentBuyerPerUnitCents * options.percent) / 100),
      );
      return calculateSellerReceivesFromBuyerPays(
        target,
        params.publisherFeePercent,
        wallet,
        forceWhole,
      );
    }
    case 'fixed_buyer': {
      if (!Number.isFinite(options.fixedPriceCents) || options.fixedPriceCents <= 0) {
        return null;
      }
      return calculateSellerReceivesFromBuyerPays(
        Math.max(minBuyer, Math.floor(options.fixedPriceCents)),
        params.publisherFeePercent,
        wallet,
        forceWhole,
      );
    }
    case 'fixed_seller': {
      if (!Number.isFinite(options.fixedPriceCents) || options.fixedPriceCents <= 0) {
        return null;
      }
      return calculateBuyerPaysFromSellerReceives(
        Math.max(step, Math.floor(options.fixedPriceCents)),
        params.publisherFeePercent,
        wallet,
        forceWhole,
      );
    }
  }
}

export function getRepriceStrategyLabel(strategy: RepriceStrategy): string {
  switch (strategy) {
    case 'lowest_sell_minus_1':
      return '现最低卖价 -0.01';
    case 'lowest_sell':
      return '跟随现最低卖价';
    case 'highest_buy':
      return '按最高求购秒出';
    case 'offset_current':
      return '按原价加减金额';
    case 'percent_current':
      return '按原价百分比';
    case 'fixed_buyer':
      return '统一固定标价';
    case 'fixed_seller':
      return '统一固定实收';
  }
}
