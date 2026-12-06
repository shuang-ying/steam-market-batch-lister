import { fetchDailyExchangeRateToCny } from './exchange-rate';
import { formatHistoryDateTime } from './history';
import { resolveSteamPageContext } from './inventory';
import {
  fetchAllMyMarketListings,
  fetchMarketQuote,
  fetchMarketUserBillingInfo,
  parseListingsFromResultsHtml,
  removeMarketListing,
  sleepCountdownWithSkip,
  sleepWithAbort,
  SteamRateLimitError,
} from './market-api';
import {
  computeBatchRestMs,
  computeNextPriceDelayMs,
  computeNextSellDelayMs,
} from './pacing';
import {
  centsToCnyYuan,
  createWalletFeeConfig,
  formatCents,
  formatCnyYuan,
} from './pricing';
import { loadSettings, saveSettings } from './settings';
import { PLUGIN_STYLES } from './styles';
import type {
  ExchangeRateInfo,
  MarketListingItem,
  MarketListingStatus,
  PluginSettings,
  WalletFeeConfig,
} from './types';

interface LogEntry {
  time: string;
  level: 'info' | 'ok' | 'warn' | 'err';
  text: string;
}

type SortMode = 'time_desc' | 'time_asc' | 'price_desc' | 'price_asc' | 'name_asc';

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function nowTimeStr(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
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
  private wallet: WalletFeeConfig = createWalletFeeConfig(null);
  private fxRate: ExchangeRateInfo | null = null;
  private listings: MarketListingItem[] = [];
  private failedQueue: MarketListingItem[] = [];
  private logs: LogEntry[] = [];

  private searchQuery = '';
  private appFilter = 'all';
  private statusFilter: 'all' | MarketListingStatus = 'all';
  private sortMode: SortMode = 'time_desc';

  private isLoadingListings = false;
  private isRunningTask: 'none' | 'pricing' | 'delisting' = 'none';
  private isPaused = false;
  private isResting = false;
  private skipCurrentRest = false;
  private abortController: AbortController | null = null;
  private progressCurrent = 0;
  private progressTotal = 0;
  private progressLabel = '';

  private backdropEl: HTMLDivElement | null = null;
  private modalEl: HTMLDivElement | null = null;
  private mounted = false;

  public async mount(): Promise<void> {
    if (this.mounted) return;
    this.mounted = true;

    this.injectStyles();
    const ctx = resolveSteamPageContext();
    this.wallet = createWalletFeeConfig(ctx.walletInfo);
    this.settings = await loadSettings();

    this.mountTriggerButtons();
    this.createPanelDom();
  }

  private injectStyles(): void {
    if (document.getElementById('smbl-styles')) return;
    const style = document.createElement('style');
    style.id = 'smbl-styles';
    style.textContent = PLUGIN_STYLES;
    document.head.appendChild(style);
  }

  private mountTriggerButtons(): void {
    // 1. Always-available floating button on Steam Market page
    if (!document.getElementById('smbl-delist-fab')) {
      const fab = document.createElement('button');
      fab.id = 'smbl-delist-fab';
      fab.type = 'button';
      fab.className = 'smbl-fab';
      fab.textContent = '⚡ 市场批量下架';
      fab.addEventListener('click', () => this.openPanel());
      document.body.appendChild(fab);
    }

    // 2. Inline button inside "我的出售挂单" / "/market/activelistings" header (also survives React SPA route transitions)
    const findHeadingTarget = (): { el: Element; mode: 'append' | 'after' } | null => {
      const direct =
        document.querySelector('#myListings .my_listing_section .market_section_header') ||
        document.querySelector('#tabContentsMyListings .my_listing_section h3') ||
        document.querySelector('#tabContentsMyActiveMarketListingsTable .market_listing_table_header') ||
        document.querySelector('#myListings h3') ||
        document.querySelector('.market_tab_well_tabs');
      if (direct) return { el: direct, mode: 'append' };

      // On /market home, mount right beside the "我当前的出售挂单（N）" link to /market/activelistings
      const activeLink = document.querySelector('a[href="/market/activelistings"], a[href$="/market/activelistings"]');
      if (activeLink && activeLink.parentElement) {
        return { el: activeLink.parentElement, mode: 'append' };
      }

      // Support Steam's 2026 /market/activelistings React SSR headings
      const headings = document.querySelectorAll('h1, h2, h3, [role="heading"]');
      for (let i = 0; i < headings.length; i += 1) {
        const el = headings[i];
        const txt = el.textContent?.trim() || '';
        if (/我当前的出售挂单|我的上架物品|我的出售挂单|My active listings|Active listings|My sell listings/i.test(txt)) {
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
      btn.textContent = '⚡ 批量下架挂单';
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

    const scheduleTryMount = () => {
      if (tryMountInline()) return;
      let tries = 0;
      const timer = window.setInterval(() => {
        tries += 1;
        if (tryMountInline() || tries >= 25) {
          window.clearInterval(timer);
        }
      }, 400);
    };

    scheduleTryMount();

    // Re-mount inline trigger when Steam's React SPA navigates between /market and /market/activelistings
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

    let observerDebounce = 0;
    const observer = new MutationObserver(() => {
      if (document.getElementById('smbl-delist-inline-btn')?.isConnected) return;
      if (observerDebounce) return;
      observerDebounce = window.setTimeout(() => {
        observerDebounce = 0;
        tryMountInline();
      }, 500);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  private createPanelDom(): void {
    const backdrop = document.createElement('div');
    backdrop.className = 'smbl-backdrop';
    backdrop.id = 'smbl-delist-backdrop';
    backdrop.innerHTML = `
      <div class="smbl-panel" role="dialog" aria-label="Steam 市场批量下架助手">
        <div class="smbl-header">
          <div class="smbl-title-wrap">
            <h2 class="smbl-title">⚡ Steam 市场批量下架助手</h2>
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
            <option value="time_desc">按挂单时间（最新）</option>
            <option value="time_asc">按挂单时间（最早）</option>
            <option value="price_desc">按标价（从高到低）</option>
            <option value="price_asc">按标价（从低到高）</option>
            <option value="name_asc">按物品名称排序</option>
          </select>

          <button type="button" class="smbl-btn" id="smbl-dl-sel-all">全选</button>
          <button type="button" class="smbl-btn" id="smbl-dl-sel-inv">反选</button>
          <button type="button" class="smbl-btn" id="smbl-dl-sel-none">清空</button>

          <button type="button" class="smbl-btn smbl-btn-primary" id="smbl-dl-check-price" title="查询当前市场最低卖价，标出高于现价的滞销挂单">📊 查现价对比</button>
          <button type="button" class="smbl-btn" id="smbl-dl-sel-overpriced" title="一键勾选所有标价高于当前市场最低卖价的滞销挂单">仅选高于现价</button>
        </div>

        <div class="smbl-settings-row">
          <label class="smbl-check-label" title="模拟真实玩家节奏：随机延迟 + 分批休眠 + 连续 429 自动熔断">
            <input type="checkbox" id="smbl-dl-opt-human" />
            <strong style="color:#86efac;">🛡 拟真防风控</strong>
          </label>
          <span id="smbl-dl-human-desc" style="color:#8fb4d4;"></span>
          <label class="smbl-check-label" id="smbl-dl-fixed-wrap">
            下架间隔(ms):
            <input type="number" min="500" max="10000" step="100" class="smbl-mini-input" id="smbl-dl-opt-delay" />
          </label>
          <span class="smbl-muted" style="margin-left:auto;">提示：频繁大量下架后立即重挂容易触发 Steam 限流，建议保持拟真节奏分批操作。</span>
        </div>

        <div class="smbl-body">
          <div class="smbl-table-wrap">
            <table class="smbl-table">
              <thead>
                <tr>
                  <th style="width: 34px; text-align: center;">选</th>
                  <th>挂单物品</th>
                  <th style="width: 132px;">挂单时间</th>
                  <th style="width: 102px;">买家付(标价)</th>
                  <th style="width: 102px;">预计实收</th>
                  <th style="width: 104px;">当前最低价</th>
                  <th style="width: 60px; text-align: center;">操作</th>
                </tr>
              </thead>
              <tbody id="smbl-dl-tbody"></tbody>
            </table>
          </div>
          <aside class="smbl-log-pane">
            <div class="smbl-log-header">
              <span>下架日志</span>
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
            <button type="button" class="smbl-btn smbl-btn-danger" id="smbl-dl-start-btn">🗑 确认批量下架</button>
          </div>
        </div>
      </div>
    `;

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop && this.isRunningTask === 'none') {
        this.closePanel();
      }
    });

    const modal = document.createElement('div');
    modal.className = 'smbl-modal-overlay';
    modal.id = 'smbl-delist-confirm-modal';
    modal.innerHTML = `
      <div class="smbl-modal" role="alertdialog" aria-label="确认批量下架">
        <div class="smbl-modal-head">确认批量下架预览</div>
        <div class="smbl-modal-body" id="smbl-dl-modal-body"></div>
        <div class="smbl-modal-foot">
          <button type="button" class="smbl-btn" id="smbl-dl-modal-cancel">取消</button>
          <button type="button" class="smbl-btn smbl-btn-danger" id="smbl-dl-modal-confirm">确认开始下架</button>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);
    document.body.appendChild(modal);
    this.backdropEl = backdrop;
    this.modalEl = modal;

    this.bindEvents();
    this.syncSettingsControls();
    this.renderWalletAndFx();
    this.renderAll();
  }

  private bindEvents(): void {
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

    $<HTMLButtonElement>('smbl-dl-close-btn').addEventListener('click', () => this.closePanel());
    $<HTMLButtonElement>('smbl-dl-reload-btn').addEventListener('click', () => {
      void this.loadAllListings();
    });

    $<HTMLInputElement>('smbl-dl-search').addEventListener('input', (e) => {
      this.searchQuery = (e.target as HTMLInputElement).value.trim().toLowerCase();
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLSelectElement>('smbl-dl-app').addEventListener('change', (e) => {
      this.appFilter = (e.target as HTMLSelectElement).value;
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLSelectElement>('smbl-dl-status').addEventListener('change', (e) => {
      this.statusFilter = (e.target as HTMLSelectElement).value as 'all' | MarketListingStatus;
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLSelectElement>('smbl-dl-sort').addEventListener('change', (e) => {
      this.sortMode = (e.target as HTMLSelectElement).value as SortMode;
      this.renderTable();
    });

    $<HTMLButtonElement>('smbl-dl-sel-all').addEventListener('click', () => {
      for (const item of this.getFilteredListings()) item.selected = true;
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLButtonElement>('smbl-dl-sel-inv').addEventListener('click', () => {
      for (const item of this.getFilteredListings()) item.selected = !item.selected;
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLButtonElement>('smbl-dl-sel-none').addEventListener('click', () => {
      for (const item of this.listings) item.selected = false;
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLButtonElement>('smbl-dl-check-price').addEventListener('click', () => {
      void this.runCheckCurrentPrices();
    });

    $<HTMLButtonElement>('smbl-dl-sel-overpriced').addEventListener('click', () => {
      const visible = this.getFilteredListings();
      let pricedCount = 0;
      let hitCount = 0;
      for (const item of visible) {
        if (item.currentLowestCents !== null) {
          pricedCount += 1;
          if (item.buyerPaysCents > item.currentLowestCents) {
            item.selected = true;
            hitCount += 1;
          } else {
            item.selected = false;
          }
        } else {
          item.selected = false;
        }
      }
      if (pricedCount === 0) {
        this.addLog('warn', '尚未查询现价，请先点击「📊 查现价对比」后再筛选高于现价的挂单');
      } else {
        this.addLog('info', `已选中 ${hitCount} 件高于当前市场最低卖价的滞销挂单`);
      }
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLInputElement>('smbl-dl-opt-human').addEventListener('change', (e) => {
      if (!this.settings) return;
      this.settings.humanMode = (e.target as HTMLInputElement).checked;
      void saveSettings(this.settings);
      this.syncSettingsControls();
    });

    $<HTMLInputElement>('smbl-dl-opt-delay').addEventListener('change', (e) => {
      if (!this.settings) return;
      const ms = Math.max(500, Math.min(10000, parseInt((e.target as HTMLInputElement).value, 10) || 1200));
      this.settings.sellDelayMs = ms;
      (e.target as HTMLInputElement).value = String(ms);
      void saveSettings(this.settings);
    });

    $<HTMLButtonElement>('smbl-dl-clear-log').addEventListener('click', () => {
      this.logs = [];
      this.renderLogs();
    });

    $<HTMLButtonElement>('smbl-dl-skip-rest').addEventListener('click', () => {
      if (this.isResting) {
        this.skipCurrentRest = true;
        this.addLog('info', '已手动跳过本次休眠，继续下架...');
      }
    });

    $<HTMLButtonElement>('smbl-dl-pause-btn').addEventListener('click', () => {
      this.isPaused = !this.isPaused;
      this.addLog('warn', this.isPaused ? '任务已暂停，点击“继续”恢复' : '任务已继续');
      this.renderTaskControls();
    });

    $<HTMLButtonElement>('smbl-dl-stop-btn').addEventListener('click', () => {
      this.abortController?.abort();
      this.isPaused = false;
      this.addLog('warn', '正在停止当前任务...');
    });

    $<HTMLButtonElement>('smbl-dl-start-btn').addEventListener('click', () => {
      this.openDelistConfirmModal();
    });

    $<HTMLButtonElement>('smbl-dl-retry-btn').addEventListener('click', () => {
      if (this.failedQueue.length === 0 || this.isRunningTask !== 'none') return;
      const retryList = [...this.failedQueue];
      this.failedQueue = [];
      void this.executeDelistPlan(retryList);
    });

    $<HTMLButtonElement>('smbl-dl-modal-cancel').addEventListener('click', () => {
      this.modalEl?.classList.remove('smbl-open');
    });

    $<HTMLButtonElement>('smbl-dl-modal-confirm').addEventListener('click', () => {
      this.modalEl?.classList.remove('smbl-open');
      const selected = this.listings.filter((x) => x.selected);
      if (selected.length > 0) {
        void this.executeDelistPlan(selected);
      }
    });

    // Delegated table checkbox & single-row delist button
    const tbody = $<HTMLTableSectionElement>('smbl-dl-tbody');
    tbody.addEventListener('change', (e) => {
      const target = e.target as HTMLInputElement;
      if (!target.classList.contains('smbl-row-check')) return;
      const tr = target.closest<HTMLTableRowElement>('tr[data-listing-id]');
      if (!tr) return;
      const item = this.listings.find((x) => x.listingid === tr.dataset.listingId);
      if (!item) return;
      item.selected = target.checked;
      tr.classList.toggle('smbl-row-selected', item.selected);
      this.renderSummary();
    });

    tbody.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-delist-one]');
      if (!btn || this.isRunningTask !== 'none') return;
      const id = btn.dataset.delistOne;
      const item = this.listings.find((x) => x.listingid === id);
      if (!item) return;
      void this.executeDelistPlan([item]);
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
    if (!this.wallet.walletDetected) {
      const billing = await fetchMarketUserBillingInfo();
      const wi = billing?.wallet_info;
      const currency = wi?.wallet_currency ?? wi?.currency;
      if (currency && currency > 0) {
        this.wallet = createWalletFeeConfig({
          wallet_currency: currency,
          wallet_country: wi?.wallet_country || wi?.country || this.wallet.country,
          wallet_fee_percent: wi?.wallet_fee_percent,
          wallet_publisher_fee_percent_default: wi?.wallet_publisher_fee_percent_default,
          wallet_fee_minimum: wi?.wallet_fee_minimum,
          wallet_fee_base: wi?.wallet_fee_base,
        });
        this.renderWalletAndFx();
        this.renderTable();
        this.renderSummary();
      }
    }
    await this.loadFxRate();
  }

  public closePanel(): void {
    if (this.isRunningTask !== 'none') {
      const ok = window.confirm('当前仍有批量任务正在运行，确定要停止并关闭面板吗？');
      if (!ok) return;
      this.abortController?.abort();
    }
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

  public async loadAllListings(): Promise<void> {
    if (this.isLoadingListings || this.isRunningTask !== 'none') return;
    this.isLoadingListings = true;
    this.failedQueue = [];
    this.renderTaskControls();

    const badge = document.getElementById('smbl-dl-count-badge');
    if (badge) badge.textContent = '正在加载全部挂单...';
    this.addLog('info', '正在拉取你的全部 Steam 市场出售挂单...');

    try {
      let list = await fetchAllMyMarketListings({
        onProgress: (loaded, total) => {
          if (badge) {
            badge.textContent = total > 0 ? `加载中 ${loaded}/${total}...` : `已加载 ${loaded} 件...`;
          }
        },
        onRateLimit: (waitMs, attempt) => {
          this.addLog('warn', `加载挂单触发 429 限流，第 ${attempt} 次等待 ${(waitMs / 1000).toFixed(1)}s...`);
        },
        onDebug: (msg) => {
          this.addLog('warn', `调试信息：${msg}`);
        },
      });

      // Fallback: if API endpoints returned 0 items, try parsing rendered listing rows from current page DOM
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

      // On Steam's 2026 SSR market pages where legacy g_rgWalletInfo is absent, infer wallet currency from listings
      if (!this.wallet.walletDetected) {
        const detectedCurrency = list.find((x) => x.currencyId && x.currencyId > 0)?.currencyId;
        if (detectedCurrency) {
          this.wallet = createWalletFeeConfig({
            wallet_currency: detectedCurrency,
            wallet_country: this.wallet.country,
          });
          this.renderWalletAndFx();
          void this.loadFxRate();
        }
      }

      const activeCnt = list.filter((x) => x.status === 'active').length;
      const confirmCnt = list.filter((x) => x.status === 'to_confirm').length;
      const holdCnt = list.filter((x) => x.status === 'on_hold').length;
      const prePricedCnt = list.filter((x) => x.currentLowestCents !== null).length;
      this.addLog(
        'ok',
        `挂单加载完成：共 ${list.length} 件（出售中 ${activeCnt} · 待确认 ${confirmCnt}${holdCnt > 0 ? ` · 暂挂 ${holdCnt}` : ''}${prePricedCnt > 0 ? ` · 已带现价 ${prePricedCnt} 件` : ''}）`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.addLog('err', `加载挂单失败：${msg}`);
    } finally {
      this.isLoadingListings = false;
      this.renderAll();
    }
  }

  private getFilteredListings(): MarketListingItem[] {
    const filtered = this.listings.filter((item) => {
      if (this.appFilter !== 'all' && String(item.appid) !== this.appFilter) {
        return false;
      }
      if (this.statusFilter !== 'all' && item.status !== this.statusFilter) {
        return false;
      }
      if (this.searchQuery) {
        const q = this.searchQuery;
        const hit =
          item.displayName.toLowerCase().includes(q) ||
          item.marketHashName.toLowerCase().includes(q) ||
          item.appName.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      switch (this.sortMode) {
        case 'time_desc':
          return b.timeCreated - a.timeCreated;
        case 'time_asc':
          return a.timeCreated - b.timeCreated;
        case 'price_desc':
          return b.buyerPaysCents - a.buyerPaysCents;
        case 'price_asc':
          return a.buyerPaysCents - b.buyerPaysCents;
        case 'name_asc':
          return a.displayName.localeCompare(b.displayName, 'zh-CN');
      }
    });

    return filtered;
  }

  private async waitIfPaused(signal: AbortSignal): Promise<void> {
    while (this.isPaused) {
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      await sleepWithAbort(200, signal);
    }
  }

  private async runCheckCurrentPrices(): Promise<void> {
    if (this.isRunningTask !== 'none' || !this.settings) return;
    const selected = this.listings.filter((x) => x.selected);
    const targets = selected.length > 0 ? selected : this.getFilteredListings();
    if (targets.length === 0) {
      this.addLog('warn', '当前没有可查现价的挂单');
      return;
    }

    const byKey = new Map<string, MarketListingItem[]>();
    for (const item of targets) {
      if (!item.appid || !item.marketHashName) continue;
      const key = `${item.appid}:${item.marketHashName}`;
      const arr = byKey.get(key) || [];
      arr.push(item);
      byKey.set(key, arr);
    }
    const entries = Array.from(byKey.values());

    this.isRunningTask = 'pricing';
    this.isPaused = false;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    this.progressCurrent = 0;
    this.progressTotal = entries.length;
    this.progressLabel = '正在查询当前市场最低卖价...';
    this.renderTaskControls();

    this.addLog('info', `开始查现价对比：共 ${entries.length} 种唯一物品`);

    let okCount = 0;
    let consecutive429 = 0;
    const max429 = this.settings.circuitBreakerMax429;

    try {
      for (let i = 0; i < entries.length; i += 1) {
        await this.waitIfPaused(signal);
        const batch = entries[i];
        const sample = batch[0];
        this.progressLabel = `查现价 (${i + 1}/${entries.length})：${sample.displayName}`;
        this.renderProgress();

        try {
          const quote = await fetchMarketQuote(sample.appid, sample.marketHashName, this.wallet, {
            includeBuyOrder: false,
            forceRefresh: true,
            signal,
            onRateLimit: (waitMs, attempt) => {
              this.progressLabel = `查价触发 429，冷却 ${(waitMs / 1000).toFixed(1)}s (重试 ${attempt})...`;
              this.renderProgress();
              this.addLog('warn', `查价触发 Steam 429 限流，等待 ${(waitMs / 1000).toFixed(1)}s`);
            },
          });
          for (const it of batch) {
            it.currentLowestCents = quote.lowestSellCents;
          }
          okCount += 1;
          consecutive429 = 0;
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') throw err;
          this.addLog('err', `[${sample.displayName}] 查现价失败：${err instanceof Error ? err.message : String(err)}`);
          if (err instanceof SteamRateLimitError) {
            consecutive429 += 1;
            if (max429 > 0 && consecutive429 >= max429 && i < entries.length - 1) {
              this.isPaused = true;
              this.progressLabel = `🛑 熔断暂停：连续 ${consecutive429} 次 429 限流`;
              this.addLog('warn', `🛑 429 熔断触发，已自动暂停查价`);
              this.renderTaskControls();
              consecutive429 = 0;
            }
          }
        }

        this.progressCurrent = i + 1;
        this.renderTable();
        this.renderProgress();

        if (i < entries.length - 1) {
          await sleepWithAbort(computeNextPriceDelayMs(this.settings), signal);
        }
      }
      this.addLog('ok', `现价对比完成：成功查询 ${okCount}/${entries.length} 种物品，可点击「仅选高于现价」筛选滞销单`);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        this.addLog('warn', `查现价已停止（${this.progressCurrent}/${this.progressTotal}）`);
      }
    } finally {
      this.isRunningTask = 'none';
      this.isPaused = false;
      this.abortController = null;
      this.renderAll();
    }
  }

  private openDelistConfirmModal(): void {
    if (this.isRunningTask !== 'none' || !this.settings) return;

    const selected = this.listings.filter((x) => x.selected);
    if (selected.length === 0) {
      this.addLog('warn', '请先勾选至少一件要下架的挂单');
      return;
    }

    const modalBody = document.getElementById('smbl-dl-modal-body');
    if (!modalBody) return;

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

    const preview = selected.slice(0, 60);
    const more = selected.length - preview.length;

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
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">[${escapeHtml(r.appName)}] ${escapeHtml(r.displayName)}</span>
            <span class="smbl-num" style="flex-shrink:0;">
              标价 ${escapeHtml(formatCents(r.buyerPaysCents, this.wallet))} (${escapeHtml(getStatusLabel(r.status))})
            </span>
          </div>`,
          )
          .join('')}
        ${more > 0 ? `<div class="smbl-muted" style="padding-top:4px;">... 其余 ${more} 件已省略</div>` : ''}
      </div>
      <div class="smbl-muted" style="margin-top:8px;font-size:12px;">
        提示：下架后物品会立即退回对应游戏库存，无需手机令牌确认。
      </div>
    `;

    this.modalEl?.classList.add('smbl-open');
  }

  private async executeDelistPlan(plan: MarketListingItem[]): Promise<void> {
    if (!this.settings || plan.length === 0) return;
    const ctx = resolveSteamPageContext(true);
    const sessionId = ctx.sessionId || '';

    this.isRunningTask = 'delisting';
    this.isPaused = false;
    this.isResting = false;
    this.skipCurrentRest = false;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    this.progressCurrent = 0;
    this.progressTotal = plan.length;
    this.progressLabel = '正在批量下架...';
    this.renderTaskControls();

    const modeLog = this.settings.humanMode
      ? `🛡 拟真模式 ${(this.settings.sellDelayMinMs / 1000).toFixed(1)}~${(this.settings.sellDelayMaxMs / 1000).toFixed(1)}s`
      : `固定间隔 ${this.settings.sellDelayMs}ms`;
    this.addLog('info', `开始批量下架：共 ${plan.length} 件挂单（${modeLog}）`);

    let okCount = 0;
    let consecutive429 = 0;
    let batchSinceRest = 0;
    const max429 = this.settings.circuitBreakerMax429;
    const newFailed: MarketListingItem[] = [];

    try {
      for (let i = 0; i < plan.length; i += 1) {
        await this.waitIfPaused(signal);
        const item = plan[i];
        this.progressLabel = `下架中 (${i + 1}/${plan.length})：${item.displayName}`;
        this.renderProgress();

        const res = await removeMarketListing({
          sessionId,
          listingid: item.listingid,
          signal,
          onRateLimit: (waitMs, attempt) => {
            this.progressLabel = `下架触发限流，冷却 ${(waitMs / 1000).toFixed(1)}s (重试 ${attempt})...`;
            this.renderProgress();
            this.addLog('warn', `下架触发 Steam 429 限流，等待 ${(waitMs / 1000).toFixed(1)}s 后重试`);
          },
        });

        if (res.ok) {
          okCount += 1;
          consecutive429 = 0;
          batchSinceRest += 1;
          this.addLog(
            'ok',
            `[已下架] ${item.displayName} | 原标价 ${formatCents(item.buyerPaysCents, this.wallet)}`,
          );
          this.listings = this.listings.filter((x) => x.listingid !== item.listingid);
          // Also remove matching row from Steam's background Market page DOM if currently rendered
          document.getElementById(`mylisting_${item.listingid}`)?.remove();
        } else {
          newFailed.push(item);
          this.addLog('err', `[下架失败] ${item.displayName}：${res.message}`);
          if (res.rateLimited) {
            consecutive429 += 1;
            if (max429 > 0 && consecutive429 >= max429 && i < plan.length - 1) {
              this.isPaused = true;
              this.progressLabel = `🛑 熔断暂停：连续 ${consecutive429} 次限流`;
              this.addLog(
                'warn',
                `🛑 429 熔断保护触发：下架连续遭遇 ${consecutive429} 次限流，已自动暂停！建议冷却 2~5 分钟后再继续`,
              );
              this.renderTaskControls();
              consecutive429 = 0;
            }
          }
        }

        this.progressCurrent = i + 1;
        this.renderTable();
        this.renderSummary();
        this.renderProgress();

        if (i < plan.length - 1) {
          if (
            this.settings.humanMode &&
            this.settings.batchRestEvery > 0 &&
            batchSinceRest >= this.settings.batchRestEvery &&
            !this.isPaused
          ) {
            batchSinceRest = 0;
            const restMs = computeBatchRestMs(this.settings);
            const restSec = Math.round(restMs / 1000);
            this.isResting = true;
            this.skipCurrentRest = false;
            this.addLog('info', `🛡 拟真分批休眠：已下架 ${this.settings.batchRestEvery} 件，自动休息 ${restSec}s`);
            this.renderTaskControls();
            try {
              await sleepCountdownWithSkip(restMs, {
                signal,
                shouldSkip: () => this.skipCurrentRest,
                onTick: (remSec) => {
                  this.progressLabel = `🛡 拟真分批休眠中：剩余 ${remSec}s 后继续...`;
                  this.renderProgress();
                },
              });
            } finally {
              this.isResting = false;
              this.skipCurrentRest = false;
              this.renderTaskControls();
            }
          } else {
            const waitMs = computeNextSellDelayMs(this.settings);
            if (this.settings.humanMode) {
              this.progressLabel = `🛡 等待下一次下架 (${(waitMs / 1000).toFixed(1)}s)...`;
              this.renderProgress();
            }
            await sleepWithAbort(waitMs, signal);
          }
        }
      }

      this.addLog('ok', `批量下架完成：成功 ${okCount} 件，失败 ${newFailed.length} 件`);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        this.addLog('warn', `批量下架已停止（已处理 ${this.progressCurrent}/${this.progressTotal}）`);
      } else {
        this.addLog('err', `批量下架异常中断：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      this.failedQueue = newFailed;
      this.isRunningTask = 'none';
      this.isPaused = false;
      this.isResting = false;
      this.skipCurrentRest = false;
      this.abortController = null;
      this.renderAll();
    }
  }

  private addLog(level: LogEntry['level'], text: string): void {
    this.logs.push({ time: nowTimeStr(), level, text });
    if (this.logs.length > 300) {
      this.logs.splice(0, this.logs.length - 300);
    }
    this.renderLogs();
  }

  private syncSettingsControls(): void {
    if (!this.settings) return;
    const humanCb = document.getElementById('smbl-dl-opt-human') as HTMLInputElement | null;
    const humanDesc = document.getElementById('smbl-dl-human-desc');
    const fixedWrap = document.getElementById('smbl-dl-fixed-wrap');
    const delayInput = document.getElementById('smbl-dl-opt-delay') as HTMLInputElement | null;

    if (humanCb) humanCb.checked = this.settings.humanMode;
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

  private renderTable(): void {
    const badge = document.getElementById('smbl-dl-count-badge');
    if (badge && !this.isLoadingListings) {
      const activeCnt = this.listings.filter((x) => x.status === 'active').length;
      const confirmCnt = this.listings.filter((x) => x.status === 'to_confirm').length;
      badge.textContent = `出售中 ${activeCnt} · 待确认 ${confirmCnt}`;
    }

    const tbody = document.getElementById('smbl-dl-tbody');
    if (!tbody) return;

    const visible = this.getFilteredListings();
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

    const busy = this.isRunningTask !== 'none';
    const fx = this.getEffectiveFxRate();
    const isNonCny = this.wallet.currencyCode !== 'CNY';

    tbody.innerHTML = visible
      .map((item) => {
        const buyerCny = centsToCnyYuan(item.buyerPaysCents, fx);
        const sellerCny = centsToCnyYuan(item.sellerReceivesCents, fx);
        const statusCls =
          item.status === 'active'
            ? 'smbl-badge-ok'
            : item.status === 'to_confirm'
              ? 'smbl-badge-warn'
              : 'smbl-badge-danger';

        const badges: string[] = [
          `<span class="smbl-badge">${escapeHtml(item.appName)}</span>`,
          `<span class="smbl-badge ${statusCls}">${escapeHtml(getStatusLabel(item.status))}</span>`,
        ];

        let currentPriceHtml = '<span class="smbl-muted">--</span>';
        if (item.currentLowestCents !== null) {
          const diff = item.buyerPaysCents - item.currentLowestCents;
          const pct = item.currentLowestCents > 0 ? Math.round((diff / item.currentLowestCents) * 100) : 0;
          if (diff > 0) {
            badges.push(`<span class="smbl-badge smbl-badge-warn">高于现价 +${pct}%</span>`);
            currentPriceHtml = `<div class="smbl-price-sell">${escapeHtml(formatCents(item.currentLowestCents, this.wallet))}</div><div class="smbl-anchor-sub">高出 ${escapeHtml(formatCents(diff, this.wallet))}</div>`;
          } else {
            currentPriceHtml = `<div class="smbl-price-net">${escapeHtml(formatCents(item.currentLowestCents, this.wallet))}</div><div class="smbl-cny-sub">已处于低位</div>`;
          }
        }

        const timeText =
          item.timeCreated > 0 ? formatHistoryDateTime(item.timeCreated * 1000) : '--';

        return `
          <tr data-listing-id="${escapeHtml(item.listingid)}" class="${item.selected ? 'smbl-row-selected' : ''}">
            <td style="text-align:center;">
              <input type="checkbox" class="smbl-row-check" ${item.selected ? 'checked' : ''} ${busy ? 'disabled' : ''} />
            </td>
            <td>
              <div class="smbl-item-cell">
                ${item.iconUrl ? `<img class="smbl-item-icon" src="${escapeHtml(item.iconUrl)}" alt="" loading="lazy" />` : ''}
                <div class="smbl-item-meta">
                  <div class="smbl-item-name" style="color:${escapeHtml(item.nameColor)};" title="${escapeHtml(`${item.marketHashName} (#${item.listingid})`)}">
                    ${escapeHtml(item.displayName)}
                  </div>
                  <div class="smbl-item-sub">${badges.join('')}</div>
                </div>
              </div>
            </td>
            <td class="smbl-num" style="font-size:11.5px;color:#9bb2c5;">${escapeHtml(timeText)}</td>
            <td class="smbl-num">
              <div class="smbl-price-sell">${escapeHtml(formatCents(item.buyerPaysCents, this.wallet))}</div>
              ${isNonCny && buyerCny !== null ? `<div class="smbl-cny-sub">≈ ${escapeHtml(formatCnyYuan(buyerCny))}</div>` : ''}
            </td>
            <td class="smbl-num">
              <div class="smbl-price-net">${escapeHtml(formatCents(item.sellerReceivesCents, this.wallet))}</div>
              ${isNonCny && sellerCny !== null ? `<div class="smbl-cny-sub">≈ ${escapeHtml(formatCnyYuan(sellerCny))}</div>` : ''}
            </td>
            <td class="smbl-num">${currentPriceHtml}</td>
            <td style="text-align:center;">
              <button type="button" class="smbl-btn smbl-btn-danger" data-delist-one="${escapeHtml(item.listingid)}" style="padding:3px 7px;" ${busy ? 'disabled' : ''}>下架</button>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  private renderSummary(): void {
    const el = document.getElementById('smbl-dl-summary');
    if (!el) return;

    const selected = this.listings.filter((x) => x.selected);
    const totalBuyer = selected.reduce((s, x) => s + x.buyerPaysCents, 0);
    const totalSeller = selected.reduce((s, x) => s + x.sellerReceivesCents, 0);
    const fx = this.getEffectiveFxRate();
    const isNonCny = this.wallet.currencyCode !== 'CNY';
    const buyerCny = centsToCnyYuan(totalBuyer, fx);
    const sellerCny = centsToCnyYuan(totalSeller, fx);

    el.innerHTML = `
      <span>总挂单 <strong>${this.listings.length}</strong> 件</span>
      <span>已选下架 <strong>${selected.length}</strong> 件</span>
      <span>涉及标价 <strong class="smbl-price-sell">${escapeHtml(formatCents(totalBuyer, this.wallet))}</strong>${isNonCny && buyerCny !== null ? ` <span class="smbl-muted">(≈${escapeHtml(formatCnyYuan(buyerCny))})</span>` : ''}</span>
      <span>涉及实收 <strong class="smbl-price-net">${escapeHtml(formatCents(totalSeller, this.wallet))}</strong>${isNonCny && sellerCny !== null ? ` <span class="smbl-muted">(≈${escapeHtml(formatCnyYuan(sellerCny))})</span>` : ''}</span>
    `;
  }

  private renderLogs(): void {
    const el = document.getElementById('smbl-dl-log-list');
    if (!el) return;
    el.innerHTML = this.logs
      .map(
        (l) =>
          `<div class="smbl-log-item smbl-log-${l.level}">[${l.time}] ${escapeHtml(l.text)}</div>`,
      )
      .join('');
    el.scrollTop = el.scrollHeight;
  }

  private renderProgress(): void {
    const wrap = document.getElementById('smbl-dl-progress-wrap');
    const label = document.getElementById('smbl-dl-progress-label');
    const count = document.getElementById('smbl-dl-progress-count');
    const fill = document.getElementById('smbl-dl-progress-fill');
    if (!wrap || !label || !count || !fill) return;

    const visible = this.isRunningTask !== 'none';
    wrap.classList.toggle('smbl-visible', visible);
    if (!visible) return;

    const pct = this.progressTotal > 0 ? Math.min(100, (this.progressCurrent / this.progressTotal) * 100) : 0;
    label.textContent = this.isPaused ? `已暂停 — ${this.progressLabel}` : this.progressLabel;
    count.textContent = `${this.progressCurrent} / ${this.progressTotal}`;
    fill.style.width = `${pct.toFixed(1)}%`;
  }

  private renderTaskControls(): void {
    const busy = this.isRunningTask !== 'none';
    const pauseBtn = document.getElementById('smbl-dl-pause-btn') as HTMLButtonElement | null;
    const skipRestBtn = document.getElementById('smbl-dl-skip-rest') as HTMLButtonElement | null;
    const stopBtn = document.getElementById('smbl-dl-stop-btn') as HTMLButtonElement | null;
    const startBtn = document.getElementById('smbl-dl-start-btn') as HTMLButtonElement | null;
    const reloadBtn = document.getElementById('smbl-dl-reload-btn') as HTMLButtonElement | null;
    const checkBtn = document.getElementById('smbl-dl-check-price') as HTMLButtonElement | null;
    const retryBtn = document.getElementById('smbl-dl-retry-btn') as HTMLButtonElement | null;

    if (pauseBtn) {
      pauseBtn.style.display = busy ? 'inline-flex' : 'none';
      pauseBtn.textContent = this.isPaused ? '▶ 继续' : '⏸ 暂停';
    }
    if (skipRestBtn) skipRestBtn.style.display = busy && this.isResting ? 'inline-flex' : 'none';
    if (stopBtn) stopBtn.style.display = busy ? 'inline-flex' : 'none';
    if (startBtn) startBtn.disabled = busy || this.isLoadingListings;
    if (reloadBtn) reloadBtn.disabled = busy || this.isLoadingListings;
    if (checkBtn) checkBtn.disabled = busy || this.isLoadingListings;
    if (retryBtn) {
      retryBtn.style.display = !busy && this.failedQueue.length > 0 ? 'inline-flex' : 'none';
      retryBtn.textContent = `🔁 重试失败项 (${this.failedQueue.length})`;
    }
    this.renderProgress();
  }

  private renderAll(): void {
    this.syncSettingsControls();
    this.renderWalletAndFx();
    this.renderAppFilterOptions();
    this.renderTable();
    this.renderSummary();
    this.renderLogs();
    this.renderTaskControls();
  }
}
