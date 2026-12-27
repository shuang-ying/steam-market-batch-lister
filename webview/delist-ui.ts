import { debounce, escapeHtml, injectPluginStyles } from './dom-utils';
import { fetchDailyExchangeRateToCny } from './exchange-rate';
import { formatHistoryDateTime } from './history';
import { resolveSteamPageContext } from './inventory';
import { LogPanelController, type LogLevel } from './log-panel';
import {
  discardSellListingPriceChange,
  fetchAllMyMarketListings,
  fetchMarketFeeStructure,
  fetchMarketQuote,
  fetchMarketUserBillingInfo,
  groupMarketListings,
  parseListingsFromResultsHtml,
  removeMarketListing,
  sleepWithAbort,
  SteamRateLimitError,
  updateSellListingPrice,
} from './market-api';
import {
  computeBatchRestMs,
  computeNextPriceDelayMs,
  computeNextSellDelayMs,
} from './pacing';
import {
  calculateBuyerPaysFromSellerReceives,
  centsToCnyYuan,
  centsToInputValue,
  createWalletFeeConfig,
  detectPriceUndercut,
  formatCents,
  formatCnyYuan,
  formatSellDepthTooltip,
  getRepriceStrategyLabel,
  inputValueToCents,
  resolveListingRepricePrice,
  signedInputValueToCents,
} from './pricing';
import { loadSettings, loadSettingsSync, saveSettings } from './settings';
import { BatchTaskController } from './task-runner';
import type {
  CalculatedListingPrice,
  ExchangeRateInfo,
  MarketListingGroup,
  MarketListingItem,
  MarketListingStatus,
  PluginSettings,
  RepriceStrategy,
  WalletFeeConfig,
} from './types';

type DelistTaskMode = 'pricing' | 'delisting' | 'repricing';
type SortMode = 'count_desc' | 'time_desc' | 'time_asc' | 'price_desc' | 'price_asc' | 'name_asc';

const TABLE_PAGE_SIZE = 300;

interface RepricePlanItem {
  listing: MarketListingItem;
  oldSellerPerUnitCents: number;
  oldBuyerPerUnitCents: number;
  target: CalculatedListingPrice;
  rawCurrencyId: number;
  publisherFeePercent: number;
}

function getStatusLabel(status: MarketListingStatus): string {
  switch (status) {
    case 'active':
      return '出售中';
    case 'to_confirm':
      return '待令牌确认';
    case 'on_hold':
      return '暂挂中';
  }
}

export class BatchDelistUI {
  private settings: PluginSettings | null = null;
  private settingsMutatedByUser = false;
  private wallet: WalletFeeConfig = createWalletFeeConfig(null);
  private billingWalletRaw: Record<string, unknown> | null = null;
  private fxRate: ExchangeRateInfo | null = null;

  private listings: MarketListingItem[] = [];
  private listingMap = new Map<string, MarketListingItem>();
  private listingToGroupKey = new Map<string, string>();
  private groups: MarketListingGroup[] = [];
  private groupMap = new Map<string, MarketListingGroup>();

  private failedDelistQueue: MarketListingItem[] = [];
  private failedRepriceQueue: RepricePlanItem[] = [];
  private failedTaskMode: 'none' | 'delisting' | 'repricing' = 'none';
  private pendingModalMode: 'none' | 'delist' | 'reprice' = 'none';
  private pendingRepricePlan: RepricePlanItem[] = [];
  private pendingDelistPlan: MarketListingItem[] = [];

  private searchQuery = '';
  private appFilter = 'all';
  private statusFilter: 'all' | MarketListingStatus = 'all';
  private sortMode: SortMode = 'count_desc';
  private tableDisplayLimit = TABLE_PAGE_SIZE;

  private isLoadingListings = false;
  private feeHydrateAbort: AbortController | null = null;

  private backdropEl: HTMLDivElement | null = null;
  private modalEl: HTMLDivElement | null = null;
  private mounted = false;

  private readonly logger = new LogPanelController('smbl-dl-log-list', 300);
  private readonly task = new BatchTaskController<DelistTaskMode>({
    wrapId: 'smbl-dl-progress-wrap',
    labelId: 'smbl-dl-progress-label',
    countId: 'smbl-dl-progress-count',
    fillId: 'smbl-dl-progress-fill',
  });

  public async mount(): Promise<void> {
    if (this.mounted) return;
    this.mounted = true;

    injectPluginStyles();
    const ctx = resolveSteamPageContext();
    this.wallet = createWalletFeeConfig(ctx.walletInfo);
    this.settings = loadSettingsSync();

    this.mountTriggerButtons();
    this.createPanelDom();

    void loadSettings().then((backendSettings) => {
      if (!this.settingsMutatedByUser) {
        this.settings = backendSettings;
        this.syncSettingsControls();
        this.syncRepriceControls();
        this.renderTable();
        this.renderSummary();
      }
    });
  }

  private persistSettings(): void {
    if (!this.settings) return;
    this.settingsMutatedByUser = true;
    void saveSettings(this.settings);
  }

  private get repriceStrategy(): RepriceStrategy {
    return this.settings?.repriceStrategy ?? 'lowest_sell_minus_1';
  }

  private get repriceOffsetCents(): number {
    return this.settings?.repriceOffsetCents ?? -10;
  }

  private get repricePercent(): number {
    return this.settings?.repricePercent ?? 95;
  }

  private get repriceFixedCents(): number {
    return this.settings?.repriceFixedCents ?? 100;
  }

  private rebuildGroups(): void {
    this.groups = groupMarketListings(this.listings, this.groups);
    this.syncIndexMaps();
  }

  private syncIndexMaps(): void {
    this.listingMap.clear();
    for (const it of this.listings) {
      this.listingMap.set(it.listingid, it);
    }
    this.groupMap.clear();
    this.listingToGroupKey.clear();
    for (const g of this.groups) {
      this.groupMap.set(g.groupKey, g);
      for (const it of g.items) {
        this.listingToGroupKey.set(it.listingid, g.groupKey);
      }
    }
  }

  private sortSingleGroupItems(group: MarketListingGroup): void {
    group.items.sort((a, b) => {
      const bpDiff = this.getItemBuyerPerUnit(b) - this.getItemBuyerPerUnit(a);
      if (bpDiff !== 0) return bpDiff;
      return a.timeCreated - b.timeCreated;
    });
    group.canReprice =
      group.status === 'active' && group.items.some((x) => x.canReprice !== false);
  }

  private mountTriggerButtons(): void {
    if (!document.getElementById('smbl-delist-fab')) {
      const fab = document.createElement('button');
      fab.id = 'smbl-delist-fab';
      fab.type = 'button';
      fab.className = 'smbl-fab';
      fab.textContent = '⚡ 批量改价 / 下架';
      fab.title = '打开 Steam 市场挂单批量管理（批量改价 / 批量下架）';
      fab.addEventListener('click', () => this.openPanel());
      document.body.appendChild(fab);
    }

    const findHeadingTarget = (): { el: Element; mode: 'append' | 'after' } | null => {
      const direct =
        document.querySelector('#myListings .my_listing_section .market_section_header') ||
        document.querySelector('#tabContentsMyListings .my_listing_section h3') ||
        document.querySelector('#tabContentsMyActiveMarketListingsTable .market_listing_table_header') ||
        document.querySelector('#myListings h3') ||
        document.querySelector('.market_tab_well_tabs');
      if (direct) return { el: direct, mode: 'append' };

      const activeLink = document.querySelector(
        'a[href="/market/activelistings"], a[href$="/market/activelistings"]',
      );
      if (activeLink && activeLink.parentElement) {
        return { el: activeLink.parentElement, mode: 'append' };
      }

      const headings = document.querySelectorAll('h1, h2, h3, [role="heading"]');
      for (let i = 0; i < headings.length; i += 1) {
        const el = headings[i];
        const txt = el.textContent?.trim() || '';
        if (
          /我当前的出售挂单|我的上架物品|我的出售挂单|My active listings|Active listings|My sell listings/i.test(
            txt,
          )
        ) {
          return { el, mode: 'append' };
        }
      }
      return null;
    };

    const tryMountInline = (): boolean => {
      const existing = document.getElementById('smbl-delist-inline-btn');
      if (existing && existing.isConnected) return true;
      const target = findHeadingTarget();
      if (!target) return false;

      const btn = document.createElement('button');
      btn.id = 'smbl-delist-inline-btn';
      btn.type = 'button';
      btn.className = 'smbl-trigger-btn';
      btn.style.marginLeft = '10px';
      btn.textContent = '⚡ 批量改价 / 下架';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.openPanel();
      });
      if (target.mode === 'after' && target.el.parentElement) {
        target.el.insertAdjacentElement('afterend', btn);
      } else {
        target.el.appendChild(btn);
      }
      return true;
    };

    let observerDebounce = 0;
    let observerStopTimer = 0;
    const observer = new MutationObserver(() => {
      if (document.getElementById('smbl-delist-inline-btn')?.isConnected) {
        observer.disconnect();
        return;
      }
      if (observerDebounce) return;
      observerDebounce = window.setTimeout(() => {
        observerDebounce = 0;
        if (tryMountInline()) {
          observer.disconnect();
        }
      }, 500);
    });

    const startTransientObserver = () => {
      if (document.getElementById('smbl-delist-inline-btn')?.isConnected) return;
      observer.observe(document.body, { childList: true, subtree: true });
      if (observerStopTimer) window.clearTimeout(observerStopTimer);
      observerStopTimer = window.setTimeout(() => {
        observerStopTimer = 0;
        observer.disconnect();
      }, 10000);
    };

    const scheduleTryMount = () => {
      if (tryMountInline()) return;
      startTransientObserver();
      let tries = 0;
      const timer = window.setInterval(() => {
        tries += 1;
        if (tryMountInline() || tries >= 25) {
          window.clearInterval(timer);
          if (document.getElementById('smbl-delist-inline-btn')?.isConnected) {
            observer.disconnect();
          }
        }
      }, 400);
    };

    scheduleTryMount();

    let lastHref = window.location.href;
    const onRouteChange = () => {
      if (window.location.href !== lastHref) {
        lastHref = window.location.href;
        window.setTimeout(() => scheduleTryMount(), 300);
      }
    };
    window.addEventListener('popstate', onRouteChange);
    const nav = (window as unknown as { navigation?: EventTarget }).navigation;
    nav?.addEventListener?.('currententrychange', onRouteChange);
  }

  private createPanelDom(): void {
    const backdrop = document.createElement('div');
    backdrop.className = 'smbl-backdrop';
    backdrop.id = 'smbl-delist-backdrop';
    backdrop.innerHTML = `
      <div class="smbl-panel" role="dialog" aria-label="Steam 市场挂单批量管理">
        <div class="smbl-header">
          <div class="smbl-title-wrap">
            <h2 class="smbl-title">⚡ Steam 市场挂单批量管理（改价 / 下架）</h2>
            <span class="smbl-badge" id="smbl-dl-count-badge">等待加载挂单</span>
            <span class="smbl-badge" id="smbl-dl-wallet-badge"></span>
            <span class="smbl-fx-badge" id="smbl-dl-fx-badge"></span>
          </div>
          <div class="smbl-header-actions">
            <button type="button" class="smbl-btn" id="smbl-dl-reload-btn">🔄 刷新全部挂单</button>
            <button type="button" class="smbl-btn smbl-btn-ghost" id="smbl-dl-close-btn">✕ 关闭</button>
          </div>
        </div>

        <div class="smbl-toolbar">
          <input type="text" class="smbl-input smbl-search" id="smbl-dl-search" placeholder="搜索挂单物品名 / 英文名..." />
          <select class="smbl-select" id="smbl-dl-app">
            <option value="all">全部游戏</option>
          </select>
          <select class="smbl-select" id="smbl-dl-status">
            <option value="all">全部状态</option>
            <option value="active">出售中</option>
            <option value="to_confirm">待令牌确认</option>
            <option value="on_hold">暂挂中</option>
          </select>
          <select class="smbl-select" id="smbl-dl-sort">
            <option value="count_desc">按同类数量（多→少）</option>
            <option value="time_desc">按挂单时间（最新）</option>
            <option value="time_asc">按挂单时间（最早）</option>
            <option value="price_desc">按标价（从高到低）</option>
            <option value="price_asc">按标价（从低到高）</option>
            <option value="name_asc">按物品名称排序</option>
          </select>

          <button type="button" class="smbl-btn" id="smbl-dl-sel-all">全选</button>
          <button type="button" class="smbl-btn" id="smbl-dl-sel-inv">反选</button>
          <button type="button" class="smbl-btn" id="smbl-dl-sel-none">清空</button>

          <button type="button" class="smbl-btn smbl-btn-primary" id="smbl-dl-check-price" title="刷新当前市场最低卖价与求购盘口，用于高于现价筛选与自动跟价/秒出">📊 刷新现价</button>
          <button type="button" class="smbl-btn" id="smbl-dl-sel-overpriced" title="自动勾选所有高于当前市场最低卖价的滞销挂单，并自动把每组操作个数设为滞销件数">仅选高于现价</button>
        </div>

        <div class="smbl-custom-bar smbl-visible" id="smbl-dl-reprice-bar">
          <strong style="color:#93e2ff;">✏ 批量改价策略:</strong>
          <select class="smbl-select" id="smbl-dl-reprice-strategy">
            <option value="lowest_sell_minus_1">现最低卖价 -0.01（抢排第一）</option>
            <option value="lowest_sell">跟随现最低卖价</option>
            <option value="highest_buy">按最高求购秒出（即时成交）</option>
            <option value="offset_current">按原标价加减偏移</option>
            <option value="percent_current">按原标价百分比调价</option>
            <option value="fixed_buyer">统一固定标价（买家付）</option>
            <option value="fixed_seller">统一固定实收（卖家收）</option>
          </select>

          <label class="smbl-check-label" id="smbl-dl-rp-offset-wrap" style="display:none;">
            偏移金额:
            <input type="number" step="0.01" class="smbl-mini-input" id="smbl-dl-rp-offset" value="-0.10" style="width:72px;" />
          </label>
          <label class="smbl-check-label" id="smbl-dl-rp-percent-wrap" style="display:none;">
            比例(%):
            <input type="number" min="1" max="500" step="1" class="smbl-mini-input" id="smbl-dl-rp-percent" value="95" style="width:62px;" />
          </label>
          <label class="smbl-check-label" id="smbl-dl-rp-fixed-wrap" style="display:none;">
            目标金额:
            <input type="number" min="0.01" step="0.01" class="smbl-mini-input" id="smbl-dl-rp-fixed" value="1.00" style="width:76px;" />
          </label>

          <label class="smbl-check-label" title="自动对齐到整数货币单位（如 INR / RUB / JPY 避免小数取整误差）">
            <input type="checkbox" id="smbl-dl-opt-whole" />
            <span>整数改价</span>
          </label>

          <button type="button" class="smbl-btn smbl-btn-ghost" id="smbl-dl-clear-manual" title="清除表格里手动输入的新价格，全部恢复为策略自动计算">清除手动价</button>
          <span class="smbl-custom-hint" style="margin-left:auto;">💡 同类物品已自动堆叠合并，可直接选操作个数（优先处理标价最高/最早挂单）</span>
        </div>

        <div class="smbl-settings-row">
          <label class="smbl-check-label" title="模拟真实玩家节奏：随机延迟 + 分批休眠 + 连续限流自动熔断">
            <input type="checkbox" id="smbl-dl-opt-human" />
            <strong style="color:#86efac;">🛡 拟真防风控</strong>
          </label>
          <span id="smbl-dl-human-desc" style="color:#8fb4d4;"></span>
          <label class="smbl-check-label" id="smbl-dl-fixed-wrap">
            操作间隔(ms):
            <input type="number" min="500" max="10000" step="100" class="smbl-mini-input" id="smbl-dl-opt-delay" />
          </label>
          <span style="display:inline-flex;align-items:center;gap:4px;" title="刷新现价后检测到前排少量砸盘卖单时，改价与高于现价筛选均自动改按主力档参考">
            <label class="smbl-check-label">
              <input type="checkbox" id="smbl-dl-opt-anti-undercut" />
              <strong style="color:#fbbf24;">🛡 防压价跳过</strong>
            </label>
            ≤
            <input type="number" min="1" max="20" step="1" class="smbl-mini-input" style="width:42px;" id="smbl-dl-opt-undercut-qty" />
            件且低
            <input type="number" min="1" max="50" step="1" class="smbl-mini-input" style="width:44px;" id="smbl-dl-opt-undercut-gap" />%
          </span>
          <span class="smbl-muted" style="margin-left:auto;">提示：原地改价无需下架重挂；降价可能需要 Steam 手机令牌确认。</span>
        </div>

        <div class="smbl-body">
          <div class="smbl-table-wrap">
            <table class="smbl-table">
              <thead>
                <tr>
                  <th style="width: 34px; text-align: center;">选</th>
                  <th>挂单物品（同类已合并）</th>
                  <th style="width: 104px;">操作 / 总数</th>
                  <th style="width: 112px;">原标价 / 实收</th>
                  <th style="width: 104px;">当前最低/求购</th>
                  <th style="width: 146px;">目标新标价</th>
                  <th style="width: 108px; text-align: center;">操作</th>
                </tr>
              </thead>
              <tbody id="smbl-dl-tbody"></tbody>
            </table>
          </div>
          <aside class="smbl-log-pane">
            <div class="smbl-log-header">
              <span>操作日志</span>
              <button type="button" class="smbl-btn smbl-btn-ghost" id="smbl-dl-clear-log" style="padding:2px 6px;font-size:11px;">清空</button>
            </div>
            <div class="smbl-log-list" id="smbl-dl-log-list"></div>
          </aside>
        </div>

        <div class="smbl-footer">
          <div class="smbl-progress-wrap" id="smbl-dl-progress-wrap">
            <div class="smbl-progress-text">
              <span id="smbl-dl-progress-label">准备中...</span>
              <span id="smbl-dl-progress-count">0 / 0</span>
            </div>
            <div class="smbl-progress-bar">
              <div class="smbl-progress-fill" id="smbl-dl-progress-fill"></div>
            </div>
          </div>

          <div class="smbl-summary" id="smbl-dl-summary"></div>

          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <button type="button" class="smbl-btn" id="smbl-dl-retry-btn" style="display:none;">🔁 重试失败项</button>
            <button type="button" class="smbl-btn" id="smbl-dl-skip-rest" style="display:none;">⏭ 跳过休眠</button>
            <button type="button" class="smbl-btn" id="smbl-dl-pause-btn" style="display:none;">⏸ 暂停</button>
            <button type="button" class="smbl-btn smbl-btn-danger" id="smbl-dl-stop-btn" style="display:none;">⏹ 停止</button>
            <button type="button" class="smbl-btn smbl-btn-primary" id="smbl-dl-reprice-btn">✏ 确认批量改价</button>
            <button type="button" class="smbl-btn smbl-btn-danger" id="smbl-dl-start-btn">🗑 确认批量下架</button>
          </div>
        </div>
      </div>
    `;

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop && !this.task.isBusy) {
        this.closePanel();
      }
    });

    const modal = document.createElement('div');
    modal.className = 'smbl-modal-overlay';
    modal.id = 'smbl-delist-confirm-modal';
    modal.innerHTML = `
      <div class="smbl-modal" role="alertdialog" aria-label="确认批量操作">
        <div class="smbl-modal-head" id="smbl-dl-modal-head">确认操作预览</div>
        <div class="smbl-modal-body" id="smbl-dl-modal-body"></div>
        <div class="smbl-modal-foot">
          <button type="button" class="smbl-btn" id="smbl-dl-modal-cancel">取消</button>
          <button type="button" class="smbl-btn smbl-btn-danger" id="smbl-dl-modal-confirm">确认执行</button>
        </div>
      </div>
    `;
    modal.addEventListener('click', (e) => {
      if (e.target === modal) {
        this.pendingModalMode = 'none';
        this.pendingRepricePlan = [];
        this.pendingDelistPlan = [];
        modal.classList.remove('smbl-open');
      }
    });

    document.body.appendChild(backdrop);
    document.body.appendChild(modal);
    this.backdropEl = backdrop;
    this.modalEl = modal;

    this.bindEvents();
    this.syncSettingsControls();
    this.syncRepriceControls();
    this.renderWalletAndFx();
    this.renderAll();
  }

  private bindEvents(): void {
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

    $<HTMLButtonElement>('smbl-dl-close-btn').addEventListener('click', () => this.closePanel());
    $<HTMLButtonElement>('smbl-dl-reload-btn').addEventListener('click', () => {
      void this.loadAllListings();
    });

    const onSearchInput = debounce((val: string) => {
      this.searchQuery = val.trim().toLowerCase();
      this.tableDisplayLimit = TABLE_PAGE_SIZE;
      this.renderTable();
      this.renderSummary();
    }, 150);
    $<HTMLInputElement>('smbl-dl-search').addEventListener('input', (e) => {
      onSearchInput((e.target as HTMLInputElement).value);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (this.modalEl?.classList.contains('smbl-open')) {
        this.pendingModalMode = 'none';
        this.pendingRepricePlan = [];
        this.pendingDelistPlan = [];
        this.modalEl.classList.remove('smbl-open');
        return;
      }
      if (this.backdropEl?.classList.contains('smbl-open') && !this.task.isBusy) {
        this.closePanel();
      }
    });

    $<HTMLSelectElement>('smbl-dl-app').addEventListener('change', (e) => {
      this.appFilter = (e.target as HTMLSelectElement).value;
      this.tableDisplayLimit = TABLE_PAGE_SIZE;
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLSelectElement>('smbl-dl-status').addEventListener('change', (e) => {
      this.statusFilter = (e.target as HTMLSelectElement).value as 'all' | MarketListingStatus;
      this.tableDisplayLimit = TABLE_PAGE_SIZE;
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLSelectElement>('smbl-dl-sort').addEventListener('change', (e) => {
      this.sortMode = (e.target as HTMLSelectElement).value as SortMode;
      this.tableDisplayLimit = TABLE_PAGE_SIZE;
      this.renderTable();
    });

    $<HTMLButtonElement>('smbl-dl-sel-all').addEventListener('click', () => {
      for (const g of this.getFilteredGroups()) {
        g.selected = true;
        g.quantityToProcess = g.items.length;
      }
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLButtonElement>('smbl-dl-sel-inv').addEventListener('click', () => {
      for (const g of this.getFilteredGroups()) g.selected = !g.selected;
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLButtonElement>('smbl-dl-sel-none').addEventListener('click', () => {
      for (const g of this.groups) g.selected = false;
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLButtonElement>('smbl-dl-check-price').addEventListener('click', () => {
      void this.runCheckCurrentPrices();
    });

    $<HTMLButtonElement>('smbl-dl-sel-overpriced').addEventListener('click', () => {
      const visible = this.getFilteredGroups();
      let pricedGroups = 0;
      let hitGroups = 0;
      let hitItems = 0;

      for (const g of visible) {
        const ref = this.getGroupMarketReference(g.items, g.manualNewBuyerCents);
        const compareLowest = ref.effectiveLowestCents;
        if (compareLowest !== null) {
          pricedGroups += 1;
          const overpricedCount = g.items.filter(
            (x) => this.getItemBuyerPerUnit(x) > compareLowest,
          ).length;
          if (overpricedCount > 0) {
            g.selected = true;
            g.quantityToProcess = overpricedCount;
            hitGroups += 1;
            hitItems += overpricedCount;
          } else {
            g.selected = false;
          }
        } else {
          g.selected = false;
        }
      }

      if (pricedGroups === 0) {
        this.addLog('warn', '尚未获取到现价，请先点击「📊 刷新现价」后再筛选高于现价的挂单');
      } else {
        this.addLog(
          'info',
          `已选中 ${hitGroups} 种物品共 ${hitItems} 件高于参考市场最低卖价的滞销挂单（每组数量已自动精确对齐为滞销件数${this.settings?.antiUndercutSkip ? '，已按防压价主力档比对' : ''}）`,
        );
      }
      this.renderTable();
      this.renderSummary();
    });

    // Persisted Reprice strategy controls
    $<HTMLSelectElement>('smbl-dl-reprice-strategy').addEventListener('change', (e) => {
      if (!this.settings) return;
      this.settings.repriceStrategy = (e.target as HTMLSelectElement).value as RepriceStrategy;
      this.persistSettings();
      this.syncRepriceControls();
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLInputElement>('smbl-dl-rp-offset').addEventListener('change', (e) => {
      if (!this.settings) return;
      const cents = signedInputValueToCents((e.target as HTMLInputElement).value);
      if (cents !== null) {
        this.settings.repriceOffsetCents = cents;
        this.persistSettings();
        this.syncRepriceControls();
        this.renderTable();
        this.renderSummary();
      }
    });

    $<HTMLInputElement>('smbl-dl-rp-percent').addEventListener('change', (e) => {
      if (!this.settings) return;
      const raw = Math.round(Number((e.target as HTMLInputElement).value));
      if (Number.isFinite(raw) && raw > 0) {
        this.settings.repricePercent = Math.max(1, Math.min(500, raw));
        (e.target as HTMLInputElement).value = String(this.settings.repricePercent);
        this.persistSettings();
        this.renderTable();
        this.renderSummary();
      }
    });

    $<HTMLInputElement>('smbl-dl-rp-fixed').addEventListener('change', (e) => {
      if (!this.settings) return;
      const cents = inputValueToCents((e.target as HTMLInputElement).value);
      if (cents !== null && cents > 0) {
        this.settings.repriceFixedCents = cents;
        this.persistSettings();
        this.syncRepriceControls();
        this.renderTable();
        this.renderSummary();
      }
    });

    $<HTMLInputElement>('smbl-dl-opt-whole').addEventListener('change', (e) => {
      if (!this.settings) return;
      this.settings.roundToWholeUnits = (e.target as HTMLInputElement).checked;
      this.persistSettings();
      this.syncRepriceControls();
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLButtonElement>('smbl-dl-clear-manual').addEventListener('click', () => {
      let cleared = 0;
      for (const g of this.groups) {
        if (g.manualNewBuyerCents !== null) {
          g.manualNewBuyerCents = null;
          cleared += 1;
        }
      }
      for (const item of this.listings) {
        item.manualNewBuyerCents = null;
      }
      this.addLog('info', cleared > 0 ? `已清除 ${cleared} 组挂单的手动改价` : '当前没有手动改价项');
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLInputElement>('smbl-dl-opt-human').addEventListener('change', (e) => {
      if (!this.settings) return;
      this.settings.humanMode = (e.target as HTMLInputElement).checked;
      this.persistSettings();
      this.syncSettingsControls();
    });

    $<HTMLInputElement>('smbl-dl-opt-delay').addEventListener('change', (e) => {
      if (!this.settings) return;
      const ms = Math.max(
        500,
        Math.min(10000, parseInt((e.target as HTMLInputElement).value, 10) || 1200),
      );
      this.settings.sellDelayMs = ms;
      (e.target as HTMLInputElement).value = String(ms);
      this.persistSettings();
    });

    $<HTMLInputElement>('smbl-dl-opt-anti-undercut').addEventListener('change', (e) => {
      if (!this.settings) return;
      this.settings.antiUndercutSkip = (e.target as HTMLInputElement).checked;
      this.persistSettings();
      this.addLog(
        'info',
        this.settings.antiUndercutSkip
          ? `已开启「🛡 防压价跳过」（前 ≤ ${this.settings.antiUndercutMaxQty} 件且低 ≥ ${this.settings.antiUndercutMinGapPercent}% 时按主力档参考）`
          : '已关闭防压价自动跳过',
      );
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLInputElement>('smbl-dl-opt-undercut-qty').addEventListener('change', (e) => {
      if (!this.settings) return;
      const qty = Math.max(1, Math.min(20, parseInt((e.target as HTMLInputElement).value, 10) || 3));
      this.settings.antiUndercutMaxQty = qty;
      (e.target as HTMLInputElement).value = String(qty);
      this.persistSettings();
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLInputElement>('smbl-dl-opt-undercut-gap').addEventListener('change', (e) => {
      if (!this.settings) return;
      const gap = Math.max(1, Math.min(50, parseInt((e.target as HTMLInputElement).value, 10) || 5));
      this.settings.antiUndercutMinGapPercent = gap;
      (e.target as HTMLInputElement).value = String(gap);
      this.persistSettings();
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLButtonElement>('smbl-dl-clear-log').addEventListener('click', () => {
      this.logger.clear();
    });

    $<HTMLButtonElement>('smbl-dl-skip-rest').addEventListener('click', () => {
      if (this.task.skipRest()) {
        this.addLog('info', '已手动跳过本次休眠，继续执行...');
      }
    });

    $<HTMLButtonElement>('smbl-dl-pause-btn').addEventListener('click', () => {
      const paused = this.task.togglePause();
      this.addLog('warn', paused ? '任务已暂停，点击“继续”恢复' : '任务已继续');
      this.renderTaskControls();
    });

    $<HTMLButtonElement>('smbl-dl-stop-btn').addEventListener('click', () => {
      this.task.abort();
      this.addLog('warn', '正在停止当前任务...');
    });

    $<HTMLButtonElement>('smbl-dl-reprice-btn').addEventListener('click', () => {
      this.openRepriceConfirmModal(this.getSelectedGroupTargets());
    });

    $<HTMLButtonElement>('smbl-dl-start-btn').addEventListener('click', () => {
      this.openDelistConfirmModal(this.getSelectedListingsFlat());
    });

    $<HTMLButtonElement>('smbl-dl-retry-btn').addEventListener('click', () => {
      if (this.task.isBusy) return;
      if (this.failedTaskMode === 'repricing' && this.failedRepriceQueue.length > 0) {
        const retryPlan = [...this.failedRepriceQueue];
        this.failedRepriceQueue = [];
        this.failedTaskMode = 'none';
        void this.executeRepricePlan(retryPlan);
      } else if (this.failedTaskMode === 'delisting' && this.failedDelistQueue.length > 0) {
        const retryList = [...this.failedDelistQueue];
        this.failedDelistQueue = [];
        this.failedTaskMode = 'none';
        void this.executeDelistPlan(retryList);
      }
    });

    $<HTMLButtonElement>('smbl-dl-modal-cancel').addEventListener('click', () => {
      this.pendingModalMode = 'none';
      this.pendingRepricePlan = [];
      this.pendingDelistPlan = [];
      this.modalEl?.classList.remove('smbl-open');
    });

    $<HTMLButtonElement>('smbl-dl-modal-confirm').addEventListener('click', () => {
      const mode = this.pendingModalMode;
      const repricePlan = this.pendingRepricePlan;
      const delistPlan = this.pendingDelistPlan;
      this.pendingModalMode = 'none';
      this.pendingRepricePlan = [];
      this.pendingDelistPlan = [];
      this.modalEl?.classList.remove('smbl-open');

      if (mode === 'reprice' && repricePlan.length > 0) {
        void this.executeRepricePlan(repricePlan);
      } else if (mode === 'delist' && delistPlan.length > 0) {
        void this.executeDelistPlan(delistPlan);
      }
    });

    // Delegated table interactions with O(1) single-group DOM patching
    const tbody = $<HTMLTableSectionElement>('smbl-dl-tbody');
    tbody.addEventListener('change', (e) => {
      const target = e.target as HTMLInputElement;
      const tr = target.closest<HTMLTableRowElement>('tr[data-group-key]');
      if (!tr) return;
      const group = this.groupMap.get(tr.dataset.groupKey || '');
      if (!group) return;

      if (target.classList.contains('smbl-row-check')) {
        group.selected = target.checked;
        tr.classList.toggle('smbl-row-selected', group.selected);
        this.renderSummary();
      } else if (target.classList.contains('smbl-qty-input')) {
        const val = Math.max(1, Math.min(group.items.length, parseInt(target.value, 10) || 1));
        group.quantityToProcess = val;
        target.value = String(val);
        this.updateGroupRowDom(group);
        this.renderSummary();
      } else if (target.classList.contains('smbl-price-input')) {
        const cents = inputValueToCents(target.value);
        group.manualNewBuyerCents = cents;
        this.updateGroupRowDom(group);
        this.renderSummary();
      }
    });

    tbody.addEventListener('click', (e) => {
      const targetEl = e.target as HTMLElement;

      const loadMoreBtn = targetEl.closest<HTMLButtonElement>('button[data-load-more-delist]');
      if (loadMoreBtn) {
        if (loadMoreBtn.dataset.loadMoreDelist === 'all') {
          this.tableDisplayLimit = Number.MAX_SAFE_INTEGER;
        } else {
          this.tableDisplayLimit += TABLE_PAGE_SIZE;
        }
        this.renderTable();
        return;
      }

      const toggleBtn = targetEl.closest<HTMLButtonElement>('button[data-toggle-group]');
      if (toggleBtn) {
        const group = this.groupMap.get(toggleBtn.dataset.toggleGroup || '');
        if (group) {
          group.expanded = !group.expanded;
          this.updateGroupRowDom(group);
        }
        return;
      }

      const resetBtn = targetEl.closest<HTMLButtonElement>('button[data-reset-manual-group]');
      if (resetBtn) {
        const group = this.groupMap.get(resetBtn.dataset.resetManualGroup || '');
        if (group) {
          group.manualNewBuyerCents = null;
          this.updateGroupRowDom(group);
          this.renderSummary();
        }
        return;
      }

      if (this.task.isBusy) return;

      const discardBtn = targetEl.closest<HTMLButtonElement>('button[data-discard-reprice]');
      if (discardBtn) {
        const item = this.listingMap.get(discardBtn.dataset.discardReprice || '');
        if (item) {
          void this.discardPendingChange(item);
        }
        return;
      }

      const repriceGroupBtn = targetEl.closest<HTMLButtonElement>('button[data-reprice-group]');
      if (repriceGroupBtn) {
        const group = this.groupMap.get(repriceGroupBtn.dataset.repriceGroup || '');
        if (!group) return;
        const targets = [{ group, items: group.items.slice(0, group.quantityToProcess) }];
        if (group.quantityToProcess > 1) {
          this.openRepriceConfirmModal(targets);
        } else {
          const planItem = this.buildRepricePlanItem(group.items[0], group.manualNewBuyerCents);
          if (!planItem) {
            this.addLog('warn', `[${group.displayName}] 当前不可改价、缺少目标价或价格无变化`);
            return;
          }
          void this.executeRepricePlan([planItem]);
        }
        return;
      }

      const delistGroupBtn = targetEl.closest<HTMLButtonElement>('button[data-delist-group]');
      if (delistGroupBtn) {
        const group = this.groupMap.get(delistGroupBtn.dataset.delistGroup || '');
        if (!group) return;
        const slice = group.items.slice(0, group.quantityToProcess);
        if (slice.length > 1) {
          this.openDelistConfirmModal(slice);
        } else if (slice.length === 1) {
          void this.executeDelistPlan(slice);
        }
        return;
      }

      const repriceOneBtn = targetEl.closest<HTMLButtonElement>('button[data-reprice-one]');
      if (repriceOneBtn) {
        const item = this.listingMap.get(repriceOneBtn.dataset.repriceOne || '');
        if (!item) return;
        const gk = this.listingToGroupKey.get(item.listingid);
        const group = gk ? this.groupMap.get(gk) : undefined;
        const planItem = this.buildRepricePlanItem(item, group?.manualNewBuyerCents ?? null);
        if (!planItem) {
          this.addLog('warn', `[${item.displayName}] 当前不可改价、缺少目标价或价格无变化`);
          return;
        }
        void this.executeRepricePlan([planItem]);
        return;
      }

      const delistOneBtn = targetEl.closest<HTMLButtonElement>('button[data-delist-one]');
      if (delistOneBtn) {
        const item = this.listingMap.get(delistOneBtn.dataset.delistOne || '');
        if (!item) return;
        void this.executeDelistPlan([item]);
      }
    });
  }

  public openPanel(): void {
    const ctx = resolveSteamPageContext(true);
    this.wallet = createWalletFeeConfig(ctx.walletInfo);
    this.backdropEl?.classList.add('smbl-open');
    this.renderWalletAndFx();
    void this.resolveWalletAndFx();
    void this.loadAllListings();
  }

  private async resolveWalletAndFx(): Promise<void> {
    const billing = await fetchMarketUserBillingInfo();
    const wi = billing?.wallet_info;
    if (wi && typeof wi === 'object') {
      this.billingWalletRaw = wi as Record<string, unknown>;
      const currency =
        wi.wallet_currency ??
        wi.currency ??
        (this.wallet.walletDetected ? this.wallet.currency : undefined) ??
        this.listings.find((x) => x.currencyId && x.currencyId > 0)?.currencyId;
      if (currency && currency > 0) {
        this.wallet = createWalletFeeConfig({
          ...wi,
          wallet_currency: currency,
          wallet_country: wi.wallet_country || wi.country || this.wallet.country,
        });
        this.syncRepriceControls();
        this.renderWalletAndFx();
        this.renderTable();
        this.renderSummary();
      }
    }
    await this.loadFxRate();
  }

  public closePanel(): void {
    if (this.task.isBusy) {
      const ok = window.confirm('当前仍有批量任务正在运行，确定要停止并关闭面板吗？');
      if (!ok) return;
      this.task.abort();
    }
    this.feeHydrateAbort?.abort();
    this.pendingModalMode = 'none';
    this.pendingRepricePlan = [];
    this.pendingDelistPlan = [];
    this.backdropEl?.classList.remove('smbl-open');
    this.modalEl?.classList.remove('smbl-open');
  }

  private async loadFxRate(): Promise<void> {
    const info = await fetchDailyExchangeRateToCny(this.wallet.currencyCode, {
      forceRefresh: false,
      manualOverrideRate: this.settings?.manualFxRateToCny || 0,
    });
    this.fxRate = info;
    this.renderWalletAndFx();
    this.renderTable();
    this.renderSummary();
  }

  private getEffectiveFxRate(): number | null {
    if (this.wallet.currencyCode === 'CNY') return 1;
    if (this.settings && this.settings.manualFxRateToCny > 0) {
      return this.settings.manualFxRateToCny;
    }
    return this.fxRate?.rateToCny ?? null;
  }

  private getItemSellerPerUnit(item: MarketListingItem): number {
    if (item.sellerPerUnitCents !== undefined && item.sellerPerUnitCents > 0) {
      return item.sellerPerUnitCents;
    }
    return Math.round(item.sellerReceivesCents / Math.max(1, item.amount));
  }

  private getItemBuyerPerUnit(item: MarketListingItem): number {
    if (item.buyerPerUnitCents !== undefined && item.buyerPerUnitCents > 0) {
      return item.buyerPerUnitCents;
    }
    return Math.round(item.buyerPaysCents / Math.max(1, item.amount));
  }

  private getItemPublisherFeeRate(item: MarketListingItem): number {
    if (item.publisherFeePercent !== undefined && Number.isFinite(item.publisherFeePercent)) {
      return item.publisherFeePercent;
    }
    return this.wallet.publisherFeePercentDefault;
  }

  private getGroupMarketReference(
    items: MarketListingItem[],
    groupManualNewBuyerCents: number | null = null,
  ) {
    const rawLowestCents =
      items.find((x) => x.currentLowestCents !== null)?.currentLowestCents ?? null;
    const sampleQuote = items.find((x) => x.currentQuote)?.currentQuote ?? null;
    const undercut = sampleQuote
      ? detectPriceUndercut(sampleQuote, this.wallet, {
          maxQty: this.settings?.antiUndercutMaxQty ?? 3,
          minGapPercent: this.settings?.antiUndercutMinGapPercent ?? 5,
        })
      : null;
    const undercutSkipped = Boolean(
      undercut &&
        undercut.source === 'orderbook' &&
        this.settings?.antiUndercutSkip &&
        groupManualNewBuyerCents === null,
    );
    const effectiveLowestCents =
      undercutSkipped && undercut ? undercut.anchorPriceCents : rawLowestCents;
    return {
      rawLowestCents,
      effectiveLowestCents,
      sampleQuote,
      undercut,
      undercutSkipped,
    };
  }

  private getTargetRepricePrice(
    item: MarketListingItem,
    groupManualNewBuyerCents?: number | null,
  ): CalculatedListingPrice | null {
    if (item.canReprice === false || item.status !== 'active') return null;
    const manual =
      item.manualNewBuyerCents !== undefined && item.manualNewBuyerCents !== null
        ? item.manualNewBuyerCents
        : groupManualNewBuyerCents ?? null;
    return resolveListingRepricePrice(
      this.repriceStrategy,
      {
        currentBuyerPerUnitCents: this.getItemBuyerPerUnit(item),
        currentLowestCents: item.currentLowestCents,
        currentHighestBuyCents: item.currentQuote?.highestBuyCents ?? null,
        currentQuote: item.currentQuote,
        manualNewBuyerCents: manual,
        publisherFeePercent: this.getItemPublisherFeeRate(item),
      },
      this.wallet,
      {
        offsetCents: this.repriceOffsetCents,
        percent: this.repricePercent,
        fixedPriceCents: this.repriceFixedCents,
        roundToWholeUnits: Boolean(this.settings?.roundToWholeUnits),
        antiUndercutSkip: Boolean(this.settings?.antiUndercutSkip),
        antiUndercutMaxQty: this.settings?.antiUndercutMaxQty ?? 3,
        antiUndercutMinGapPercent: this.settings?.antiUndercutMinGapPercent ?? 5,
      },
    );
  }

  private buildRepricePlanItem(
    item: MarketListingItem,
    groupManualNewBuyerCents?: number | null,
  ): RepricePlanItem | null {
    if (item.canReprice === false || item.status !== 'active') return null;
    const target = this.getTargetRepricePrice(item, groupManualNewBuyerCents);
    if (!target) return null;
    const oldSellerPerUnitCents = this.getItemSellerPerUnit(item);
    const oldBuyerPerUnitCents = this.getItemBuyerPerUnit(item);
    if (target.sellerReceivesCents === oldSellerPerUnitCents) return null;

    const rawCurrencyId =
      item.rawCurrencyId ||
      (this.wallet.currency >= 2000 ? this.wallet.currency : this.wallet.currency + 2000);
    return {
      listing: item,
      oldSellerPerUnitCents,
      oldBuyerPerUnitCents,
      target,
      rawCurrencyId,
      publisherFeePercent: this.getItemPublisherFeeRate(item),
    };
  }

  private getSelectedGroupTargets(): Array<{ group: MarketListingGroup; items: MarketListingItem[] }> {
    return this.groups
      .filter((g) => g.selected)
      .map((g) => ({
        group: g,
        items: g.items.slice(0, Math.max(1, Math.min(g.items.length, g.quantityToProcess))),
      }));
  }

  private getSelectedListingsFlat(): MarketListingItem[] {
    const out: MarketListingItem[] = [];
    for (const entry of this.getSelectedGroupTargets()) {
      out.push(...entry.items);
    }
    return out;
  }

  public async loadAllListings(): Promise<void> {
    if (this.isLoadingListings || this.task.isBusy) return;
    this.isLoadingListings = true;
    this.feeHydrateAbort?.abort();
    this.failedDelistQueue = [];
    this.failedRepriceQueue = [];
    this.failedTaskMode = 'none';
    this.tableDisplayLimit = TABLE_PAGE_SIZE;
    this.renderTaskControls();

    const badge = document.getElementById('smbl-dl-count-badge');
    if (badge) badge.textContent = '正在加载全部挂单...';
    this.addLog('info', '正在拉取你的全部 Steam 市场出售挂单...');

    try {
      let list = await fetchAllMyMarketListings({
        onProgress: (loaded, total) => {
          if (badge) {
            badge.textContent =
              total > 0 ? `加载中 ${loaded}/${total}...` : `已加载 ${loaded} 件...`;
          }
        },
        onRateLimit: (waitMs, attempt) => {
          this.addLog(
            'warn',
            `加载挂单触发 429 限流，第 ${attempt} 次等待 ${(waitMs / 1000).toFixed(1)}s...`,
          );
        },
        onDebug: (msg) => {
          this.addLog('warn', `调试信息：${msg}`);
        },
      });

      if (list.length === 0) {
        const container =
          document.getElementById('myListings') ||
          document.getElementById('tabContentsMyListings') ||
          document.body;
        if (container) {
          const domParsed = parseListingsFromResultsHtml(container.innerHTML, undefined, undefined);
          const domList = [...domParsed.toConfirm, ...domParsed.onHold, ...domParsed.active];
          if (domList.length > 0) {
            list = domList;
            this.addLog('info', `已从当前页面 DOM 解析到 ${list.length} 件挂单`);
          }
        }
      }

      this.listings = list;
      this.rebuildGroups();

      if (!this.wallet.walletDetected) {
        const detectedCurrency = list.find((x) => x.currencyId && x.currencyId > 0)?.currencyId;
        if (detectedCurrency) {
          this.wallet = createWalletFeeConfig({
            ...(this.billingWalletRaw || {}),
            wallet_currency: detectedCurrency,
            wallet_country:
              (typeof this.billingWalletRaw?.wallet_country === 'string' &&
                this.billingWalletRaw.wallet_country) ||
              this.wallet.country,
          });
          this.syncRepriceControls();
          this.renderWalletAndFx();
          void this.loadFxRate();
        }
      }

      void this.hydrateFeeStructures(list);

      const activeCnt = list.filter((x) => x.status === 'active').length;
      const confirmCnt = list.filter((x) => x.status === 'to_confirm').length;
      const holdCnt = list.filter((x) => x.status === 'on_hold').length;
      const prePricedCnt = list.filter((x) => x.currentLowestCents !== null).length;
      this.addLog(
        'ok',
        `挂单加载完成：共 ${list.length} 件（合并为 ${this.groups.length} 组 · 出售中 ${activeCnt} · 待确认 ${confirmCnt}${holdCnt > 0 ? ` · 暂挂 ${holdCnt}` : ''}${prePricedCnt > 0 ? ` · 已带现价 ${prePricedCnt} 件` : ''}）`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.addLog('err', `加载挂单失败：${msg}`);
    } finally {
      this.isLoadingListings = false;
      this.renderAll();
    }
  }

  private async hydrateFeeStructures(list: MarketListingItem[]): Promise<void> {
    // Only query apps that have items without an explicit per-item `description.market_fee`
    const missingFeeApps = Array.from(
      new Set(
        list
          .filter((x) => x.appid > 0 && x.publisherFeePercent === undefined)
          .map((x) => x.appid),
      ),
    );
    if (missingFeeApps.length === 0 || !this.wallet.currency) return;

    const controller = new AbortController();
    this.feeHydrateAbort = controller;
    const { signal } = controller;

    let changed = false;
    try {
      for (let i = 0; i < missingFeeApps.length; i += 1) {
        if (signal.aborted) return;
        const appid = missingFeeApps[i];
        const fee = await fetchMarketFeeStructure(appid, this.wallet.currency, { signal });
        if (signal.aborted) return;
        if (fee) {
          for (const item of this.listings) {
            if (item.appid === appid && item.publisherFeePercent === undefined) {
              item.publisherFeePercent = fee.publisherFeeRate;
              changed = true;
            }
          }
        }
        if (i < missingFeeApps.length - 1 && missingFeeApps.length > 3) {
          await sleepWithAbort(120, signal);
        }
      }
    } catch {
      // Aborted or non-fatal
    } finally {
      if (this.feeHydrateAbort === controller) {
        this.feeHydrateAbort = null;
      }
    }

    if (changed && !signal.aborted) {
      this.renderTable();
      this.renderSummary();
    }
  }

  private async discardPendingChange(item: MarketListingItem): Promise<void> {
    this.addLog('info', `正在撤销 [${item.displayName}] 的待确认改价请求...`);
    const res = await discardSellListingPriceChange({ listingid: item.listingid });
    if (res.ok) {
      item.hasPendingPriceChange = false;
      this.addLog('ok', `[已撤销待改价] ${item.displayName}`);
      const gk = this.listingToGroupKey.get(item.listingid);
      const group = gk ? this.groupMap.get(gk) : undefined;
      if (group) {
        this.updateGroupRowDom(group);
      } else {
        this.renderTable();
      }
    } else {
      this.addLog('err', `[撤销失败] ${item.displayName}：${res.message}`);
    }
  }

  private getFilteredGroups(): MarketListingGroup[] {
    const filtered = this.groups.filter((g) => {
      if (this.appFilter !== 'all' && String(g.appid) !== this.appFilter) {
        return false;
      }
      if (this.statusFilter !== 'all' && g.status !== this.statusFilter) {
        return false;
      }
      if (this.searchQuery) {
        const q = this.searchQuery;
        const hit =
          g.displayName.toLowerCase().includes(q) ||
          g.marketHashName.toLowerCase().includes(q) ||
          g.appName.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });

    const maxPrice = (g: MarketListingGroup) => this.getItemBuyerPerUnit(g.items[0]);
    const minPrice = (g: MarketListingGroup) =>
      this.getItemBuyerPerUnit(g.items[g.items.length - 1]);
    const latestTime = (g: MarketListingGroup) =>
      g.items.reduce((m, x) => Math.max(m, x.timeCreated), 0);
    const oldestTime = (g: MarketListingGroup) =>
      g.items.reduce((m, x) => (m === 0 ? x.timeCreated : Math.min(m, x.timeCreated)), 0);

    filtered.sort((a, b) => {
      switch (this.sortMode) {
        case 'count_desc':
          return b.items.length - a.items.length || maxPrice(b) - maxPrice(a);
        case 'time_desc':
          return latestTime(b) - latestTime(a);
        case 'time_asc':
          return oldestTime(a) - oldestTime(b);
        case 'price_desc':
          return maxPrice(b) - maxPrice(a);
        case 'price_asc':
          return minPrice(a) - minPrice(b);
        case 'name_asc':
          return a.displayName.localeCompare(b.displayName, 'zh-CN');
      }
    });

    return filtered;
  }

  private async runCheckCurrentPrices(): Promise<void> {
    if (this.task.isBusy || !this.settings) return;
    const settings = this.settings;
    const selectedGroups = this.groups.filter((g) => g.selected);
    const targetGroups = selectedGroups.length > 0 ? selectedGroups : this.getFilteredGroups();
    if (targetGroups.length === 0) {
      this.addLog('warn', '当前没有可查现价的挂单');
      return;
    }

    const byKey = new Map<string, MarketListingGroup[]>();
    for (const g of targetGroups) {
      if (!g.appid || !g.marketHashName) continue;
      const key = `${g.appid}:${g.marketHashName}`;
      const arr = byKey.get(key) || [];
      arr.push(g);
      byKey.set(key, arr);
    }
    const entries = Array.from(byKey.values());
    const needBuyOrder = this.repriceStrategy === 'highest_buy';

    this.addLog('info', `开始刷新实时现价与盘口：共 ${entries.length} 种唯一物品`);

    let okCount = 0;

    await this.task.runQueue({
      mode: 'pricing',
      items: entries,
      initialLabel: '正在刷新当前市场最低卖价与求购...',
      circuitBreakerMax429: settings.circuitBreakerMax429,
      getDelayMs: () => computeNextPriceDelayMs(settings),
      onCircuitBreakerTrip: (consecutiveCount) => ({
        progressLabel: `🛑 熔断暂停：连续 ${consecutiveCount} 次 429 限流`,
        onTripped: () => {
          this.addLog('warn', `🛑 429 熔断触发，已自动暂停查价`);
        },
      }),
      executeItem: async (groupBatch, idx, signal, setProgressLabel) => {
        const sampleGroup = groupBatch[0];
        const sample = sampleGroup.items[0];
        setProgressLabel(`查现价 (${idx + 1}/${entries.length})：${sample.displayName}`);

        try {
          const quote = await fetchMarketQuote(sample.appid, sample.marketHashName, this.wallet, {
            includeBuyOrder: needBuyOrder,
            forceRefresh: true,
            signal,
            onRateLimit: (waitMs, attempt) => {
              setProgressLabel(`查价触发 429，冷却 ${(waitMs / 1000).toFixed(1)}s (重试 ${attempt})...`);
              this.addLog('warn', `查价触发 Steam 429 限流，等待 ${(waitMs / 1000).toFixed(1)}s`);
            },
          });
          for (const g of groupBatch) {
            for (const it of g.items) {
              it.currentLowestCents = quote.lowestSellCents;
              it.currentQuote = quote;
            }
            this.updateGroupRowDom(g);
          }
          const detectedUndercut = detectPriceUndercut(quote, this.wallet, {
            maxQty: settings.antiUndercutMaxQty,
            minGapPercent: settings.antiUndercutMinGapPercent,
          });
          if (detectedUndercut && detectedUndercut.source === 'orderbook') {
            this.addLog(
              'warn',
              `[疑似压价] ${sample.displayName}：最低 ${formatCents(detectedUndercut.lowestPriceCents, this.wallet)}（仅 ${detectedUndercut.undercutQty} 件），主力档 ${formatCents(detectedUndercut.anchorPriceCents, this.wallet)}（低 ${detectedUndercut.dropPercent.toFixed(1)}%）${settings.antiUndercutSkip ? ' → 改价将自动按主力档参考' : ''}`,
            );
          }
          okCount += 1;
          return {};
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') throw err;
          this.addLog(
            'err',
            `[${sample.displayName}] 查现价失败：${err instanceof Error ? err.message : String(err)}`,
          );
          return { rateLimited: err instanceof SteamRateLimitError };
        }
      },
      onStepSettled: () => {
        this.renderSummary();
      },
      onCompleted: () => {
        this.addLog(
          'ok',
          `现价刷新完成：成功查询 ${okCount}/${entries.length} 种物品，可直接批量改价或筛选高于现价挂单`,
        );
      },
      onAborted: (done, total) => {
        this.addLog('warn', `查现价已停止（${done}/${total}）`);
      },
      onStateChange: () => {
        this.renderTaskControls();
      },
    });

    this.renderSummary();
  }

  private openRepriceConfirmModal(
    targets: Array<{ group: MarketListingGroup; items: MarketListingItem[] }>,
  ): void {
    if (this.task.isBusy || !this.settings) return;

    const totalRequested = targets.reduce((s, t) => s + t.items.length, 0);
    if (totalRequested === 0) {
      this.addLog('warn', '请先勾选至少一组要改价的挂单');
      return;
    }

    const plan: RepricePlanItem[] = [];
    let skippedIneligible = 0;
    let skippedNoPrice = 0;
    let skippedUnchanged = 0;

    for (const { group, items } of targets) {
      for (const item of items) {
        if (item.canReprice === false || item.status !== 'active') {
          skippedIneligible += 1;
          continue;
        }
        const target = this.getTargetRepricePrice(item, group.manualNewBuyerCents);
        if (!target) {
          skippedNoPrice += 1;
          continue;
        }
        const oldSeller = this.getItemSellerPerUnit(item);
        if (target.sellerReceivesCents === oldSeller) {
          skippedUnchanged += 1;
          continue;
        }
        const p = this.buildRepricePlanItem(item, group.manualNewBuyerCents);
        if (p) plan.push(p);
      }
    }

    if (plan.length === 0) {
      const reasons: string[] = [];
      if (skippedIneligible > 0) reasons.push(`${skippedIneligible} 件非出售中不可改价`);
      if (skippedNoPrice > 0) {
        reasons.push(
          this.repriceStrategy === 'highest_buy'
            ? `${skippedNoPrice} 件缺少求购价（请先点「刷新现价」）`
            : `${skippedNoPrice} 件缺少现价（请先点「刷新现价」）`,
        );
      }
      if (skippedUnchanged > 0) reasons.push(`${skippedUnchanged} 件目标价与原价一致`);
      this.addLog('warn', `没有可执行改价的挂单：${reasons.join('、') || '请检查勾选与策略'}`);
      return;
    }

    const modalHead = document.getElementById('smbl-dl-modal-head');
    const modalBody = document.getElementById('smbl-dl-modal-body');
    const confirmBtn = document.getElementById('smbl-dl-modal-confirm') as HTMLButtonElement | null;
    if (!modalHead || !modalBody || !confirmBtn) return;

    modalHead.textContent = '✏ 确认批量改价预览';
    confirmBtn.textContent = '确认开始改价';
    confirmBtn.className = 'smbl-btn smbl-btn-primary';

    const oldTotalBuyer = plan.reduce((s, x) => s + x.oldBuyerPerUnitCents * x.listing.amount, 0);
    const newTotalBuyer = plan.reduce((s, x) => s + x.target.buyerPaysCents * x.listing.amount, 0);
    const oldTotalSeller = plan.reduce((s, x) => s + x.oldSellerPerUnitCents * x.listing.amount, 0);
    const newTotalSeller = plan.reduce(
      (s, x) => s + x.target.sellerReceivesCents * x.listing.amount,
      0,
    );
    const fx = this.getEffectiveFxRate();
    const isNonCny = this.wallet.currencyCode !== 'CNY';
    const newBuyerCny = centsToCnyYuan(newTotalBuyer, fx);
    const newSellerCny = centsToCnyYuan(newTotalSeller, fx);

    const decreaseCount = plan.filter(
      (x) => x.target.sellerReceivesCents < x.oldSellerPerUnitCents,
    ).length;
    const increaseCount = plan.length - decreaseCount;

    const lowWarnPct = this.settings.lowPriceWarnPercent;
    const lowPriceWarns: Array<{ name: string; newCents: number; refCents: number; pct: number }> = [];
    if (lowWarnPct > 0) {
      for (const p of plan) {
        const marketRef = this.getGroupMarketReference([p.listing], null);
        const ref = marketRef.effectiveLowestCents || p.oldBuyerPerUnitCents;
        if (ref > 0) {
          const pct = Math.round((p.target.buyerPaysCents / ref) * 100);
          if (pct < lowWarnPct) {
            lowPriceWarns.push({
              name: p.listing.displayName,
              newCents: p.target.buyerPaysCents,
              refCents: ref,
              pct,
            });
          }
        }
      }
    }

    const skippedNotes: string[] = [];
    if (skippedIneligible > 0) skippedNotes.push(`非出售中 ${skippedIneligible} 件`);
    if (skippedNoPrice > 0) skippedNotes.push(`缺少报价 ${skippedNoPrice} 件`);
    if (skippedUnchanged > 0) skippedNotes.push(`价格无变化 ${skippedUnchanged} 件`);

    const pacingDesc = this.settings.humanMode
      ? `🛡 拟真随机 ${(this.settings.sellDelayMinMs / 1000).toFixed(1)}~${(this.settings.sellDelayMaxMs / 1000).toFixed(1)}s${
          this.settings.batchRestEvery > 0
            ? ` · 每 ${this.settings.batchRestEvery} 件休眠 ${this.settings.batchRestMinSec}~${this.settings.batchRestMaxSec}s`
            : ''
        }`
      : `固定间隔 ${this.settings.sellDelayMs}ms`;

    const previewMap = new Map<
      string,
      { appName: string; displayName: string; oldCents: number; newCents: number; count: number }
    >();
    for (const p of plan) {
      const k = `${p.listing.appid}:${p.listing.marketHashName}:${p.oldBuyerPerUnitCents}:${p.target.buyerPaysCents}`;
      const ex = previewMap.get(k);
      if (ex) ex.count += 1;
      else {
        previewMap.set(k, {
          appName: p.listing.appName,
          displayName: p.listing.displayName,
          oldCents: p.oldBuyerPerUnitCents,
          newCents: p.target.buyerPaysCents,
          count: 1,
        });
      }
    }
    const previewEntries = Array.from(previewMap.values());
    const preview = previewEntries.slice(0, 60);
    const more = previewEntries.length - preview.length;

    modalBody.innerHTML = `
      <div>即将批量改价：<strong>${plan.length}</strong> 件（策略：<strong>${escapeHtml(getRepriceStrategyLabel(this.repriceStrategy))}</strong>）</div>
      <div style="margin-top:4px;font-size:12px;">
        涨价 <strong style="color:#86efac;">${increaseCount}</strong> 件 ·
        降价 <strong style="color:#fbbf24;">${decreaseCount}</strong> 件
        ${skippedNotes.length > 0 ? ` · <span class="smbl-muted">已自动跳过：${escapeHtml(skippedNotes.join(' / '))}</span>` : ''}
      </div>
      <div style="margin-top:4px;font-size:12px;color:#86efac;">防风控节奏：${escapeHtml(pacingDesc)}</div>
      <div style="margin-top:6px;">
        标价总额：${escapeHtml(formatCents(oldTotalBuyer, this.wallet))} → <strong class="smbl-price-sell">${escapeHtml(formatCents(newTotalBuyer, this.wallet))}</strong>${isNonCny && newBuyerCny !== null ? ` <span class="smbl-muted">(≈${escapeHtml(formatCnyYuan(newBuyerCny))})</span>` : ''} ｜
        实收总额：${escapeHtml(formatCents(oldTotalSeller, this.wallet))} → <strong class="smbl-price-net">${escapeHtml(formatCents(newTotalSeller, this.wallet))}</strong>${isNonCny && newSellerCny !== null ? ` <span class="smbl-muted">(≈${escapeHtml(formatCnyYuan(newSellerCny))})</span>` : ''}
      </div>
      ${
        lowPriceWarns.length > 0
          ? `<div style="margin-top:8px;padding:7px 10px;border-radius:4px;background:rgba(239,68,68,0.16);border:1px solid #ef4444;color:#fca5a5;font-size:12px;">
              <strong>⚠ 异常低价警告：有 ${lowPriceWarns.length} 件新标价低于参考价的 ${lowWarnPct}%，请仔细核对！</strong><br/>
              ${lowPriceWarns
                .slice(0, 5)
                .map(
                  (w) =>
                    `• ${escapeHtml(w.name)}：新价 ${escapeHtml(formatCents(w.newCents, this.wallet))}（仅为参考价 ${escapeHtml(formatCents(w.refCents, this.wallet))} 的 ${w.pct}%）`,
                )
                .join('<br/>')}
            </div>`
          : ''
      }
      <div class="smbl-modal-list">
        ${preview
          .map((p) => {
            const diff = p.newCents - p.oldCents;
            const arrow =
              diff > 0
                ? `<span style="color:#86efac;">↑</span>`
                : `<span style="color:#fbbf24;">↓</span>`;
            return `
            <div class="smbl-modal-row">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">[${escapeHtml(p.appName)}] ${escapeHtml(p.displayName)}${p.count > 1 ? ` ×${p.count}` : ''}</span>
              <span class="smbl-num" style="flex-shrink:0;">
                ${escapeHtml(formatCents(p.oldCents, this.wallet))} → <strong>${escapeHtml(formatCents(p.newCents, this.wallet))}</strong> ${arrow}
              </span>
            </div>`;
          })
          .join('')}
        ${more > 0 ? `<div class="smbl-muted" style="padding-top:4px;">... 其余 ${more} 组已省略</div>` : ''}
      </div>
      <div class="smbl-muted" style="margin-top:8px;font-size:12px;">
        提示：Steam 官方规则下，<strong>调高价格通常即时生效</strong>，<strong>调低价格可能需要前往 Steam 手机令牌或邮箱确认</strong>；改价不会将物品退回库存。
      </div>
    `;

    this.pendingModalMode = 'reprice';
    this.pendingRepricePlan = plan;
    this.pendingDelistPlan = [];
    this.modalEl?.classList.add('smbl-open');
  }

  private openDelistConfirmModal(selected: MarketListingItem[]): void {
    if (this.task.isBusy || !this.settings) return;

    if (selected.length === 0) {
      this.addLog('warn', '请先勾选至少一组要下架的挂单');
      return;
    }

    const modalHead = document.getElementById('smbl-dl-modal-head');
    const modalBody = document.getElementById('smbl-dl-modal-body');
    const confirmBtn = document.getElementById('smbl-dl-modal-confirm') as HTMLButtonElement | null;
    if (!modalHead || !modalBody || !confirmBtn) return;

    modalHead.textContent = '🗑 确认批量下架预览';
    confirmBtn.textContent = '确认开始下架';
    confirmBtn.className = 'smbl-btn smbl-btn-danger';

    const totalBuyer = selected.reduce((s, x) => s + x.buyerPaysCents, 0);
    const totalSeller = selected.reduce((s, x) => s + x.sellerReceivesCents, 0);
    const fx = this.getEffectiveFxRate();
    const isNonCny = this.wallet.currencyCode !== 'CNY';
    const totalBuyerCny = centsToCnyYuan(totalBuyer, fx);
    const totalSellerCny = centsToCnyYuan(totalSeller, fx);

    const activeCnt = selected.filter((x) => x.status === 'active').length;
    const confirmCnt = selected.filter((x) => x.status === 'to_confirm').length;
    const holdCnt = selected.filter((x) => x.status === 'on_hold').length;

    const pacingDesc = this.settings.humanMode
      ? `🛡 拟真随机 ${(this.settings.sellDelayMinMs / 1000).toFixed(1)}~${(this.settings.sellDelayMaxMs / 1000).toFixed(1)}s${
          this.settings.batchRestEvery > 0
            ? ` · 每 ${this.settings.batchRestEvery} 件休眠 ${this.settings.batchRestMinSec}~${this.settings.batchRestMaxSec}s`
            : ''
        }`
      : `固定间隔 ${this.settings.sellDelayMs}ms`;

    const previewMap = new Map<
      string,
      { appName: string; displayName: string; buyerCents: number; status: MarketListingStatus; count: number }
    >();
    for (const r of selected) {
      const k = `${r.appid}:${r.status}:${r.marketHashName}:${r.buyerPaysCents}`;
      const ex = previewMap.get(k);
      if (ex) ex.count += 1;
      else {
        previewMap.set(k, {
          appName: r.appName,
          displayName: r.displayName,
          buyerCents: r.buyerPaysCents,
          status: r.status,
          count: 1,
        });
      }
    }
    const previewEntries = Array.from(previewMap.values());
    const preview = previewEntries.slice(0, 60);
    const more = previewEntries.length - preview.length;

    modalBody.innerHTML = `
      <div>即将下架：<strong>${selected.length}</strong> 件挂单（出售中 ${activeCnt} · 待确认 ${confirmCnt}${holdCnt > 0 ? ` · 暂挂 ${holdCnt}` : ''}）</div>
      <div style="margin-top:4px;font-size:12px;color:#86efac;">防风控节奏：${escapeHtml(pacingDesc)}</div>
      <div style="margin-top:6px;">
        涉及标价总额：<strong class="smbl-price-sell">${escapeHtml(formatCents(totalBuyer, this.wallet))}</strong>${isNonCny && totalBuyerCny !== null ? ` <span class="smbl-muted">(≈${escapeHtml(formatCnyYuan(totalBuyerCny))})</span>` : ''} ｜
        涉及实收总额：<strong class="smbl-price-net">${escapeHtml(formatCents(totalSeller, this.wallet))}</strong>${isNonCny && totalSellerCny !== null ? ` <span class="smbl-muted">(≈${escapeHtml(formatCnyYuan(totalSellerCny))})</span>` : ''}
      </div>
      <div class="smbl-modal-list">
        ${preview
          .map(
            (r) => `
          <div class="smbl-modal-row">
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">[${escapeHtml(r.appName)}] ${escapeHtml(r.displayName)}${r.count > 1 ? ` ×${r.count}` : ''}</span>
            <span class="smbl-num" style="flex-shrink:0;">
              标价 ${escapeHtml(formatCents(r.buyerCents, this.wallet))} (${escapeHtml(getStatusLabel(r.status))})
            </span>
          </div>`,
          )
          .join('')}
        ${more > 0 ? `<div class="smbl-muted" style="padding-top:4px;">... 其余 ${more} 组已省略</div>` : ''}
      </div>
      <div class="smbl-muted" style="margin-top:8px;font-size:12px;">
        提示：下架后物品会立即退回对应游戏库存，无需手机令牌确认。
      </div>
    `;

    this.pendingModalMode = 'delist';
    this.pendingRepricePlan = [];
    this.pendingDelistPlan = selected;
    this.modalEl?.classList.add('smbl-open');
  }

  private async executeRepricePlan(plan: RepricePlanItem[]): Promise<void> {
    if (!this.settings || plan.length === 0) return;
    const settings = this.settings;

    const modeLog = settings.humanMode
      ? `🛡 拟真模式 ${(settings.sellDelayMinMs / 1000).toFixed(1)}~${(settings.sellDelayMaxMs / 1000).toFixed(1)}s`
      : `固定间隔 ${settings.sellDelayMs}ms`;
    this.addLog('info', `开始批量改价：共 ${plan.length} 件挂单（${modeLog}）`);

    let immediateOk = 0;
    let confirmOk = 0;
    const newFailed: RepricePlanItem[] = [];

    try {
      await this.task.runQueue({
        mode: 'repricing',
        items: plan,
        initialLabel: '正在批量改价...',
        circuitBreakerMax429: settings.circuitBreakerMax429,
        getDelayMs: () => computeNextSellDelayMs(settings),
        getWaitLabel: (waitMs) =>
          settings.humanMode ? `🛡 等待下一次改价 (${(waitMs / 1000).toFixed(1)}s)...` : null,
        batchRest:
          settings.humanMode && settings.batchRestEvery > 0
            ? {
                every: settings.batchRestEvery,
                getRestMs: () => computeBatchRestMs(settings),
                onRestStart: (every, restSec) => {
                  this.addLog(
                    'info',
                    `🛡 拟真分批休眠：已改价 ${every} 件，自动休息 ${restSec}s`,
                  );
                },
                getRestTickLabel: (remSec) => `🛡 拟真分批休眠中：剩余 ${remSec}s 后继续...`,
              }
            : null,
        onCircuitBreakerTrip: (consecutiveCount) => ({
          progressLabel: `🛑 熔断暂停：连续 ${consecutiveCount} 次限流/冷却`,
          onTripped: () => {
            this.addLog(
              'warn',
              `🛑 限流熔断保护触发：改价连续遭遇 ${consecutiveCount} 次限流或冷却，已自动暂停！建议稍等后再继续`,
            );
          },
        }),
        executeItem: async (taskItem, idx, signal, setProgressLabel) => {
          const item = taskItem.listing;
          setProgressLabel(`改价中 (${idx + 1}/${plan.length})：${item.displayName}`);

          const res = await updateSellListingPrice({
            listingid: item.listingid,
            newSellerPricePerUnitCents: taskItem.target.sellerReceivesCents,
            rawCurrencyId: taskItem.rawCurrencyId,
            signal,
            onRateLimit: (waitMs, attempt) => {
              setProgressLabel(`改价触发限流，冷却 ${(waitMs / 1000).toFixed(1)}s (重试 ${attempt})...`);
              this.addLog('warn', `改价触发 Steam 429 限流，等待 ${(waitMs / 1000).toFixed(1)}s 后重试`);
            },
          });

          if (res.ok) {
            item.manualNewBuyerCents = null;

            if (res.requiresConfirmation) {
              confirmOk += 1;
              item.hasPendingPriceChange = true;
              this.addLog(
                'warn',
                `[改价待确认] ${item.displayName}：${formatCents(taskItem.oldBuyerPerUnitCents, this.wallet)} → ${formatCents(taskItem.target.buyerPaysCents, this.wallet)}（${res.confirmationMethod === 'mobile' ? '请在手机令牌确认' : '请在邮箱确认'}）`,
              );
            } else {
              immediateOk += 1;
              const finalSellerUnit = res.finalSellerPriceCents ?? taskItem.target.sellerReceivesCents;
              const updatedCalc = calculateBuyerPaysFromSellerReceives(
                finalSellerUnit,
                taskItem.publisherFeePercent,
                this.wallet,
                Boolean(settings.roundToWholeUnits),
              );
              item.hasPendingPriceChange = false;
              item.sellerPerUnitCents = updatedCalc.sellerReceivesCents;
              item.buyerPerUnitCents = updatedCalc.buyerPaysCents;
              item.sellerReceivesCents = updatedCalc.sellerReceivesCents * item.amount;
              item.feeCents = updatedCalc.totalFeeCents * item.amount;
              item.buyerPaysCents = updatedCalc.buyerPaysCents * item.amount;
              this.addLog(
                'ok',
                `[已改价] ${item.displayName}：${formatCents(taskItem.oldBuyerPerUnitCents, this.wallet)} → ${formatCents(updatedCalc.buyerPaysCents, this.wallet)}`,
              );
            }

            const gk = this.listingToGroupKey.get(item.listingid);
            const group = gk ? this.groupMap.get(gk) : undefined;
            if (group) {
              this.sortSingleGroupItems(group);
              this.updateGroupRowDom(group);
            }
            return { countForBatchRest: true };
          }

          newFailed.push(taskItem);
          this.addLog('err', `[改价失败] ${item.displayName}：${res.message}`);
          return { rateLimited: res.rateLimited };
        },
        onStepSettled: () => {
          this.renderSummary();
        },
        onCompleted: () => {
          this.addLog(
            'ok',
            `批量改价完成：即时生效 ${immediateOk} 件${confirmOk > 0 ? `，待令牌/邮箱确认 ${confirmOk} 件` : ''}，失败 ${newFailed.length} 件`,
          );
        },
        onAborted: (done, total) => {
          this.addLog('warn', `批量改价已停止（已处理 ${done}/${total}）`);
        },
        onError: (err) => {
          this.addLog('err', `批量改价异常中断：${err instanceof Error ? err.message : String(err)}`);
        },
        onStateChange: () => {
          this.renderTaskControls();
        },
      });
    } finally {
      this.failedRepriceQueue = newFailed;
      this.failedDelistQueue = [];
      this.failedTaskMode = newFailed.length > 0 ? 'repricing' : 'none';
      this.rebuildGroups();
      this.renderAll();
    }
  }

  private removeDelistedItemInPlace(listingid: string): void {
    this.listingMap.delete(listingid);
    const gk = this.listingToGroupKey.get(listingid);
    this.listingToGroupKey.delete(listingid);

    const listIdx = this.listings.findIndex((x) => x.listingid === listingid);
    if (listIdx !== -1) {
      this.listings.splice(listIdx, 1);
    }

    if (!gk) return;
    const group = this.groupMap.get(gk);
    if (!group) return;

    group.items = group.items.filter((x) => x.listingid !== listingid);
    if (group.items.length === 0) {
      this.groupMap.delete(gk);
      const gIdx = this.groups.indexOf(group);
      if (gIdx !== -1) this.groups.splice(gIdx, 1);
      this.removeGroupRowsFromDom(gk);
    } else {
      if (group.quantityToProcess > group.items.length) {
        group.quantityToProcess = group.items.length;
      }
      group.canReprice =
        group.status === 'active' && group.items.some((x) => x.canReprice !== false);
      this.updateGroupRowDom(group);
    }
  }

  private async executeDelistPlan(plan: MarketListingItem[]): Promise<void> {
    if (!this.settings || plan.length === 0) return;
    const settings = this.settings;
    const ctx = resolveSteamPageContext(true);
    const sessionId = ctx.sessionId || '';

    const modeLog = settings.humanMode
      ? `🛡 拟真模式 ${(settings.sellDelayMinMs / 1000).toFixed(1)}~${(settings.sellDelayMaxMs / 1000).toFixed(1)}s`
      : `固定间隔 ${settings.sellDelayMs}ms`;
    this.addLog('info', `开始批量下架：共 ${plan.length} 件挂单（${modeLog}）`);

    let okCount = 0;
    const newFailed: MarketListingItem[] = [];

    try {
      await this.task.runQueue({
        mode: 'delisting',
        items: plan,
        initialLabel: '正在批量下架...',
        circuitBreakerMax429: settings.circuitBreakerMax429,
        getDelayMs: () => computeNextSellDelayMs(settings),
        getWaitLabel: (waitMs) =>
          settings.humanMode ? `🛡 等待下一次下架 (${(waitMs / 1000).toFixed(1)}s)...` : null,
        batchRest:
          settings.humanMode && settings.batchRestEvery > 0
            ? {
                every: settings.batchRestEvery,
                getRestMs: () => computeBatchRestMs(settings),
                onRestStart: (every, restSec) => {
                  this.addLog(
                    'info',
                    `🛡 拟真分批休眠：已下架 ${every} 件，自动休息 ${restSec}s`,
                  );
                },
                getRestTickLabel: (remSec) => `🛡 拟真分批休眠中：剩余 ${remSec}s 后继续...`,
              }
            : null,
        onCircuitBreakerTrip: (consecutiveCount) => ({
          progressLabel: `🛑 熔断暂停：连续 ${consecutiveCount} 次限流`,
          onTripped: () => {
            this.addLog(
              'warn',
              `🛑 429 熔断保护触发：下架连续遭遇 ${consecutiveCount} 次限流，已自动暂停！建议冷却 2~5 分钟后再继续`,
            );
          },
        }),
        executeItem: async (item, idx, signal, setProgressLabel) => {
          setProgressLabel(`下架中 (${idx + 1}/${plan.length})：${item.displayName}`);

          const res = await removeMarketListing({
            sessionId,
            listingid: item.listingid,
            signal,
            onRateLimit: (waitMs, attempt) => {
              setProgressLabel(`下架触发限流，冷却 ${(waitMs / 1000).toFixed(1)}s (重试 ${attempt})...`);
              this.addLog('warn', `下架触发 Steam 429 限流，等待 ${(waitMs / 1000).toFixed(1)}s 后重试`);
            },
          });

          if (res.ok) {
            okCount += 1;
            this.addLog(
              'ok',
              `[已下架] ${item.displayName} | 原标价 ${formatCents(item.buyerPaysCents, this.wallet)}`,
            );
            this.removeDelistedItemInPlace(item.listingid);
            document.getElementById(`mylisting_${item.listingid}`)?.remove();
            return { countForBatchRest: true };
          }

          newFailed.push(item);
          this.addLog('err', `[下架失败] ${item.displayName}：${res.message}`);
          return { rateLimited: res.rateLimited };
        },
        onStepSettled: () => {
          this.renderHeaderCountBadge();
          this.renderSummary();
        },
        onCompleted: () => {
          this.addLog('ok', `批量下架完成：成功 ${okCount} 件，失败 ${newFailed.length} 件`);
        },
        onAborted: (done, total) => {
          this.addLog('warn', `批量下架已停止（已处理 ${done}/${total}）`);
        },
        onError: (err) => {
          this.addLog('err', `批量下架异常中断：${err instanceof Error ? err.message : String(err)}`);
        },
        onStateChange: () => {
          this.renderTaskControls();
        },
      });
    } finally {
      this.failedDelistQueue = newFailed;
      this.failedRepriceQueue = [];
      this.failedTaskMode = newFailed.length > 0 ? 'delisting' : 'none';
      this.rebuildGroups();
      this.renderAll();
    }
  }

  private addLog(level: LogLevel, text: string): void {
    this.logger.add(level, text);
  }

  private syncRepriceControls(): void {
    const sel = document.getElementById('smbl-dl-reprice-strategy') as HTMLSelectElement | null;
    const offsetWrap = document.getElementById('smbl-dl-rp-offset-wrap');
    const percentWrap = document.getElementById('smbl-dl-rp-percent-wrap');
    const fixedWrap = document.getElementById('smbl-dl-rp-fixed-wrap');
    const offsetInput = document.getElementById('smbl-dl-rp-offset') as HTMLInputElement | null;
    const percentInput = document.getElementById('smbl-dl-rp-percent') as HTMLInputElement | null;
    const fixedInput = document.getElementById('smbl-dl-rp-fixed') as HTMLInputElement | null;

    const strategy = this.repriceStrategy;
    if (sel) sel.value = strategy;
    if (offsetWrap) {
      offsetWrap.style.display = strategy === 'offset_current' ? 'inline-flex' : 'none';
    }
    if (percentWrap) {
      percentWrap.style.display = strategy === 'percent_current' ? 'inline-flex' : 'none';
    }
    if (fixedWrap) {
      fixedWrap.style.display =
        strategy === 'fixed_buyer' || strategy === 'fixed_seller' ? 'inline-flex' : 'none';
    }
    if (offsetInput) {
      offsetInput.step = this.wallet.zeroDecimal ? '1' : '0.01';
      offsetInput.value = this.wallet.zeroDecimal
        ? String(Math.round(this.repriceOffsetCents / 100))
        : (this.repriceOffsetCents / 100).toFixed(2);
    }
    if (percentInput) percentInput.value = String(this.repricePercent);
    if (fixedInput) {
      fixedInput.step =
        this.wallet.zeroDecimal || this.settings?.roundToWholeUnits ? '1' : '0.01';
      fixedInput.value = centsToInputValue(this.repriceFixedCents, this.wallet);
    }
  }

  private syncSettingsControls(): void {
    if (!this.settings) return;
    const humanCb = document.getElementById('smbl-dl-opt-human') as HTMLInputElement | null;
    const humanDesc = document.getElementById('smbl-dl-human-desc');
    const fixedWrap = document.getElementById('smbl-dl-fixed-wrap');
    const delayInput = document.getElementById('smbl-dl-opt-delay') as HTMLInputElement | null;
    const wholeCb = document.getElementById('smbl-dl-opt-whole') as HTMLInputElement | null;
    const antiUndercutCb = document.getElementById('smbl-dl-opt-anti-undercut') as HTMLInputElement | null;
    const undercutQtyInput = document.getElementById('smbl-dl-opt-undercut-qty') as HTMLInputElement | null;
    const undercutGapInput = document.getElementById('smbl-dl-opt-undercut-gap') as HTMLInputElement | null;

    if (humanCb) humanCb.checked = this.settings.humanMode;
    if (wholeCb) wholeCb.checked = this.settings.roundToWholeUnits;
    if (antiUndercutCb) antiUndercutCb.checked = this.settings.antiUndercutSkip;
    if (undercutQtyInput) undercutQtyInput.value = String(this.settings.antiUndercutMaxQty);
    if (undercutGapInput) undercutGapInput.value = String(this.settings.antiUndercutMinGapPercent);
    if (fixedWrap) fixedWrap.style.display = this.settings.humanMode ? 'none' : 'inline-flex';
    if (delayInput) delayInput.value = String(this.settings.sellDelayMs);
    if (humanDesc) {
      humanDesc.textContent = this.settings.humanMode
        ? `随机 ${(this.settings.sellDelayMinMs / 1000).toFixed(1)}~${(this.settings.sellDelayMaxMs / 1000).toFixed(1)}s${this.settings.batchRestEvery > 0 ? ` · 每 ${this.settings.batchRestEvery} 件休眠 ${this.settings.batchRestMinSec}~${this.settings.batchRestMaxSec}s` : ''}`
        : '';
    }
  }

  private renderWalletAndFx(): void {
    const walletEl = document.getElementById('smbl-dl-wallet-badge');
    if (walletEl) {
      walletEl.textContent = `钱包 ${this.wallet.country} (${this.wallet.currencyCode} ${this.wallet.currencySymbol.trim()})`;
    }
    const fxEl = document.getElementById('smbl-dl-fx-badge');
    if (fxEl) {
      if (this.wallet.currencyCode === 'CNY') {
        fxEl.style.display = 'none';
      } else {
        fxEl.style.display = 'inline-flex';
        const rate = this.getEffectiveFxRate();
        fxEl.textContent = rate
          ? `💱 1 ${this.wallet.currencyCode} = ¥${rate.toFixed(4)}`
          : `💱 汇率未加载`;
      }
    }
  }

  private renderAppFilterOptions(): void {
    const appSelect = document.getElementById('smbl-dl-app') as HTMLSelectElement | null;
    if (!appSelect) return;
    const appMap = new Map<string, { name: string; count: number }>();
    for (const item of this.listings) {
      const k = String(item.appid);
      const existing = appMap.get(k);
      if (existing) {
        existing.count += 1;
      } else {
        appMap.set(k, { name: item.appName, count: 1 });
      }
    }
    const prev = this.appFilter;
    appSelect.innerHTML = [
      `<option value="all">全部游戏 (${this.listings.length})</option>`,
      ...Array.from(appMap.entries()).map(
        ([id, info]) =>
          `<option value="${escapeHtml(id)}">${escapeHtml(info.name)} (${info.count})</option>`,
      ),
    ].join('');
    appSelect.value = appMap.has(prev) ? prev : 'all';
    this.appFilter = appSelect.value;
  }

  private renderHeaderCountBadge(): void {
    const badge = document.getElementById('smbl-dl-count-badge');
    if (badge && !this.isLoadingListings) {
      const activeCnt = this.listings.filter((x) => x.status === 'active').length;
      const confirmCnt = this.listings.filter((x) => x.status === 'to_confirm').length;
      badge.textContent = `${this.groups.length} 组 / ${this.listings.length} 件（在售 ${activeCnt}${confirmCnt > 0 ? ` · 待确认 ${confirmCnt}` : ''}）`;
    }
  }

  private buildGroupRowHtml(group: MarketListingGroup): string {
    const busy = this.task.isBusy;
    const fx = this.getEffectiveFxRate();
    const isNonCny = this.wallet.currencyCode !== 'CNY';
    const inputStep = this.wallet.zeroDecimal || this.settings?.roundToWholeUnits ? '1' : '0.01';

    const items = group.items;
    const sample = items[0];
    const lowestInGroup = items[items.length - 1];
    const hiBuyer = this.getItemBuyerPerUnit(sample);
    const loBuyer = this.getItemBuyerPerUnit(lowestInGroup);
    const hiSeller = this.getItemSellerPerUnit(sample);
    const loSeller = this.getItemSellerPerUnit(lowestInGroup);
    const hasPriceSpread = hiBuyer !== loBuyer;

    const statusCls =
      group.status === 'active'
        ? 'smbl-badge-ok'
        : group.status === 'to_confirm'
          ? 'smbl-badge-warn'
          : 'smbl-badge-danger';

    const pendingChangeCnt = items.filter((x) => x.hasPendingPriceChange).length;
    const marketRef = this.getGroupMarketReference(items, group.manualNewBuyerCents);
    const currentLowest = marketRef.rawLowestCents;
    const compareLowest = marketRef.effectiveLowestCents;
    const sampleQuote = marketRef.sampleQuote;
    const highestBuy = sampleQuote?.highestBuyCents ?? null;
    const undercut = marketRef.undercut;
    const undercutSkipped = marketRef.undercutSkipped;
    const depthTooltip = sampleQuote ? formatSellDepthTooltip(sampleQuote, this.wallet, undercut) : '';
    const overpricedCnt =
      compareLowest !== null
        ? items.filter((x) => this.getItemBuyerPerUnit(x) > compareLowest).length
        : 0;

    const badges: string[] = [
      `<span class="smbl-badge">${escapeHtml(group.appName)}</span>`,
      `<span class="smbl-badge ${statusCls}">${escapeHtml(getStatusLabel(group.status))}</span>`,
    ];
    if (items.length > 1) {
      badges.push(`<span class="smbl-badge" style="color:#93e2ff;">共 ${items.length} 件</span>`);
    }
    if (pendingChangeCnt > 0) {
      badges.push(
        `<span class="smbl-badge smbl-badge-warn" title="已有待令牌/邮箱确认的新价格">待改价确认${pendingChangeCnt > 1 ? ` ×${pendingChangeCnt}` : ''}</span>`,
      );
    }
    if (undercut && undercut.source === 'orderbook') {
      const ucLabel = undercutSkipped
        ? `🛡 已避压价(前${undercut.undercutQty}件)`
        : `⚠ 疑似压价(前${undercut.undercutQty}件)`;
      badges.push(
        `<span class="smbl-badge ${undercutSkipped ? 'smbl-badge-ok' : 'smbl-badge-warn'}" title="${escapeHtml(depthTooltip)}">${escapeHtml(ucLabel)}</span>`,
      );
    }

    const buySubHtml =
      highestBuy !== null
        ? `<div class="smbl-cny-sub" style="color:#fbbf24;">求购 ${escapeHtml(formatCents(highestBuy, this.wallet))}</div>`
        : '';

    let currentPriceHtml = '<span class="smbl-muted">--</span>';
    if (currentLowest !== null && compareLowest !== null) {
      const diff = hiBuyer - compareLowest;
      const pct = compareLowest > 0 ? Math.round((diff / compareLowest) * 100) : 0;
      const anchorSub =
        undercut && undercut.source === 'orderbook'
          ? `<div class="smbl-anchor-sub${undercutSkipped ? ' smbl-anchor-active' : ''}">主力 ${escapeHtml(formatCents(undercut.anchorPriceCents, this.wallet))}</div>`
          : '';
      if (overpricedCnt > 0) {
        badges.push(
          `<span class="smbl-badge smbl-badge-warn">高于现价${items.length > 1 ? ` ${overpricedCnt}/${items.length}件` : ` +${pct}%`}</span>`,
        );
        currentPriceHtml = `<div class="smbl-price-sell${undercutSkipped ? ' smbl-price-struck' : ''}" title="${escapeHtml(depthTooltip)}">${escapeHtml(formatCents(currentLowest, this.wallet))}</div>${anchorSub || `<div class="smbl-anchor-sub">高出 ${escapeHtml(formatCents(diff, this.wallet))}</div>`}${buySubHtml}`;
      } else {
        currentPriceHtml = `<div class="smbl-price-net${undercutSkipped ? ' smbl-price-struck' : ''}" title="${escapeHtml(depthTooltip)}">${escapeHtml(formatCents(currentLowest, this.wallet))}</div>${anchorSub || `<div class="smbl-cny-sub">已处低位</div>`}${buySubHtml}`;
      }
    } else if (highestBuy !== null) {
      currentPriceHtml = `<div class="smbl-muted">--</div>${buySubHtml}`;
    }

    const buyerCny = centsToCnyYuan(hiBuyer, fx);
    const origPriceHtml = hasPriceSpread
      ? `<div class="smbl-price-sell">${escapeHtml(formatCents(loBuyer, this.wallet))} ~ ${escapeHtml(formatCents(hiBuyer, this.wallet))}</div>
         <div class="smbl-cny-sub">实收 ${escapeHtml(formatCents(loSeller, this.wallet))}~${escapeHtml(formatCents(hiSeller, this.wallet))}</div>`
      : `<div class="smbl-price-sell">${escapeHtml(formatCents(hiBuyer, this.wallet))}</div>
         <div class="smbl-cny-sub">实收 ${escapeHtml(formatCents(hiSeller, this.wallet))}${isNonCny && buyerCny !== null ? ` · ≈${escapeHtml(formatCnyYuan(buyerCny))}` : ''}</div>`;

    const slice = items.slice(0, group.quantityToProcess);
    const sampleTarget = group.canReprice
      ? this.getTargetRepricePrice(sample, group.manualNewBuyerCents)
      : null;
    const actionableCount = group.canReprice
      ? slice.filter((it) => this.buildRepricePlanItem(it, group.manualNewBuyerCents) !== null).length
      : 0;
    const isManual = group.manualNewBuyerCents !== null;
    const inputVal = isManual
      ? centsToInputValue(group.manualNewBuyerCents, this.wallet)
      : sampleTarget
        ? centsToInputValue(sampleTarget.buyerPaysCents, this.wallet)
        : '';
    const hasFeeSnapGap = Boolean(
      isManual && sampleTarget && group.manualNewBuyerCents !== sampleTarget.buyerPaysCents,
    );

    let targetCellHtml = `<span class="smbl-muted" style="font-size:11px;">不可改价</span>`;
    if (group.canReprice) {
      let subLine = `<div class="smbl-cny-sub">请先刷新现价或手填</div>`;
      if (sampleTarget) {
        const buyerDiff = sampleTarget.buyerPaysCents - hiBuyer;
        const targetCny = centsToCnyYuan(sampleTarget.buyerPaysCents, fx);
        if (actionableCount === 0) {
          subLine = `<div class="smbl-cny-sub">与原价相同（将跳过）</div>`;
        } else {
          const pctDiff = hiBuyer > 0 ? ((buyerDiff / hiBuyer) * 100).toFixed(1) : '0.0';
          const deltaBadge =
            buyerDiff > 0
              ? `<span style="color:#86efac;">↑+${pctDiff}%</span>`
              : `<span style="color:#fbbf24;">↓${pctDiff}%</span>`;
          subLine = `<div class="smbl-cny-sub">实收 ${escapeHtml(formatCents(sampleTarget.sellerReceivesCents, this.wallet))} ${deltaBadge}${isNonCny && targetCny !== null ? ` · ≈${escapeHtml(formatCnyYuan(targetCny))}` : ''}</div>`;
        }
      }

      targetCellHtml = `
        <div style="display:flex;align-items:center;justify-content:flex-end;gap:3px;">
          <input type="number" step="${inputStep}" min="0" class="smbl-price-input${isManual ? ' smbl-manual' : ''}" value="${escapeHtml(inputVal)}" placeholder="目标价" ${busy ? 'disabled' : ''} />
          ${
            isManual
              ? `<button type="button" class="smbl-btn smbl-btn-ghost" data-reset-manual-group="${escapeHtml(group.groupKey)}" title="恢复策略价" style="padding:2px 4px;font-size:11px;">↺</button>`
              : ''
          }
        </div>
        ${
          hasFeeSnapGap && sampleTarget
            ? `<div class="smbl-fee-snap-hint" title="Steam 手续费最小单位取整后买家实际支付金额">实际标价 ${escapeHtml(formatCents(sampleTarget.buyerPaysCents, this.wallet))}</div>`
            : ''
        }
        ${subLine}
        ${
          items.length === 1 && sample.hasPendingPriceChange
            ? `<div style="margin-top:2px;"><button type="button" class="smbl-btn smbl-btn-ghost" data-discard-reprice="${escapeHtml(sample.listingid)}" style="padding:1px 5px;font-size:10.5px;color:#fbbf24;" ${busy ? 'disabled' : ''}>撤销待改价</button></div>`
            : ''
        }
      `;
    }

    const expandBtnHtml =
      items.length > 1
        ? `<button type="button" class="smbl-expand-btn${group.expanded ? ' smbl-expanded' : ''}" data-toggle-group="${escapeHtml(group.groupKey)}" title="${group.expanded ? '收起单条挂单明细' : `展开全部 ${items.length} 条挂单明细`}">${group.expanded ? '▼' : '▶'}</button>`
        : '';

    const subRowsHtml =
      group.expanded && items.length > 1
        ? items
            .map((it, idx) => {
              const included = idx < group.quantityToProcess;
              const itBuyer = this.getItemBuyerPerUnit(it);
              const itSeller = this.getItemSellerPerUnit(it);
              const itTarget = this.getTargetRepricePrice(it, group.manualNewBuyerCents);
              const canSubReprice = Boolean(
                this.buildRepricePlanItem(it, group.manualNewBuyerCents),
              );
              const timeText =
                it.timeCreated > 0 ? formatHistoryDateTime(it.timeCreated * 1000) : '--';
              return `
                <tr class="smbl-sub-row ${included ? 'smbl-sub-included' : 'smbl-sub-excluded'}" data-sub-group-key="${escapeHtml(group.groupKey)}" data-listing-id="${escapeHtml(it.listingid)}">
                  <td style="text-align:center;color:${included ? '#66c0f4' : '#6b7f92'};">#${idx + 1}</td>
                  <td>
                    <div style="padding-left:28px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                      <span class="smbl-muted">挂单 ${escapeHtml(it.listingid.slice(-8))}</span>
                      <span class="smbl-muted">· ${escapeHtml(timeText)}</span>
                      <span class="smbl-badge ${included ? 'smbl-badge-ok' : ''}" style="font-size:10px;">${included ? '本次将处理' : '超出所选个数'}</span>
                      ${
                        it.hasPendingPriceChange
                          ? `<span class="smbl-badge smbl-badge-warn" style="font-size:10px;">待改价确认</span>
                             <button type="button" class="smbl-btn smbl-btn-ghost" data-discard-reprice="${escapeHtml(it.listingid)}" style="padding:1px 5px;font-size:10px;color:#fbbf24;" ${busy ? 'disabled' : ''}>撤销</button>`
                          : ''
                      }
                    </div>
                  </td>
                  <td class="smbl-num smbl-muted">1 件</td>
                  <td class="smbl-num">
                    <div>${escapeHtml(formatCents(itBuyer, this.wallet))}</div>
                    <div class="smbl-cny-sub">实收 ${escapeHtml(formatCents(itSeller, this.wallet))}</div>
                  </td>
                  <td class="smbl-num smbl-muted">${currentLowest !== null ? escapeHtml(formatCents(currentLowest, this.wallet)) : '--'}</td>
                  <td class="smbl-num">
                    ${
                      itTarget
                        ? `<div>${escapeHtml(formatCents(itTarget.buyerPaysCents, this.wallet))}</div><div class="smbl-cny-sub">实收 ${escapeHtml(formatCents(itTarget.sellerReceivesCents, this.wallet))}</div>`
                        : '<span class="smbl-muted">--</span>'
                    }
                  </td>
                  <td style="text-align:center;white-space:nowrap;">
                    <button type="button" class="smbl-btn smbl-btn-primary" data-reprice-one="${escapeHtml(it.listingid)}" style="padding:2px 6px;font-size:11px;margin-right:3px;" ${busy || !canSubReprice ? 'disabled' : ''}>改</button>
                    <button type="button" class="smbl-btn smbl-btn-danger" data-delist-one="${escapeHtml(it.listingid)}" style="padding:2px 6px;font-size:11px;" ${busy ? 'disabled' : ''}>下</button>
                  </td>
                </tr>
              `;
            })
            .join('')
        : '';

    return `
      <tr data-group-key="${escapeHtml(group.groupKey)}" class="${group.selected ? 'smbl-row-selected' : ''}">
        <td style="text-align:center;">
          <input type="checkbox" class="smbl-row-check" ${group.selected ? 'checked' : ''} ${busy ? 'disabled' : ''} />
        </td>
        <td>
          <div class="smbl-item-cell">
            ${expandBtnHtml}
            ${group.iconUrl ? `<img class="smbl-item-icon" src="${escapeHtml(group.iconUrl)}" alt="" loading="lazy" />` : ''}
            <div class="smbl-item-meta">
              <div class="smbl-item-name" style="color:${escapeHtml(group.nameColor)};" title="${escapeHtml(group.marketHashName)}">
                ${escapeHtml(group.displayName)}
              </div>
              <div class="smbl-item-sub">${badges.join('')}</div>
            </div>
          </div>
        </td>
        <td class="smbl-num" style="overflow:visible;text-overflow:clip;">
          <div class="smbl-qty-wrap">
            <input type="number" class="smbl-qty-input" min="1" max="${items.length}" value="${group.quantityToProcess}" ${busy || items.length <= 1 ? 'disabled' : ''} />
            <span class="smbl-muted">/ ${items.length}</span>
          </div>
        </td>
        <td class="smbl-num">${origPriceHtml}</td>
        <td class="smbl-num">${currentPriceHtml}</td>
        <td class="smbl-num">${targetCellHtml}</td>
        <td style="text-align:center;white-space:nowrap;">
          <button type="button" class="smbl-btn smbl-btn-primary" data-reprice-group="${escapeHtml(group.groupKey)}" style="padding:3px 7px;margin-right:4px;" ${busy || actionableCount === 0 ? 'disabled' : ''}>改价</button>
          <button type="button" class="smbl-btn smbl-btn-danger" data-delist-group="${escapeHtml(group.groupKey)}" style="padding:3px 7px;" ${busy ? 'disabled' : ''}>下架</button>
        </td>
      </tr>
      ${subRowsHtml}
    `;
  }

  private findGroupDomRows(tbody: HTMLElement, groupKey: string): HTMLTableRowElement[] {
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(groupKey)
        : groupKey.replace(/(["\\])/g, '\\$1');
    return Array.from(
      tbody.querySelectorAll<HTMLTableRowElement>(
        `tr[data-group-key="${escaped}"], tr[data-sub-group-key="${escaped}"]`,
      ),
    );
  }

  private removeGroupRowsFromDom(groupKey: string): void {
    const tbody = document.getElementById('smbl-dl-tbody');
    if (!tbody) return;
    const rows = this.findGroupDomRows(tbody, groupKey);
    for (const r of rows) r.remove();
    if (this.groups.length === 0) {
      this.renderTable();
    }
  }

  private updateGroupRowDom(group: MarketListingGroup): void {
    const tbody = document.getElementById('smbl-dl-tbody');
    if (!tbody) return;
    const existingRows = this.findGroupDomRows(tbody, group.groupKey);
    if (existingRows.length === 0) return;

    let focusRestoreSelector: string | null = null;
    const activeEl = document.activeElement as HTMLElement | null;
    if (activeEl && existingRows.some((row) => row.contains(activeEl))) {
      if (activeEl.classList.contains('smbl-price-input')) focusRestoreSelector = '.smbl-price-input';
      else if (activeEl.classList.contains('smbl-qty-input')) focusRestoreSelector = '.smbl-qty-input';
      else if (activeEl.classList.contains('smbl-row-check')) focusRestoreSelector = '.smbl-row-check';
    }

    const tpl = document.createElement('template');
    tpl.innerHTML = this.buildGroupRowHtml(group).trim();
    const newMainRow = tpl.content.firstElementChild as HTMLElement | null;

    const anchor = existingRows[0];
    anchor.before(tpl.content);
    for (const r of existingRows) {
      r.remove();
    }

    if (focusRestoreSelector && newMainRow) {
      newMainRow.querySelector<HTMLElement>(focusRestoreSelector)?.focus();
    }
  }

  private renderTable(): void {
    this.renderHeaderCountBadge();

    const tbody = document.getElementById('smbl-dl-tbody');
    if (!tbody) return;

    const visible = this.getFilteredGroups();
    if (visible.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="7" class="smbl-empty">
            ${
              this.isLoadingListings
                ? '正在加载你的 Steam 市场出售挂单，请稍候...'
                : this.listings.length === 0
                  ? '当前没有出售中的挂单。'
                  : '没有匹配当前筛选条件的挂单。'
            }
          </td>
        </tr>
      `;
      return;
    }

    const displaySlice = visible.slice(0, this.tableDisplayLimit);
    const hiddenCount = visible.length - displaySlice.length;

    tbody.innerHTML =
      displaySlice.map((g) => this.buildGroupRowHtml(g)).join('') +
      (hiddenCount > 0
        ? `<tr>
            <td colspan="7" class="smbl-empty" style="padding:12px;">
              当前已展示 ${displaySlice.length} / ${visible.length} 组挂单（“全选 / 刷新现价”会自动覆盖全部 ${visible.length} 组）
              <button type="button" class="smbl-btn" data-load-more-delist="page" style="margin-left:8px;">加载更多 (+${TABLE_PAGE_SIZE} 组)</button>
              <button type="button" class="smbl-btn smbl-btn-ghost" data-load-more-delist="all" style="margin-left:4px;">显示全部</button>
            </td>
          </tr>`
        : '');
  }

  private renderSummary(): void {
    const el = document.getElementById('smbl-dl-summary');
    if (!el) return;

    const selectedTargets = this.getSelectedGroupTargets();
    const selectedFlat = this.getSelectedListingsFlat();
    const totalBuyer = selectedFlat.reduce((s, x) => s + x.buyerPaysCents, 0);
    const fx = this.getEffectiveFxRate();
    const isNonCny = this.wallet.currencyCode !== 'CNY';

    const repriceReady: RepricePlanItem[] = [];
    for (const { group, items } of selectedTargets) {
      for (const it of items) {
        const p = this.buildRepricePlanItem(it, group.manualNewBuyerCents);
        if (p) repriceReady.push(p);
      }
    }

    const newTotalBuyer = repriceReady.reduce(
      (s, x) => s + x.target.buyerPaysCents * x.listing.amount,
      0,
    );
    const oldRepriceBuyer = repriceReady.reduce(
      (s, x) => s + x.oldBuyerPerUnitCents * x.listing.amount,
      0,
    );
    const buyerCny = centsToCnyYuan(totalBuyer, fx);
    const newBuyerCny = centsToCnyYuan(newTotalBuyer, fx);

    el.innerHTML = `
      <span>总挂单 <strong>${this.groups.length}</strong> 组 / <strong>${this.listings.length}</strong> 件</span>
      <span>已选 <strong>${selectedTargets.length}</strong> 组 / <strong>${selectedFlat.length}</strong> 件</span>
      <span>原标价 <strong class="smbl-price-sell">${escapeHtml(formatCents(totalBuyer, this.wallet))}</strong>${isNonCny && buyerCny !== null ? ` <span class="smbl-muted">(≈${escapeHtml(formatCnyYuan(buyerCny))})</span>` : ''}</span>
      <span>可改价 <strong>${repriceReady.length}</strong> 件${
        repriceReady.length > 0
          ? `（${escapeHtml(formatCents(oldRepriceBuyer, this.wallet))} → <strong class="smbl-price-net">${escapeHtml(formatCents(newTotalBuyer, this.wallet))}</strong>${isNonCny && newBuyerCny !== null ? ` ≈${escapeHtml(formatCnyYuan(newBuyerCny))}` : ''}）`
          : ''
      }</span>
    `;
  }

  private renderTaskControls(): void {
    const busy = this.task.isBusy;
    const pauseBtn = document.getElementById('smbl-dl-pause-btn') as HTMLButtonElement | null;
    const skipRestBtn = document.getElementById('smbl-dl-skip-rest') as HTMLButtonElement | null;
    const stopBtn = document.getElementById('smbl-dl-stop-btn') as HTMLButtonElement | null;
    const repriceBtn = document.getElementById('smbl-dl-reprice-btn') as HTMLButtonElement | null;
    const startBtn = document.getElementById('smbl-dl-start-btn') as HTMLButtonElement | null;
    const reloadBtn = document.getElementById('smbl-dl-reload-btn') as HTMLButtonElement | null;
    const checkBtn = document.getElementById('smbl-dl-check-price') as HTMLButtonElement | null;
    const retryBtn = document.getElementById('smbl-dl-retry-btn') as HTMLButtonElement | null;

    if (pauseBtn) {
      pauseBtn.style.display = busy ? 'inline-flex' : 'none';
      pauseBtn.textContent = this.task.isPaused ? '▶ 继续' : '⏸ 暂停';
    }
    if (skipRestBtn) skipRestBtn.style.display = busy && this.task.isResting ? 'inline-flex' : 'none';
    if (stopBtn) stopBtn.style.display = busy ? 'inline-flex' : 'none';
    if (repriceBtn) repriceBtn.disabled = busy || this.isLoadingListings;
    if (startBtn) startBtn.disabled = busy || this.isLoadingListings;
    if (reloadBtn) reloadBtn.disabled = busy || this.isLoadingListings;
    if (checkBtn) checkBtn.disabled = busy || this.isLoadingListings;
    if (retryBtn) {
      const failCount =
        this.failedTaskMode === 'repricing'
          ? this.failedRepriceQueue.length
          : this.failedDelistQueue.length;
      const failLabel = this.failedTaskMode === 'repricing' ? '重试改价失败' : '重试下架失败';
      retryBtn.style.display = !busy && failCount > 0 ? 'inline-flex' : 'none';
      retryBtn.textContent = `🔁 ${failLabel} (${failCount})`;
    }
    this.task.renderProgress();
  }

  private renderAll(): void {
    this.syncSettingsControls();
    this.syncRepriceControls();
    this.renderWalletAndFx();
    this.renderAppFilterOptions();
    this.renderTable();
    this.renderSummary();
    this.logger.renderAll();
    this.renderTaskControls();
  }
}
