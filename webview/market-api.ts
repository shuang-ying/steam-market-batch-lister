import { buildSteamIconUrl, resolveSteamLanguage } from './inventory';
import {
  parseCompactOrderBook,
  parseSellOrderGraph,
  parseSteamPriceToCents,
} from './pricing';
import {
  FEATURED_GAMES,
  type MarketListingGroup,
  type MarketListingItem,
  type MarketListingStatus,
  type MarketPriceQuote,
  type SellOrderLevel,
  type WalletFeeConfig,
} from './types';

const NAMEID_STORAGE_KEY = 'smbl_item_nameid_cache_v1';
const QUOTE_SESSION_STORAGE_KEY = 'smbl_quote_cache_v1';
const MAX_NAMEID_CACHE_ENTRIES = 5000;
const MAX_SESSION_QUOTE_ENTRIES = 600;
const QUOTE_CACHE_TTL_MS = 3 * 60 * 1000;

interface NameIdCacheMap {
  [cacheKey: string]: string;
}

const memoryQuoteCache = new Map<string, MarketPriceQuote>();
let sessionQuoteHydrated = false;
let sessionQuoteSaveTimer: ReturnType<typeof setTimeout> | null = null;
let memoryNameIdCache: NameIdCacheMap | null = null;

function ensureSessionQuoteCacheHydrated(): void {
  if (sessionQuoteHydrated) return;
  sessionQuoteHydrated = true;
  if (typeof sessionStorage === 'undefined') return;
  try {
    const raw = sessionStorage.getItem(QUOTE_SESSION_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, MarketPriceQuote> | null;
    if (!parsed || typeof parsed !== 'object') return;
    const now = Date.now();
    for (const [k, q] of Object.entries(parsed)) {
      if (
        q &&
        typeof q === 'object' &&
        typeof q.fetchedAt === 'number' &&
        now - q.fetchedAt < QUOTE_CACHE_TTL_MS &&
        !memoryQuoteCache.has(k)
      ) {
        memoryQuoteCache.set(k, q);
      }
    }
  } catch {
    // ignore storage errors
  }
}

function scheduleSessionQuotePersist(): void {
  if (typeof sessionStorage === 'undefined' || sessionQuoteSaveTimer !== null) return;
  sessionQuoteSaveTimer = setTimeout(() => {
    sessionQuoteSaveTimer = null;
    try {
      const now = Date.now();
      const entries = Array.from(memoryQuoteCache.entries())
        .filter(([, q]) => now - q.fetchedAt < QUOTE_CACHE_TTL_MS)
        .slice(-MAX_SESSION_QUOTE_ENTRIES);
      const obj: Record<string, MarketPriceQuote> = {};
      for (const [k, q] of entries) {
        obj[k] = q;
      }
      sessionStorage.setItem(QUOTE_SESSION_STORAGE_KEY, JSON.stringify(obj));
    } catch {
      // ignore quota errors
    }
  }, 500);
}

function storeMarketQuoteCache(quoteKey: string, quote: MarketPriceQuote): void {
  ensureSessionQuoteCacheHydrated();
  memoryQuoteCache.set(quoteKey, quote);
  if (memoryQuoteCache.size > MAX_SESSION_QUOTE_ENTRIES) {
    const firstKey = memoryQuoteCache.keys().next().value;
    if (firstKey !== undefined) {
      memoryQuoteCache.delete(firstKey);
    }
  }
  scheduleSessionQuotePersist();
}

export function getCachedMarketQuote(
  appid: number,
  marketHashName: string,
  wallet: WalletFeeConfig,
  includeBuyOrder = true,
): MarketPriceQuote | null {
  ensureSessionQuoteCacheHydrated();
  const quoteKey = `${wallet.currency}:${appid}:${marketHashName}`;
  const cached = memoryQuoteCache.get(quoteKey);
  if (
    cached &&
    Date.now() - cached.fetchedAt < QUOTE_CACHE_TTL_MS &&
    (!includeBuyOrder || cached.source !== 'overview')
  ) {
    return cached;
  }
  return null;
}

function loadNameIdCache(): NameIdCacheMap {
  if (memoryNameIdCache) return memoryNameIdCache;
  try {
    const raw = localStorage.getItem(NAMEID_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object') {
        memoryNameIdCache = parsed as NameIdCacheMap;
        return memoryNameIdCache;
      }
    }
  } catch {
    // ignore storage errors
  }
  memoryNameIdCache = {};
  return memoryNameIdCache;
}

function saveNameIdCacheEntry(key: string, itemNameId: string): void {
  const cache = loadNameIdCache();
  cache[key] = itemNameId;
  const keys = Object.keys(cache);
  if (keys.length > MAX_NAMEID_CACHE_ENTRIES) {
    const removeCount = keys.length - MAX_NAMEID_CACHE_ENTRIES;
    for (let i = 0; i < removeCount; i += 1) {
      delete cache[keys[i]];
    }
  }
  try {
    localStorage.setItem(NAMEID_STORAGE_KEY, JSON.stringify(cache));
  } catch {
    // ignore quota errors
  }
}

export function getCachedItemNameId(appid: number, marketHashName: string): string | null {
  const cache = loadNameIdCache();
  return cache[`${appid}:${marketHashName}`] || null;
}

export class SteamRateLimitError extends Error {
  public readonly status: number;

  constructor(message: string, status = 429) {
    super(message);
    this.name = 'SteamRateLimitError';
    this.status = status;
  }
}

export function clearMemoryQuoteCache(): void {
  memoryQuoteCache.clear();
  if (sessionQuoteSaveTimer !== null) {
    clearTimeout(sessionQuoteSaveTimer);
    sessionQuoteSaveTimer = null;
  }
  if (typeof sessionStorage !== 'undefined') {
    try {
      sessionStorage.removeItem(QUOTE_SESSION_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Sleeps for `totalMs` while reporting remaining seconds every 500ms, supporting abort and early skip.
 */
export async function sleepCountdownWithSkip(
  totalMs: number,
  options: {
    signal?: AbortSignal;
    shouldSkip: () => boolean;
    onTick: (remainingSec: number) => void;
  },
): Promise<boolean> {
  const endTime = Date.now() + totalMs;
  while (true) {
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (options.shouldSkip()) {
      return true;
    }
    const remainingMs = endTime - Date.now();
    if (remainingMs <= 0) {
      return false;
    }
    options.onTick(Math.ceil(remainingMs / 1000));
    await sleepWithAbort(Math.min(500, remainingMs), options.signal);
  }
}

async function fetchWithRateLimitRetry(
  url: string,
  init: RequestInit,
  options?: {
    signal?: AbortSignal;
    maxRetries?: number;
    onRateLimit?: (waitMs: number, attempt: number) => void;
  },
): Promise<Response> {
  const maxRetries = options?.maxRetries ?? 3;
  let attempt = 0;

  while (true) {
    if (options?.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const res = await fetch(url, {
      ...init,
      credentials: 'include',
      signal: options?.signal,
    });

    if (res.status === 429 || res.status === 502 || res.status === 503) {
      if (attempt >= maxRetries) {
        return res;
      }
      attempt += 1;
      const retryAfterSec = parseInt(res.headers.get('Retry-After') || '', 10);
      const baseWaitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? retryAfterSec * 1000
        : Math.min(60000, 5000 * Math.pow(2, attempt - 1));
      const jitterMs = Math.floor(Math.random() * 1200);
      const waitMs = baseWaitMs + jitterMs;
      options?.onRateLimit?.(waitMs, attempt);
      await sleepWithAbort(waitMs, options?.signal);
      continue;
    }

    return res;
  }
}

async function fetchItemNameId(
  appid: number,
  marketHashName: string,
  options?: {
    signal?: AbortSignal;
    onRateLimit?: (waitMs: number, attempt: number) => void;
  },
): Promise<string | null> {
  const key = `${appid}:${marketHashName}`;
  const cached = getCachedItemNameId(appid, marketHashName);
  if (cached) {
    return cached;
  }

  const url = `https://steamcommunity.com/market/listings/${appid}/${encodeURIComponent(marketHashName)}`;
  const res = await fetchWithRateLimitRetry(url, { method: 'GET' }, options);
  if (res.status === 429) {
    throw new SteamRateLimitError('获取商品页面触发 Steam 429 限流', 429);
  }
  if (!res.ok) {
    throw new Error(`获取商品页面失败 (HTTP ${res.status})`);
  }

  const html = await res.text();
  const match = html.match(/Market_LoadOrderSpread\(\s*(\d+)\s*\)/);
  if (!match) {
    return null;
  }

  const itemNameId = match[1];
  saveNameIdCacheEntry(key, itemNameId);
  return itemNameId;
}

async function fetchPriceOverview(
  appid: number,
  marketHashName: string,
  wallet: WalletFeeConfig,
  options?: {
    signal?: AbortSignal;
    onRateLimit?: (waitMs: number, attempt: number) => void;
  },
): Promise<{ lowestSellCents: number | null; medianCents: number | null; volume?: string }> {
  const params = new URLSearchParams({
    country: wallet.country,
    currency: String(wallet.currency),
    appid: String(appid),
    market_hash_name: marketHashName,
  });
  const url = `https://steamcommunity.com/market/priceoverview/?${params.toString()}`;
  const res = await fetchWithRateLimitRetry(url, { method: 'GET' }, options);
  if (res.status === 429) {
    throw new SteamRateLimitError('查询市场概览触发 Steam 429 限流', 429);
  }
  if (!res.ok) {
    throw new Error(`查询市场概览失败 (HTTP ${res.status})`);
  }
  const data = (await res.json()) as {
    success?: boolean;
    lowest_price?: string;
    median_price?: string;
    volume?: string;
  };
  if (!data?.success) {
    return { lowestSellCents: null, medianCents: null };
  }
  return {
    lowestSellCents: parseSteamPriceToCents(data.lowest_price),
    medianCents: parseSteamPriceToCents(data.median_price),
    volume: data.volume,
  };
}

async function fetchOrderHistogram(
  itemNameId: string,
  wallet: WalletFeeConfig,
  options?: {
    signal?: AbortSignal;
    onRateLimit?: (waitMs: number, attempt: number) => void;
  },
): Promise<{
  lowestSellCents: number | null;
  highestBuyCents: number | null;
  sellOrderLevels: SellOrderLevel[];
  buyOrderLevels: SellOrderLevel[];
}> {
  const params = new URLSearchParams({
    country: wallet.country,
    language: resolveSteamLanguage(),
    currency: String(wallet.currency),
    item_nameid: itemNameId,
    two_factor: '0',
  });
  const url = `https://steamcommunity.com/market/itemordershistogram?${params.toString()}`;
  const res = await fetchWithRateLimitRetry(url, { method: 'GET' }, options);
  if (res.status === 429) {
    throw new SteamRateLimitError('查询挂单簿触发 Steam 429 限流', 429);
  }
  if (!res.ok) {
    throw new Error(`查询挂单簿失败 (HTTP ${res.status})`);
  }
  const data = (await res.json()) as {
    success?: number | boolean;
    lowest_sell_order?: string | number | null;
    highest_buy_order?: string | number | null;
    sell_order_graph?: unknown;
    buy_order_graph?: unknown;
  };

  if (!data || (data.success !== 1 && data.success !== true)) {
    return { lowestSellCents: null, highestBuyCents: null, sellOrderLevels: [], buyOrderLevels: [] };
  }

  const parseOrderInt = (v: string | number | null | undefined): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = parseInt(String(v), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  return {
    lowestSellCents: parseOrderInt(data.lowest_sell_order),
    highestBuyCents: parseOrderInt(data.highest_buy_order),
    sellOrderLevels: parseSellOrderGraph(data.sell_order_graph, 10),
    buyOrderLevels: parseSellOrderGraph(data.buy_order_graph, 10),
  };
}

export interface RawSteamSsrOrderBookData {
  amtMaxBuyOrder?: number | null;
  amtMinSellOrder?: number | null;
  eCurrency?: number | null;
  cBuyOrders?: number | null;
  cSellOrders?: number | null;
  rgCompactBuyOrders?: unknown;
  rgCompactSellOrders?: unknown;
}

export interface RawSteamSsrOrderBookResponse {
  success?: boolean;
  data?: RawSteamSsrOrderBookData | null;
}

/**
 * Pure parser for Steam 2026 SSR `/market/orderbook?q=Load&qp=[appid, marketHashName]` response.
 */
export function parseSsrOrderBookPayload(
  raw: RawSteamSsrOrderBookResponse | null | undefined,
): {
  ok: boolean;
  hasExplicitOrderBook: boolean;
  eCurrency: number | null;
  lowestSellCents: number | null;
  highestBuyCents: number | null;
  sellOrderLevels: SellOrderLevel[];
  buyOrderLevels: SellOrderLevel[];
} {
  const book = raw?.success ? raw.data : null;
  if (!book || typeof book !== 'object') {
    return {
      ok: false,
      hasExplicitOrderBook: false,
      eCurrency: null,
      lowestSellCents: null,
      highestBuyCents: null,
      sellOrderLevels: [],
      buyOrderLevels: [],
    };
  }

  const sellOrderLevels = parseCompactOrderBook(book.rgCompactSellOrders, 10);
  const buyOrderLevels = parseCompactOrderBook(book.rgCompactBuyOrders, 10);
  const hasExplicitOrderBook =
    Array.isArray(book.rgCompactSellOrders) ||
    Array.isArray(book.rgCompactBuyOrders) ||
    book.cSellOrders === 0 ||
    book.cBuyOrders === 0;

  const rawMinSell = Number(book.amtMinSellOrder ?? 0);
  const rawMaxBuy = Number(book.amtMaxBuyOrder ?? 0);
  const lowestSellCents =
    Number.isFinite(rawMinSell) && rawMinSell > 0
      ? Math.round(rawMinSell)
      : sellOrderLevels[0]?.priceCents ?? null;
  const highestBuyCents =
    Number.isFinite(rawMaxBuy) && rawMaxBuy > 0
      ? Math.round(rawMaxBuy)
      : buyOrderLevels[0]?.priceCents ?? null;
  const eCurrency =
    book.eCurrency !== undefined && book.eCurrency !== null && Number(book.eCurrency) > 0
      ? Math.round(Number(book.eCurrency))
      : null;

  return {
    ok: true,
    hasExplicitOrderBook,
    eCurrency,
    lowestSellCents,
    highestBuyCents,
    sellOrderLevels,
    buyOrderLevels,
  };
}

const MARKET_SSR_ORDERBOOK_ROUTE = 'https://steamcommunity.com/market/orderbook';

async function fetchSsrOrderBook(
  appid: number,
  marketHashName: string,
  options?: {
    signal?: AbortSignal;
    onRateLimit?: (waitMs: number, attempt: number) => void;
  },
): Promise<ReturnType<typeof parseSsrOrderBookPayload>> {
  const raw = await callMarketSsrQueryAction<RawSteamSsrOrderBookResponse>(
    'Load',
    [appid, marketHashName],
    {
      route: MARKET_SSR_ORDERBOOK_ROUTE,
      signal: options?.signal,
      maxRetries: 3,
      onRateLimit: options?.onRateLimit,
    },
  );
  return parseSsrOrderBookPayload(raw);
}

export interface FetchQuoteOptions {
  /** When true, always ensure highest_buy_order is queried. */
  includeBuyOrder: boolean;
  forceRefresh?: boolean;
  signal?: AbortSignal;
  onRateLimit?: (waitMs: number, attempt: number) => void;
}

/**
 * Fetches market quote for an item with smart caching & 1-call orderbook retrieval:
 * - Primary (Steam 2026 SSR): `GET /market/orderbook?q=Load&qp=[appid, marketHashName]` returns
 *   exact integer `amtMinSellOrder`, `amtMaxBuyOrder`, AND top-10 sell/buy orderbook depth in 1 call
 *   (works for both commodity items AND non-commodity skins without scraping `item_nameid`).
 * - Fallback (legacy Steam edges or currency mismatch): `itemordershistogram` / `priceoverview`.
 */
export async function fetchMarketQuote(
  appid: number,
  marketHashName: string,
  wallet: WalletFeeConfig,
  options: FetchQuoteOptions,
): Promise<MarketPriceQuote> {
  const quoteKey = `${wallet.currency}:${appid}:${marketHashName}`;
  if (!options.forceRefresh) {
    const cached = getCachedMarketQuote(appid, marketHashName, wallet, options.includeBuyOrder);
    if (cached) {
      return cached;
    }
  }

  // 1. Primary: Steam 2026 SSR 1-call `/market/orderbook?q=Load`
  try {
    const ob = await fetchSsrOrderBook(appid, marketHashName, options);
    const currencyMatches =
      !wallet.walletDetected || !ob.eCurrency || ob.eCurrency === wallet.currency;

    if (
      ob.ok &&
      currencyMatches &&
      (ob.lowestSellCents !== null || ob.highestBuyCents !== null || ob.hasExplicitOrderBook)
    ) {
      const quote: MarketPriceQuote = {
        lowestSellCents: ob.lowestSellCents,
        highestBuyCents: ob.highestBuyCents,
        medianCents: null,
        sellOrderLevels: ob.sellOrderLevels,
        buyOrderLevels: ob.buyOrderLevels,
        source: 'histogram',
        fetchedAt: Date.now(),
      };
      storeMarketQuoteCache(quoteKey, quote);
      return quote;
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    if (err instanceof SteamRateLimitError) throw err;
    // Otherwise fall through to legacy histogram / priceoverview fallback
  }

  // 2. Fallback: legacy item_nameid -> itemordershistogram / priceoverview
  const cachedNameId = getCachedItemNameId(appid, marketHashName);
  const shouldUseHistogram = options.includeBuyOrder || Boolean(cachedNameId);

  let quote: MarketPriceQuote;

  if (shouldUseHistogram) {
    const itemNameId =
      cachedNameId || (await fetchItemNameId(appid, marketHashName, options));

    if (itemNameId) {
      const hist = await fetchOrderHistogram(itemNameId, wallet, options);
      let lowestSellCents = hist.lowestSellCents;
      let medianCents: number | null = null;
      let volume: string | undefined;
      let source: MarketPriceQuote['source'] = 'histogram';

      // Non-commodity items (e.g. CS2 skins) occasionally omit lowest_sell_order in histogram
      if (lowestSellCents === null) {
        const overview = await fetchPriceOverview(appid, marketHashName, wallet, options);
        lowestSellCents = overview.lowestSellCents;
        medianCents = overview.medianCents;
        volume = overview.volume;
        source = 'hybrid';
      }

      quote = {
        lowestSellCents,
        highestBuyCents: hist.highestBuyCents,
        medianCents,
        sellOrderLevels: hist.sellOrderLevels,
        buyOrderLevels: hist.buyOrderLevels,
        volume,
        source,
        fetchedAt: Date.now(),
      };
    } else {
      const overview = await fetchPriceOverview(appid, marketHashName, wallet, options);
      quote = {
        lowestSellCents: overview.lowestSellCents,
        highestBuyCents: null,
        medianCents: overview.medianCents,
        volume: overview.volume,
        source: 'overview',
        fetchedAt: Date.now(),
      };
    }
  } else {
    const overview = await fetchPriceOverview(appid, marketHashName, wallet, options);
    quote = {
      lowestSellCents: overview.lowestSellCents,
      highestBuyCents: null,
      medianCents: overview.medianCents,
      volume: overview.volume,
      source: 'overview',
      fetchedAt: Date.now(),
    };
  }

  storeMarketQuoteCache(quoteKey, quote);
  return quote;
}

export interface SellItemParams {
  sessionId: string;
  appid: number;
  contextid: string;
  assetid: string;
  amount: number;
  sellerReceivesCents: number;
  signal?: AbortSignal;
  onRateLimit?: (waitMs: number, attempt: number) => void;
}

export interface SellItemResponse {
  ok: boolean;
  requiresConfirmation: boolean;
  rateLimited: boolean;
  message: string;
}

/**
 * Lists a single asset onto the Steam Community Market using the logged-in client session.
 * `sellerReceivesCents` is the exact seller payout in minor units expected by Steam's `price` param.
 */
export async function listItemOnMarket(params: SellItemParams): Promise<SellItemResponse> {
  const body = new URLSearchParams({
    sessionid: params.sessionId,
    appid: String(params.appid),
    contextid: String(params.contextid),
    assetid: String(params.assetid),
    amount: String(Math.max(1, params.amount)),
    price: String(Math.max(1, Math.floor(params.sellerReceivesCents))),
  });

  const res = await fetchWithRateLimitRetry(
    'https://steamcommunity.com/market/sellitem/',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: body.toString(),
    },
    {
      signal: params.signal,
      maxRetries: 2,
      onRateLimit: params.onRateLimit,
    },
  );

  interface SteamSellItemPayload {
    success?: boolean;
    requires_confirmation?: number | boolean;
    needs_mobile_confirmation?: boolean;
    needs_email_confirmation?: boolean;
    message?: string;
  }

  let payload: SteamSellItemPayload | null = null;

  try {
    payload = (await res.json()) as SteamSellItemPayload;
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const isRateLimit = res.status === 429;
    return {
      ok: false,
      requiresConfirmation: false,
      rateLimited: isRateLimit,
      message: payload?.message || (isRateLimit ? 'HTTP 429 请求过于频繁，请稍后重试' : `HTTP ${res.status} 请求失败`),
    };
  }

  if (payload?.success) {
    const needsConfirm = Boolean(
      payload.requires_confirmation ||
        payload.needs_mobile_confirmation ||
        payload.needs_email_confirmation,
    );
    return {
      ok: true,
      requiresConfirmation: needsConfirm,
      rateLimited: false,
      message: needsConfirm ? '已提交，等待手机令牌确认' : '已直接上架',
    };
  }

  const errMsg = payload?.message || 'Steam 返回未知错误';
  const msgLooksRateLimited = /too many requests|频繁|速率|rate limit|稍后再试/i.test(errMsg);
  return {
    ok: false,
    requiresConfirmation: false,
    rateLimited: msgLooksRateLimited,
    message: errMsg,
  };
}

// ============= My Market Listings & Batch Delist APIs =============

const STEAM_SSR_ACTION_HEADER = 'x-valve-request-type';
const MARKET_SSR_ACTIONS_ROUTE = 'https://steamcommunity.com/market/actions';

export class SteamSsrHttpError extends Error {
  public readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'SteamSsrHttpError';
    this.status = status;
  }
}

interface SteamSsrActionEnvelope<T> {
  data?: T;
  success?: number;
  message?: string;
}

/**
 * Calls Steam's 2026 React SSR QueryAction protocol:
 * `GET <route>?q=<actionName>&qp=<JSON(args)>` with header `x-valve-request-type: queryAction`.
 */
export async function callMarketSsrQueryAction<T>(
  actionName: string,
  args: unknown[] = [],
  options?: {
    route?: string;
    signal?: AbortSignal;
    maxRetries?: number;
    onRateLimit?: (waitMs: number, attempt: number) => void;
  },
): Promise<T> {
  const url = new URL(options?.route || MARKET_SSR_ACTIONS_ROUTE);
  url.searchParams.set('q', actionName);
  url.searchParams.set('qp', JSON.stringify(args));

  const res = await fetchWithRateLimitRetry(
    url.toString(),
    {
      method: 'GET',
      headers: {
        [STEAM_SSR_ACTION_HEADER]: 'queryAction',
      },
      redirect: 'manual',
    },
    {
      signal: options?.signal,
      maxRetries: options?.maxRetries ?? 3,
      onRateLimit: options?.onRateLimit,
    },
  );

  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    throw new SteamSsrHttpError('Steam 登录态已失效或未登录，请刷新市场页面后重试', 401);
  }
  if (res.status === 429) {
    throw new SteamRateLimitError(`Steam 接口 ${actionName} 触发 429 限流，请稍后再试`, 429);
  }

  let envelope: SteamSsrActionEnvelope<T> | null = null;
  try {
    envelope = (await res.json()) as SteamSsrActionEnvelope<T>;
  } catch {
    envelope = null;
  }

  if (!res.ok) {
    const msg = envelope?.message || `Steam 接口 ${actionName} 请求失败 (HTTP ${res.status})`;
    throw new SteamSsrHttpError(msg, res.status);
  }

  if (!envelope || !('data' in envelope)) {
    throw new Error(`Steam 接口 ${actionName} 返回格式异常`);
  }

  return envelope.data as T;
}

/**
 * Calls Steam's 2026 React SSR MutationAction protocol:
 * `POST <route>` with JSON `{ m: actionName, mp: args }` and header `x-valve-request-type: mutationAction`.
 */
export async function callMarketSsrMutationAction<T>(
  actionName: string,
  args: unknown[] = [],
  options?: {
    route?: string;
    signal?: AbortSignal;
    maxRetries?: number;
    onRateLimit?: (waitMs: number, attempt: number) => void;
  },
): Promise<T> {
  const res = await fetchWithRateLimitRetry(
    options?.route || MARKET_SSR_ACTIONS_ROUTE,
    {
      method: 'POST',
      headers: {
        [STEAM_SSR_ACTION_HEADER]: 'mutationAction',
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ m: actionName, mp: args }),
      redirect: 'manual',
    },
    {
      signal: options?.signal,
      maxRetries: options?.maxRetries ?? 2,
      onRateLimit: options?.onRateLimit,
    },
  );

  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    throw new SteamSsrHttpError('Steam 登录态已失效或未登录，请刷新市场页面后重试', 401);
  }
  if (res.status === 429) {
    throw new SteamRateLimitError(`Steam 接口 ${actionName} 触发 429 限流，请稍后再试`, 429);
  }

  let envelope: SteamSsrActionEnvelope<T> | null = null;
  try {
    envelope = (await res.json()) as SteamSsrActionEnvelope<T>;
  } catch {
    envelope = null;
  }

  if (!res.ok) {
    const msg = envelope?.message || `Steam 接口 ${actionName} 请求失败 (HTTP ${res.status})`;
    throw new SteamSsrHttpError(msg, res.status);
  }

  if (!envelope || !('data' in envelope)) {
    throw new Error(`Steam 接口 ${actionName} 返回格式异常`);
  }

  return envelope.data as T;
}

export interface SteamSsrBillingInfoResponse {
  success?: boolean;
  eResult?: number;
  confirmation_type?: number;
  wallet_info?: {
    wallet_currency?: number;
    wallet_country?: string;
    wallet_fee_percent?: string | number;
    wallet_publisher_fee_percent_default?: string | number;
    wallet_fee_minimum?: string | number;
    wallet_market_minimum?: string | number;
    wallet_currency_increment?: string | number;
    wallet_fee_base?: string | number;
    currency?: number;
    country?: string;
  };
}

/**
 * Queries Steam's 2026 SSR `QueryUserBillingInfo` action to detect wallet currency on new SSR market pages
 * where legacy `g_rgWalletInfo` global script variable is no longer rendered.
 */
export async function fetchMarketUserBillingInfo(options?: {
  signal?: AbortSignal;
}): Promise<SteamSsrBillingInfoResponse | null> {
  try {
    const data = await callMarketSsrQueryAction<SteamSsrBillingInfoResponse>(
      'QueryUserBillingInfo',
      [],
      { signal: options?.signal, maxRetries: 1 },
    );
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

export interface RawSteamSsrListingCore {
  listingid?: string;
  time_created?: number | string;
  currencyid?: number | string;
  price?: number | string;
  steam_fee?: number | string;
  publisher_fee?: number | string;
  original_price_per_unit?: number | string;
  steam_fee_per_unit?: number | string;
  publisher_fee_per_unit?: number | string;
  status?: number;
  has_pending_price_change?: boolean;
  asset?: RawSteamListingAsset;
}

export interface RawSteamSsrActiveListing {
  listing?: RawSteamSsrListingCore;
  description?: RawSteamListingAsset & {
    market_bucket_group_name?: string;
  };
  asset?: RawSteamListingAsset;
  market_low?: number | null;
  recent_price?: number | null;
  recent_price_currency?: number | null;
}

export interface RawSteamSsrQueryMyListingsResponse {
  eResult?: number;
  /** Steam 2026-12-10+ paginated response field */
  rgItems?: RawSteamSsrActiveListing[];
  /** Legacy Steam 2026-12-06 response field */
  rgListings?: RawSteamSsrActiveListing[];
  /** Steam 2026-12-10+ total count field */
  cTotal?: number;
  /** Legacy Steam 2026-12-06 total count field */
  cTotalListings?: number;
  /** Legacy Steam 2026-12-06 pagination flag (omitted in 2026-12-10+ paginated schema) */
  bMore?: boolean;
}

export function decodeSteamListingCurrencyId(raw: number | string | undefined): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n >= 2000 ? n - 2000 : n;
}

function parseSafeInt(v: number | string | undefined | null): number {
  if (v === undefined || v === null || v === '') return 0;
  const n = parseInt(String(v), 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Pure parser for Steam 2026 SSR `/market/actions?q=QueryMyListings` response.
 */
export function parseSsrMyListingsResponse(
  data: RawSteamSsrQueryMyListingsResponse | null | undefined,
  categoryStatus: MarketListingStatus,
  pageStart = 0,
): {
  eResult: number;
  items: MarketListingItem[];
  hasMore: boolean;
  totalListings: number;
} {
  if (!data || typeof data !== 'object') {
    return { eResult: 0, items: [], hasMore: false, totalListings: 0 };
  }

  const eResult = Number(data.eResult ?? 0);
  const rawList = Array.isArray(data.rgItems)
    ? data.rgItems
    : Array.isArray(data.rgListings)
      ? data.rgListings
      : [];
  const items: MarketListingItem[] = [];

  for (const entry of rawList) {
    const core = entry?.listing;
    const listingid = String(core?.listingid ?? '').trim();
    if (!listingid || !core) continue;

    const desc = entry.description || {};
    const asset = entry.asset || core.asset || {};
    const appid = Number(desc.appid ?? asset.appid ?? 0);
    const contextid = String(asset.contextid ?? desc.contextid ?? '');
    const assetid = String(asset.id ?? asset.assetid ?? '');
    const amount = Math.max(1, parseSafeInt(asset.amount) || 1);

    const marketHashName =
      desc.market_hash_name ||
      desc.market_name ||
      desc.name ||
      asset.market_hash_name ||
      asset.market_name ||
      asset.name ||
      `Listing #${listingid}`;
    const displayName =
      desc.market_name ||
      desc.name ||
      desc.market_bucket_group_name ||
      asset.market_name ||
      asset.name ||
      marketHashName;
    const featured = FEATURED_GAMES.find((g) => g.appid === appid);
    const appName = featured?.shortName || (appid ? `App ${appid}` : '未知游戏');

    // Steam CTQlMLAb.js W(): buyerPays = parseInt(price) + parseInt(steam_fee) + parseInt(publisher_fee)
    const hasTotalPrice = core.price !== undefined && core.price !== null && String(core.price) !== '';
    const sellerReceivesCents = Math.max(
      0,
      hasTotalPrice ? parseSafeInt(core.price) : parseSafeInt(core.original_price_per_unit),
    );
    const steamFee = hasTotalPrice
      ? parseSafeInt(core.steam_fee)
      : parseSafeInt(core.steam_fee_per_unit);
    const pubFee = hasTotalPrice
      ? parseSafeInt(core.publisher_fee)
      : parseSafeInt(core.publisher_fee_per_unit);
    const feeCents = Math.max(0, steamFee + pubFee);
    const buyerPaysCents = sellerReceivesCents + feeCents;

    // Steam Cgz1jbTQ.js Et(): per-unit seller/buyer prices used by UpdateSellListingPrice
    const hasPerUnit =
      core.original_price_per_unit !== undefined &&
      core.original_price_per_unit !== null &&
      String(core.original_price_per_unit) !== '';
    const sellerPerUnitCents = Math.max(
      0,
      hasPerUnit
        ? parseSafeInt(core.original_price_per_unit)
        : Math.round(sellerReceivesCents / amount),
    );
    const perUnitFeeCents = hasPerUnit
      ? Math.max(0, parseSafeInt(core.steam_fee_per_unit) + parseSafeInt(core.publisher_fee_per_unit))
      : Math.round(feeCents / amount);
    const buyerPerUnitCents = sellerPerUnitCents + perUnitFeeCents;

    const rawCurrencyIdParsed = parseSafeInt(core.currencyid);
    const currencyId = decodeSteamListingCurrencyId(core.currencyid);
    const rawCurrencyId =
      rawCurrencyIdParsed > 0
        ? rawCurrencyIdParsed
        : currencyId
          ? currencyId >= 2000
            ? currencyId
            : currencyId + 2000
          : undefined;
    const rawStatus =
      core.status !== undefined && core.status !== null ? Number(core.status) : undefined;
    // Steam CTQlMLAb.js: status === 17 means pending confirmation; Cgz1jbTQ.js: status 1 or 2 can reprice
    const effectiveStatus: MarketListingStatus =
      categoryStatus === 'active' && rawStatus === 17 ? 'to_confirm' : categoryStatus;
    const canReprice =
      effectiveStatus === 'active' &&
      (rawStatus === undefined || rawStatus === 1 || rawStatus === 2);

    let currentLowestCents: number | null = null;
    if (
      entry.market_low !== undefined &&
      entry.market_low !== null &&
      Number.isFinite(Number(entry.market_low)) &&
      Number(entry.market_low) > 0 &&
      (!entry.recent_price_currency ||
        !currencyId ||
        Number(entry.recent_price_currency) === currencyId)
    ) {
      currentLowestCents = Math.round(Number(entry.market_low));
    }

    const rawMarketFee = desc.market_fee ?? asset.market_fee;
    const parsedMarketFee =
      rawMarketFee !== undefined && rawMarketFee !== null && String(rawMarketFee) !== ''
        ? parseFloat(String(rawMarketFee))
        : NaN;
    const publisherFeePercent =
      Number.isFinite(parsedMarketFee) && parsedMarketFee >= 0 && parsedMarketFee <= 1
        ? parsedMarketFee
        : undefined;

    items.push({
      listingid,
      status: effectiveStatus,
      rawStatus,
      canReprice,
      hasPendingPriceChange: Boolean(core.has_pending_price_change),
      appid,
      appName,
      contextid,
      assetid,
      amount,
      marketHashName,
      displayName,
      typeText: desc.type || asset.type || '',
      iconUrl: buildSteamIconUrl(
        desc.icon_url || desc.icon_url_large || asset.icon_url || asset.icon_url_large,
      ),
      nameColor: desc.name_color
        ? `#${desc.name_color.replace(/^#/, '')}`
        : asset.name_color
          ? `#${asset.name_color.replace(/^#/, '')}`
          : '#d2d2d2',
      sellerReceivesCents,
      sellerPerUnitCents,
      feeCents,
      buyerPaysCents,
      buyerPerUnitCents,
      publisherFeePercent,
      currencyId,
      rawCurrencyId,
      timeCreated: Math.max(0, parseSafeInt(core.time_created)),
      selected: false,
      currentLowestCents,
      manualNewBuyerCents: null,
    });
  }

  const rawTotal = Number(data.cTotal ?? data.cTotalListings ?? 0);
  const totalListings = Math.max(
    items.length,
    Number.isFinite(rawTotal) ? Math.floor(rawTotal) : 0,
  );
  const hasMore =
    typeof data.bMore === 'boolean'
      ? data.bMore
      : items.length > 0 && pageStart + items.length < totalListings;

  return {
    eResult,
    items,
    hasMore,
    totalListings,
  };
}

export interface RawSteamListingAsset {
  appid?: number;
  contextid?: string | number;
  id?: string;
  assetid?: string;
  amount?: string | number;
  market_hash_name?: string;
  market_name?: string;
  name?: string;
  type?: string;
  icon_url?: string;
  icon_url_large?: string;
  name_color?: string;
  market_fee?: string | number;
}

export interface RawSteamMyListingEntry {
  listingid?: string;
  time_created?: number;
  price?: number;
  fee?: number;
  steam_fee?: number;
  publisher_fee?: number;
  asset?: RawSteamListingAsset;
}

export interface RawSteamMyListingsResponse {
  success?: boolean | number;
  pagesize?: number;
  total_count?: number;
  start?: number;
  num_active_listings?: number;
  listings?: RawSteamMyListingEntry[] | Record<string, RawSteamMyListingEntry>;
  listings_to_confirm?: RawSteamMyListingEntry[] | Record<string, RawSteamMyListingEntry>;
  listings_on_hold?: RawSteamMyListingEntry[] | Record<string, RawSteamMyListingEntry>;
  assets?: Record<string, Record<string, Record<string, RawSteamListingAsset>>>;
  results_html?: string;
  hovers?: string;
}

function normalizeListingEntry(
  raw: RawSteamMyListingEntry,
  status: MarketListingStatus,
): MarketListingItem | null {
  const listingid = String(raw?.listingid ?? '').trim();
  if (!listingid) return null;

  const asset = raw.asset || {};
  const appid = Number(asset.appid ?? 0);
  const contextid = String(asset.contextid ?? '');
  const assetid = String(asset.id ?? asset.assetid ?? '');
  const marketHashName = asset.market_hash_name || asset.market_name || asset.name || `Listing #${listingid}`;
  const displayName = asset.market_name || asset.name || marketHashName;
  const featured = FEATURED_GAMES.find((g) => g.appid === appid);
  const appName = featured?.shortName || (appid ? `App ${appid}` : '未知游戏');

  const sellerReceivesCents = Math.max(0, Math.round(Number(raw.price) || 0));
  const feeCents = Math.max(
    0,
    Math.round(
      raw.fee !== undefined
        ? Number(raw.fee) || 0
        : (Number(raw.steam_fee) || 0) + (Number(raw.publisher_fee) || 0),
    ),
  );
  const buyerPaysCents = sellerReceivesCents + feeCents;

  return {
    listingid,
    status,
    appid,
    appName,
    contextid,
    assetid,
    amount: Math.max(1, parseInt(String(asset.amount ?? '1'), 10) || 1),
    marketHashName,
    displayName,
    typeText: asset.type || '',
    iconUrl: buildSteamIconUrl(asset.icon_url || asset.icon_url_large),
    nameColor: asset.name_color ? `#${asset.name_color.replace(/^#/, '')}` : '#d2d2d2',
    sellerReceivesCents,
    feeCents,
    buyerPaysCents,
    timeCreated: Math.max(0, Math.floor(Number(raw.time_created) || 0)),
    selected: false,
    currentLowestCents: null,
  };
}

function toEntryArray(
  val: RawSteamMyListingEntry[] | Record<string, RawSteamMyListingEntry> | undefined,
): RawSteamMyListingEntry[] {
  if (!val) return [];
  if (Array.isArray(val)) return val;
  if (typeof val === 'object') {
    return Object.entries(val).map(([key, item]) => ({
      ...item,
      listingid: item?.listingid ?? key,
    }));
  }
  return [];
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses `CreateItemHoverFromContainer( g_rgAssets, 'mylisting_<id>_name', <appid>, '<ctx>', '<assetid>', ... )`
 * from Steam's `hovers` script string to map each listingid -> { appid, contextid, assetid }.
 */
export function parseHoversAssetMap(
  hovers: string | undefined,
): Map<string, { appid: number; contextid: string; assetid: string }> {
  const map = new Map<string, { appid: number; contextid: string; assetid: string }>();
  if (!hovers || typeof hovers !== 'string') return map;

  const re =
    /CreateItemHoverFromContainer\(\s*g_rgAssets\s*,\s*['"](?:my)?listing_(\d+)_[^'"]*['"]\s*,\s*(\d+)\s*,\s*['"](\d+)['"]\s*,\s*['"](\d+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(hovers)) !== null) {
    map.set(m[1], {
      appid: Number(m[2]),
      contextid: m[3],
      assetid: m[4],
    });
  }
  return map;
}

/**
 * Pure parser for Steam `/market/mylistings/render/` and `/market/mylistings/` `results_html` + `assets` + `hovers`.
 * Works identically in Chromium DOM and pure Node.js unit tests (no DOMParser required).
 */
export function parseListingsFromResultsHtml(
  resultsHtml: string | undefined,
  assetsMap: Record<string, Record<string, Record<string, RawSteamListingAsset>>> | undefined,
  hovers: string | undefined,
): {
  active: MarketListingItem[];
  toConfirm: MarketListingItem[];
  onHold: MarketListingItem[];
} {
  const active: MarketListingItem[] = [];
  const toConfirm: MarketListingItem[] = [];
  const onHold: MarketListingItem[] = [];

  if (!resultsHtml || typeof resultsHtml !== 'string') {
    return { active, toConfirm, onHold };
  }

  const hoverMap = parseHoversAssetMap(hovers);

  // Split around each listing row `id="mylisting_<id>"` or `id="listing_<id>"`
  const rowMarkerRe = /<div\b[^>]*\bid=["'](my)?listing_(\d+)["'][^>]*>/gi;
  const markers: Array<{ index: number; listingid: string; tag: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = rowMarkerRe.exec(resultsHtml)) !== null) {
    markers.push({ index: m.index, listingid: m[2], tag: m[0] });
  }

  const seenIds = new Set<string>();

  for (let i = 0; i < markers.length; i += 1) {
    const start = markers[i].index;
    const end = i + 1 < markers.length ? markers[i + 1].index : resultsHtml.length;
    const chunk = resultsHtml.slice(start, end);
    const listingid = markers[i].listingid;
    if (seenIds.has(listingid)) continue;
    seenIds.add(listingid);

    // Determine status from action button or surrounding header
    let status: MarketListingStatus = 'active';
    const beforeChunk = resultsHtml.slice(Math.max(0, start - 500), start);
    if (
      /CancelMarketListingConfirmation|awaiting confirmation|等待确认|待确认/i.test(chunk) ||
      /tabContentsMyListingsToConfirm|awaiting confirmation|等待确认/i.test(beforeChunk)
    ) {
      status = 'to_confirm';
    } else if (/on_hold|暂挂|held for/i.test(chunk) || /on hold|暂挂/i.test(beforeChunk)) {
      status = 'on_hold';
    }

    // Extract appid/contextid/assetid from RemoveMarketListing(...) or hovers map
    let appid = 0;
    let contextid = '';
    let assetid = '';
    const removeMatch = chunk.match(
      /RemoveMarketListing\(\s*['"][^'"]*['"]\s*,\s*['"]\d+['"]\s*,\s*(\d+)\s*,\s*['"](\d+)['"]\s*,\s*['"](\d+)['"]/,
    );
    if (removeMatch) {
      appid = Number(removeMatch[1]);
      contextid = removeMatch[2];
      assetid = removeMatch[3];
    } else {
      const hoverInfo = hoverMap.get(listingid);
      if (hoverInfo) {
        appid = hoverInfo.appid;
        contextid = hoverInfo.contextid;
        assetid = hoverInfo.assetid;
      }
    }

    const assetMeta: RawSteamListingAsset | undefined =
      appid && contextid && assetid
        ? assetsMap?.[String(appid)]?.[String(contextid)]?.[String(assetid)]
        : undefined;

    // Extract name from assetMeta or DOM link `.market_listing_item_name_link` / `.market_listing_item_name`
    const nameMatch =
      chunk.match(/class=["'][^"']*market_listing_item_name_link[^"']*["'][^>]*>([\s\S]*?)<\/a>/i) ||
      chunk.match(/class=["'][^"']*market_listing_item_name[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    const domName = nameMatch ? stripHtmlTags(nameMatch[1]) : '';
    const marketHashName =
      assetMeta?.market_hash_name || assetMeta?.market_name || assetMeta?.name || domName || `Listing #${listingid}`;
    const displayName = assetMeta?.market_name || assetMeta?.name || domName || marketHashName;

    // Extract icon URL from assetMeta or `<img ... src="...">`
    const imgMatch = chunk.match(/<img\b[^>]*class=["'][^"']*market_listing_item_img[^"']*["'][^>]*src=["']([^"']+)["']/i)
      || chunk.match(/<img\b[^>]*src=["']([^"']+)["'][^>]*class=["'][^"']*market_listing_item_img[^"']*["']/i);
    const iconUrl = buildSteamIconUrl(assetMeta?.icon_url || assetMeta?.icon_url_large || imgMatch?.[1]);

    // Extract buyer-pays and seller-receives prices from `.market_listing_price` block
    // Steam renders: <span title="...buyer pays...">₹ 80.56</span> <br/> <span>(<span title="...you will receive...">₹ 70.06</span>)</span>
    let buyerPaysCents = 0;
    let sellerReceivesCents = 0;

    const priceBlockMatch = chunk.match(
      /class=["'][^"']*market_listing_my_price[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
    ) || chunk.match(
      /class=["'][^"']*market_listing_price[^"']*["'][^>]*>([\s\S]*?)<\/span>/i,
    );
    const priceSource = priceBlockMatch ? priceBlockMatch[1] : chunk;

    const titledSpans: string[] = [];
    const spanRe = /<span\b[^>]*title=["'][^"']+["'][^>]*>([\s\S]*?)<\/span>/gi;
    let sm: RegExpExecArray | null;
    while ((sm = spanRe.exec(priceSource)) !== null) {
      const txt = stripHtmlTags(sm[1]);
      if (/\d/.test(txt)) titledSpans.push(txt);
    }

    if (titledSpans.length >= 2) {
      buyerPaysCents = parseSteamPriceToCents(titledSpans[0]) ?? 0;
      sellerReceivesCents = parseSteamPriceToCents(titledSpans[1]) ?? 0;
    } else if (titledSpans.length === 1) {
      buyerPaysCents = parseSteamPriceToCents(titledSpans[0]) ?? 0;
      sellerReceivesCents = buyerPaysCents;
    } else {
      // Fallback: match first two price-like numbers inside parentheses `(₹ 70.06)` and before it
      const plain = stripHtmlTags(priceSource);
      const parenMatch = plain.match(/^(.*?)\(([^)]+)\)/);
      if (parenMatch) {
        buyerPaysCents = parseSteamPriceToCents(parenMatch[1]) ?? 0;
        sellerReceivesCents = parseSteamPriceToCents(parenMatch[2]) ?? 0;
      } else {
        buyerPaysCents = parseSteamPriceToCents(plain) ?? 0;
        sellerReceivesCents = buyerPaysCents;
      }
    }

    const feeCents = Math.max(0, buyerPaysCents - sellerReceivesCents);
    const featured = FEATURED_GAMES.find((g) => g.appid === appid);
    const appName = featured?.shortName || (appid ? `App ${appid}` : '未知游戏');

    const item: MarketListingItem = {
      listingid,
      status,
      appid,
      appName,
      contextid,
      assetid,
      amount: Math.max(1, parseInt(String(assetMeta?.amount ?? '1'), 10) || 1),
      marketHashName,
      displayName,
      typeText: assetMeta?.type || '',
      iconUrl,
      nameColor: assetMeta?.name_color ? `#${assetMeta.name_color.replace(/^#/, '')}` : '#d2d2d2',
      sellerReceivesCents,
      feeCents,
      buyerPaysCents,
      timeCreated: 0,
      selected: false,
      currentLowestCents: null,
    };

    if (status === 'to_confirm') {
      toConfirm.push(item);
    } else if (status === 'on_hold') {
      onHold.push(item);
    } else {
      active.push(item);
    }
  }

  return { active, toConfirm, onHold };
}

/**
 * Pure parser for Steam `/market/mylistings/` (both JSON `listings` arrays/maps AND `results_html` + `assets` + `hovers`).
 */
export function parseMyListingsResponse(
  data: RawSteamMyListingsResponse | null | undefined,
): {
  active: MarketListingItem[];
  toConfirm: MarketListingItem[];
  onHold: MarketListingItem[];
  totalCount: number;
} {
  if (!data || typeof data !== 'object') {
    return { active: [], toConfirm: [], onHold: [], totalCount: 0 };
  }

  const parseList = (
    list: RawSteamMyListingEntry[] | Record<string, RawSteamMyListingEntry> | undefined,
    status: MarketListingStatus,
  ): MarketListingItem[] => {
    const arr = toEntryArray(list);
    const out: MarketListingItem[] = [];
    for (const raw of arr) {
      const item = normalizeListingEntry(raw, status);
      if (item) out.push(item);
    }
    return out;
  };

  let active = parseList(data.listings, 'active');
  let toConfirm = parseList(data.listings_to_confirm, 'to_confirm');
  let onHold = parseList(data.listings_on_hold, 'on_hold');

  // If JSON arrays were empty/absent, parse `results_html` + `assets` + `hovers`!
  if (active.length === 0 && toConfirm.length === 0 && onHold.length === 0 && data.results_html) {
    const htmlParsed = parseListingsFromResultsHtml(data.results_html, data.assets, data.hovers);
    active = htmlParsed.active;
    toConfirm = htmlParsed.toConfirm;
    onHold = htmlParsed.onHold;
  }

  return {
    active,
    toConfirm,
    onHold,
    totalCount: Math.max(
      active.length,
      Math.floor(Number(data.total_count ?? data.num_active_listings ?? 0)),
    ),
  };
}

async function fetchSsrListingCategory(
  category: 'active' | 'pendingconfirmation' | 'onhold',
  status: MarketListingStatus,
  options?: {
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number) => void;
    onRateLimit?: (waitMs: number, attempt: number) => void;
    onDebug?: (msg: string) => void;
  },
): Promise<{ items: MarketListingItem[]; total: number }> {
  const items: MarketListingItem[] = [];
  const seen = new Set<string>();
  let start = 0;
  let count = 50;
  let total = 0;
  let pageGuard = 0;
  const maxPages = 80;

  while (pageGuard < maxPages) {
    pageGuard += 1;
    const raw = await callMarketSsrQueryAction<RawSteamSsrQueryMyListingsResponse>(
      'QueryMyListings',
      [start, count, { bGetAllData: true, category }],
      {
        signal: options?.signal,
        maxRetries: 3,
        onRateLimit: options?.onRateLimit,
      },
    );

    const parsed = parseSsrMyListingsResponse(raw, status, start);
    if (parsed.eResult !== 1) {
      throw new Error(`Steam QueryMyListings(${category}) 返回错误码 EResult=${parsed.eResult}`);
    }

    if (start === 0) {
      total = parsed.totalListings;
    }

    for (const item of parsed.items) {
      if (!seen.has(item.listingid)) {
        seen.add(item.listingid);
        items.push(item);
      }
    }

    options?.onProgress?.(items.length, Math.max(total, items.length));

    if (!parsed.hasMore || parsed.items.length === 0) {
      break;
    }

    if (pageGuard >= maxPages) {
      options?.onDebug?.(
        `挂单分类 ${category} 已达单次分页上限（${maxPages} 页 / 已加载 ${items.length} 条，总计 ${total} 条），其余挂单未继续拉取`,
      );
      break;
    }

    start += count;
    count = 50;
    await sleepWithAbort(280, options?.signal);
  }

  return { items, total };
}

/**
 * Legacy fallback for older Steam Market edges where `/market/actions` is unavailable (404).
 */
async function fetchAllMyMarketListingsLegacy(options?: {
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
  onRateLimit?: (waitMs: number, attempt: number) => void;
  onDebug?: (msg: string) => void;
}): Promise<MarketListingItem[]> {
  const seenIds = new Set<string>();
  const result: MarketListingItem[] = [];
  const pageSize = 100;
  let start = 0;
  let totalCount = 0;
  let pageGuard = 0;
  let useRenderEndpoint = true;

  while (pageGuard < 50) {
    pageGuard += 1;
    const url = useRenderEndpoint
      ? `https://steamcommunity.com/market/mylistings/render/?query=&start=${start}&count=${pageSize}`
      : `https://steamcommunity.com/market/mylistings/?start=${start}&count=${pageSize}&norender=1`;

    const res = await fetchWithRateLimitRetry(url, { method: 'GET' }, options);

    if (res.status === 429) {
      throw new SteamRateLimitError('获取我的挂单列表触发 Steam 429 限流，请稍后再试', 429);
    }
    if (!res.ok) {
      if (useRenderEndpoint && start === 0) {
        useRenderEndpoint = false;
        pageGuard -= 1;
        continue;
      }
      throw new Error(`获取我的挂单失败 (HTTP ${res.status})`);
    }

    const data = (await res.json()) as RawSteamMyListingsResponse;
    let parsed = parseMyListingsResponse(data);

    if (
      start === 0 &&
      useRenderEndpoint &&
      parsed.active.length === 0 &&
      parsed.toConfirm.length === 0 &&
      parsed.onHold.length === 0
    ) {
      const fallbackUrl = `https://steamcommunity.com/market/mylistings/?start=0&count=${pageSize}&norender=1`;
      const fbRes = await fetchWithRateLimitRetry(fallbackUrl, { method: 'GET' }, options);
      if (fbRes.ok) {
        const fbData = (await fbRes.json()) as RawSteamMyListingsResponse;
        const fbParsed = parseMyListingsResponse(fbData);
        if (
          fbParsed.active.length > 0 ||
          fbParsed.toConfirm.length > 0 ||
          fbParsed.onHold.length > 0
        ) {
          useRenderEndpoint = false;
          parsed = fbParsed;
        } else if (options?.onDebug) {
          options.onDebug(
            `旧接口返回键: render=[${Object.keys(data || {}).join(',')}], total=${data?.total_count ?? '?'}`,
          );
        }
      }
    }

    if (start === 0) {
      totalCount = parsed.totalCount;
      for (const item of [...parsed.toConfirm, ...parsed.onHold]) {
        if (!seenIds.has(item.listingid)) {
          seenIds.add(item.listingid);
          result.push(item);
        }
      }
    }

    for (const item of parsed.active) {
      if (!seenIds.has(item.listingid)) {
        seenIds.add(item.listingid);
        result.push(item);
      }
    }

    const activeLoaded = start + parsed.active.length;
    options?.onProgress?.(Math.min(activeLoaded, Math.max(totalCount, activeLoaded)), totalCount);

    if (parsed.active.length === 0 || activeLoaded >= totalCount) {
      break;
    }

    start += pageSize;
    await sleepWithAbort(350, options?.signal);
  }

  return result;
}

/**
 * Fetches ALL of the logged-in user's Steam Market sell listings (active + awaiting confirmation + on hold).
 * Uses Steam's 2026 SSR `/market/actions?q=QueryMyListings` endpoint (matching `/market/activelistings`),
 * falling back to legacy `/market/mylistings/` only if `/market/actions` returns HTTP 404.
 */
export async function fetchAllMyMarketListings(options?: {
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
  onRateLimit?: (waitMs: number, attempt: number) => void;
  onDebug?: (msg: string) => void;
}): Promise<MarketListingItem[]> {
  try {
    const activeRes = await fetchSsrListingCategory('active', 'active', {
      signal: options?.signal,
      onProgress: options?.onProgress,
      onRateLimit: options?.onRateLimit,
      onDebug: options?.onDebug,
    });

    const seenIds = new Set<string>();
    const combined: MarketListingItem[] = [];

    // Also load pending confirmation & on-hold listings (non-fatal if empty or errored)
    for (const extra of [
      { category: 'pendingconfirmation' as const, status: 'to_confirm' as const },
      { category: 'onhold' as const, status: 'on_hold' as const },
    ]) {
      try {
        const res = await fetchSsrListingCategory(extra.category, extra.status, {
          signal: options?.signal,
          onRateLimit: options?.onRateLimit,
          onDebug: options?.onDebug,
        });
        for (const item of res.items) {
          if (!seenIds.has(item.listingid)) {
            seenIds.add(item.listingid);
            combined.push(item);
          }
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        options?.onDebug?.(
          `附加载入 ${extra.category} 跳过：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    for (const item of activeRes.items) {
      if (!seenIds.has(item.listingid)) {
        seenIds.add(item.listingid);
        combined.push(item);
      }
    }

    options?.onProgress?.(combined.length, Math.max(activeRes.total, combined.length));
    return combined;
  } catch (err) {
    if (err instanceof SteamSsrHttpError && err.status === 404) {
      options?.onDebug?.('新版 /market/actions 返回 404，回退到旧版 /market/mylistings/ 接口');
      return fetchAllMyMarketListingsLegacy(options);
    }
    throw err;
  }
}

export interface RemoveListingParams {
  sessionId?: string;
  listingid: string;
  signal?: AbortSignal;
  onRateLimit?: (waitMs: number, attempt: number) => void;
}

export interface RemoveListingResponse {
  ok: boolean;
  rateLimited: boolean;
  message: string;
}

async function removeMarketListingLegacy(
  params: RemoveListingParams,
): Promise<RemoveListingResponse> {
  const url = `https://steamcommunity.com/market/removelisting/${encodeURIComponent(params.listingid)}`;
  const body = new URLSearchParams({
    sessionid: params.sessionId || '',
  });

  const res = await fetchWithRateLimitRetry(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: body.toString(),
    },
    {
      signal: params.signal,
      maxRetries: 2,
      onRateLimit: params.onRateLimit,
    },
  );

  let payload: { success?: boolean | number; message?: string } | null = null;
  try {
    const parsed = (await res.json()) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as { success?: boolean | number; message?: string };
    }
  } catch {
    payload = null;
  }

  if (res.status === 429) {
    return {
      ok: false,
      rateLimited: true,
      message: payload?.message || 'HTTP 429 请求过于频繁，请稍后重试',
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      rateLimited: false,
      message: payload?.message || `HTTP ${res.status} 下架请求失败`,
    };
  }

  if (payload && payload.success === false) {
    const errMsg = payload.message || 'Steam 拒绝了下架请求';
    return {
      ok: false,
      rateLimited: /too many requests|频繁|速率|rate limit/i.test(errMsg),
      message: errMsg,
    };
  }

  return {
    ok: true,
    rateLimited: false,
    message: '已下架并退回库存',
  };
}

/**
 * Cancels / removes a single Steam Community Market listing via Steam's 2026 SSR
 * `POST https://steamcommunity.com/market/actions` (`CancelSellListing`),
 * falling back to legacy `/market/removelisting/{listingid}` only if `/market/actions` returns 404.
 */
export async function removeMarketListing(
  params: RemoveListingParams,
): Promise<RemoveListingResponse> {
  try {
    const eResult = await callMarketSsrMutationAction<number>(
      'CancelSellListing',
      [params.listingid],
      {
        signal: params.signal,
        maxRetries: 2,
        onRateLimit: params.onRateLimit,
      },
    );

    if (eResult === 1) {
      return {
        ok: true,
        rateLimited: false,
        message: '已下架并退回库存',
      };
    }

    return {
      ok: false,
      rateLimited: eResult === 84, // EResult.RateLimitExceeded = 84
      message:
        eResult === 84
          ? 'Steam 触发操作速率限制 (EResult 84)，请稍后重试'
          : `Steam 拒绝下架请求 (EResult ${eResult})`,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    if (err instanceof SteamRateLimitError) {
      return {
        ok: false,
        rateLimited: true,
        message: err.message,
      };
    }
    if (err instanceof SteamSsrHttpError && err.status === 404 && params.sessionId) {
      return removeMarketListingLegacy(params);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      rateLimited: /429|rate limit|too many requests|频繁|速率/i.test(msg),
      message: msg,
    };
  }
}

// ============= Steam 2026 SSR In-Place Reprice APIs =============

export interface SteamSsrFeeStructure {
  steamFeeRate: number;
  publisherFeeRate: number;
}

const memoryFeeStructureCache = new Map<string, SteamSsrFeeStructure>();

/**
 * Fetches exact Steam + publisher fee rates for a given appid via official
 * `QueryFeeStructure(appid, eCurrency)` action, cached per appid & currency.
 */
export async function fetchMarketFeeStructure(
  appid: number,
  eCurrency: number,
  options?: { signal?: AbortSignal },
): Promise<SteamSsrFeeStructure | null> {
  if (!appid || !eCurrency) return null;
  const cacheKey = `${appid}:${eCurrency}`;
  const cached = memoryFeeStructureCache.get(cacheKey);
  if (cached) return cached;

  try {
    const raw = await callMarketSsrQueryAction<{
      steam_fee?: { fee_rate?: number };
      publisher_fee?: { fee_rate?: number };
    }>('QueryFeeStructure', [appid, eCurrency], {
      signal: options?.signal,
      maxRetries: 1,
    });
    if (
      raw &&
      typeof raw === 'object' &&
      raw.steam_fee &&
      raw.publisher_fee &&
      typeof raw.steam_fee.fee_rate === 'number' &&
      typeof raw.publisher_fee.fee_rate === 'number'
    ) {
      const result: SteamSsrFeeStructure = {
        steamFeeRate: raw.steam_fee.fee_rate,
        publisherFeeRate: raw.publisher_fee.fee_rate,
      };
      memoryFeeStructureCache.set(cacheKey, result);
      return result;
    }
  } catch {
    // Non-fatal: caller falls back to default wallet publisher fee rate
  }
  return null;
}

export interface RawSteamSsrUpdatePricePayload {
  eResult?: number;
  eUpdateResult?: number;
  nPrice?: number;
  bRequiresConfirmation?: boolean;
  eConfirmationMethod?: number;
  csecCooldown?: number;
}

export interface UpdateListingPriceParams {
  listingid: string;
  /** New per-unit seller receives price in minor currency units (cents) */
  newSellerPricePerUnitCents: number;
  /** Raw Steam listing currencyid (e.g. 2023, 2024, 2001) */
  rawCurrencyId: number;
  signal?: AbortSignal;
  onRateLimit?: (waitMs: number, attempt: number) => void;
}

export interface UpdateListingPriceResponse {
  ok: boolean;
  requiresConfirmation: boolean;
  confirmationMethod: 'mobile' | 'email' | 'none';
  finalSellerPriceCents: number | null;
  rateLimited: boolean;
  cooldownSec: number;
  message: string;
}

/**
 * Pure interpreter for Steam 2026 SSR `UpdateSellListingPrice` response payload (verified from Cgz1jbTQ.js).
 */
export function interpretUpdateSellListingPriceResult(
  payload: RawSteamSsrUpdatePricePayload | null | undefined,
  requestedSellerPriceCents: number,
): UpdateListingPriceResponse {
  if (!payload || typeof payload !== 'object') {
    return {
      ok: false,
      requiresConfirmation: false,
      confirmationMethod: 'none',
      finalSellerPriceCents: null,
      rateLimited: false,
      cooldownSec: 0,
      message: 'Steam 返回空响应，改价失败',
    };
  }

  const eResult = Number(payload.eResult ?? 0);
  const eUpdateResult = Number(payload.eUpdateResult ?? 0);
  const effectiveCode = eResult === 1 ? eUpdateResult : eResult;

  if (effectiveCode === 84) {
    const cooldownSec = Math.max(0, Math.floor(Number(payload.csecCooldown ?? 0)));
    const cooldownMin = Math.max(1, Math.ceil(cooldownSec / 60));
    return {
      ok: false,
      requiresConfirmation: false,
      confirmationMethod: 'none',
      finalSellerPriceCents: null,
      rateLimited: true,
      cooldownSec,
      message: `改价触发 Steam 冷却限制 (EResult 84)，需等待约 ${cooldownMin} 分钟`,
    };
  }

  if (effectiveCode !== 1) {
    let reason = `Steam 拒绝改价请求 (EResult ${effectiveCode})`;
    if (effectiveCode === 78) reason = '新价格超出 Steam 钱包限额 (EResult 78)';
    else if (effectiveCode === 80) reason = '该挂单当前不可改价或已售出 (EResult 80)';
    else if (effectiveCode === 11) reason = '该类型挂单不支持直接改价，请改用下架重挂 (EResult 11)';
    else if (effectiveCode === 10 || effectiveCode === 40 || effectiveCode === 44) {
      reason = `Steam 市场服务暂时繁忙 (EResult ${effectiveCode})，请稍后重试`;
    }
    return {
      ok: false,
      requiresConfirmation: false,
      confirmationMethod: 'none',
      finalSellerPriceCents: null,
      rateLimited: false,
      cooldownSec: 0,
      message: reason,
    };
  }

  const requiresConfirmation = Boolean(payload.bRequiresConfirmation);
  const confirmationMethod: 'mobile' | 'email' | 'none' = !requiresConfirmation
    ? 'none'
    : payload.eConfirmationMethod === 2
      ? 'mobile'
      : 'email';

  const finalSellerPriceCents =
    typeof payload.nPrice === 'number' && Number.isFinite(payload.nPrice) && payload.nPrice > 0
      ? Math.round(payload.nPrice)
      : requestedSellerPriceCents;

  return {
    ok: true,
    requiresConfirmation,
    confirmationMethod,
    finalSellerPriceCents,
    rateLimited: false,
    cooldownSec: 0,
    message: requiresConfirmation
      ? confirmationMethod === 'mobile'
        ? '已提交改价，请前往 Steam 手机令牌确认'
        : '已提交改价，请前往绑定邮箱确认'
      : '已直接改价生效',
  };
}

/**
 * Updates the price of an active Steam Community Market sell listing in-place via Steam's official 2026 SSR
 * `POST https://steamcommunity.com/market/actions` (`UpdateSellListingPrice`).
 */
export async function updateSellListingPrice(
  params: UpdateListingPriceParams,
): Promise<UpdateListingPriceResponse> {
  const sellerPriceInt = Math.max(1, Math.floor(params.newSellerPricePerUnitCents));
  const rawCurrency =
    params.rawCurrencyId >= 2000 ? params.rawCurrencyId : params.rawCurrencyId + 2000;

  try {
    const data = await callMarketSsrMutationAction<RawSteamSsrUpdatePricePayload>(
      'UpdateSellListingPrice',
      [params.listingid, sellerPriceInt, rawCurrency],
      {
        signal: params.signal,
        maxRetries: 2,
        onRateLimit: params.onRateLimit,
      },
    );
    return interpretUpdateSellListingPriceResult(data, sellerPriceInt);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    if (err instanceof SteamRateLimitError) {
      return {
        ok: false,
        requiresConfirmation: false,
        confirmationMethod: 'none',
        finalSellerPriceCents: null,
        rateLimited: true,
        cooldownSec: 0,
        message: err.message,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      requiresConfirmation: false,
      confirmationMethod: 'none',
      finalSellerPriceCents: null,
      rateLimited: /429|rate limit|too many requests|频繁|速率/i.test(msg),
      message: msg,
      cooldownSec: 0,
    };
  }
}

/**
 * Discards an unconfirmed pending price decrease on a listing via official
 * `POST https://steamcommunity.com/market/actions` (`DiscardSellListingPriceChange`).
 */
export async function discardSellListingPriceChange(params: {
  listingid: string;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; message: string }> {
  try {
    const eResult = await callMarketSsrMutationAction<number>(
      'DiscardSellListingPriceChange',
      [params.listingid],
      { signal: params.signal, maxRetries: 1 },
    );
    if (eResult === 1) {
      return { ok: true, message: '已撤销待确认的改价请求' };
    }
    return { ok: false, message: `撤销待确认改价失败 (EResult ${eResult})` };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Groups identical market listings by `(appid, status, marketHashName)` so users can select
 * a quantity (1..N) to batch reprice or batch delist, just like inventory stacking.
 * Inside each group, listings are sorted highest buyer price first, then oldest first,
 * so partial selection naturally prioritizes the most overpriced / oldest listings.
 */
export function groupMarketListings(
  listings: MarketListingItem[],
  previousGroups?: MarketListingGroup[],
): MarketListingGroup[] {
  const prevByKey = new Map<string, MarketListingGroup>();
  if (previousGroups) {
    for (const g of previousGroups) {
      prevByKey.set(g.groupKey, g);
    }
  }

  const map = new Map<string, MarketListingItem[]>();
  for (const item of listings) {
    const key = `${item.appid}:${item.status}:${item.marketHashName}`;
    const arr = map.get(key);
    if (arr) {
      arr.push(item);
    } else {
      map.set(key, [item]);
    }
  }

  const groups: MarketListingGroup[] = [];
  for (const [groupKey, items] of map.entries()) {
    items.sort((a, b) => {
      const bpDiff = (b.buyerPerUnitCents ?? b.buyerPaysCents) - (a.buyerPerUnitCents ?? a.buyerPaysCents);
      if (bpDiff !== 0) return bpDiff;
      return a.timeCreated - b.timeCreated;
    });

    const first = items[0];
    const prev = prevByKey.get(groupKey);
    const maxQty = items.length;
    const prevQty = prev ? prev.quantityToProcess : maxQty;
    const quantityToProcess = Math.max(1, Math.min(maxQty, prevQty));

    groups.push({
      groupKey,
      appid: first.appid,
      appName: first.appName,
      status: first.status,
      canReprice: first.status === 'active' && items.some((x) => x.canReprice !== false),
      marketHashName: first.marketHashName,
      displayName: first.displayName,
      typeText: first.typeText,
      iconUrl: first.iconUrl,
      nameColor: first.nameColor,
      items,
      selected: prev ? prev.selected : false,
      quantityToProcess,
      expanded: prev ? prev.expanded : false,
      manualNewBuyerCents: prev ? prev.manualNewBuyerCents : null,
    });
  }

  return groups;
}
