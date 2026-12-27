import { debounce, escapeHtml, injectPluginStyles } from './dom-utils';
import {
  fetchDailyExchangeRateToCny,
  getSavedCostPriceCny,
  saveCostPriceCny,
} from './exchange-rate';
import {
  createHistoryRecord,
  filterTombstonedRecords,
  getHistoryStoragePath,
  loadListingHistory,
  loadListingHistorySync,
  saveListingHistory,
} from './history';
import { ListingHistoryView } from './history-view';
import {
  getActiveAppIdFromPage,
  getAvailableGameTabs,
  getGroupTotalUnits,
  groupInventoryAssets,
  loadActiveSteamInventory,
  resolveSteamPageContext,
  switchInventoryTab,
  type DetectedGameTab,
} from './inventory';
import { LogPanelController, type LogLevel } from './log-panel';
import {
  clearMemoryQuoteCache,
  fetchMarketQuote,
  getCachedMarketQuote,
  listItemOnMarket,
  SteamRateLimitError,
} from './market-api';
import {
  buildSteamMultisellUrl,
  checkAbnormalLowPrice,
  computeBatchRestMs,
  computeNextPriceDelayMs,
  computeNextSellDelayMs,
} from './pacing';
import {
  calculateBalanceRatio,
  centsToCnyYuan,
  centsToInputValue,
  createWalletFeeConfig,
  detectPriceUndercut,
  formatCents,
  formatCnyYuan,
  formatSellDepthTooltip,
  getBalanceRatioClass,
  getMinimumBuyerPriceCents,
  getStrategyLabel,
  inputValueToCents,
  isHighValueListing,
  resolveStrategyPrice,
  signedInputValueToCents,
  type CustomPriceOptions,
} from './pricing';
import { loadSettings, loadSettingsSync, saveSettings } from './settings';
import { BatchTaskController } from './task-runner';
import type {
  CalculatedListingPrice,
  CustomPriceMode,
  ExchangeRateInfo,
  ItemGroup,
  ListingHistoryRecord,
  PluginSettings,
  PricingStrategy,
  WalletFeeConfig,
} from './types';

type ListerTaskMode = 'pricing' | 'selling';
type ListerSortMode =
  | 'default'
  | 'price_desc'
  | 'price_asc'
  | 'total_desc'
  | 'ratio_asc'
  | 'spread_desc'
  | 'name_asc';
type ListerQuickFilter = 'all' | 'commodity' | 'priced' | 'modified' | 'with_cost';

const TABLE_PAGE_SIZE = 300;

interface FailedSellItem {
  groupKey: string;
  appid: number;
  appName: string;
  contextid: string;
  assetid: string;
  amount: number;
  marketHashName: string;
  displayName: string;
  buyerPaysCents: number;
  sellerReceivesCents: number;
  costPriceCny: number | null;
  strategy: PricingStrategy;
  strategyLabel: string;
}

export class BatchListerUI {
  private settings: PluginSettings | null = null;
  private settingsMutatedByUser = false;
  private wallet: WalletFeeConfig = createWalletFeeConfig(null);
  private fxRate: ExchangeRateInfo | null = null;
  private isLoadingFx = false;

  private groups: ItemGroup[] = [];
  private groupMap = new Map<string, ItemGroup>();
  private gameTabs: DetectedGameTab[] = [];
  private currentAppId = 0;
  private currentAppName = '未扫描';
  private totalScannedAssets = 0;

  private searchQuery = '';
  private sortMode: ListerSortMode = 'default';
  private quickFilter: ListerQuickFilter = 'all';
  private tableDisplayLimit = TABLE_PAGE_SIZE;
  private expandedGroupKeys = new Set<string>();

  private failedQueue: FailedSellItem[] = [];
  private pendingSellPlan: FailedSellItem[] = [];

  private historyRecords: ListingHistoryRecord[] = [];
  private historyMutatedByUser = false;
  private historyStoragePath = '';
  private historySaveTimer: number | null = null;
  private historySaveDirty = false;
  private historySaveInFlight: Promise<void> | null = null;
  private activeView: 'sell' | 'history' = 'sell';

  private isOpen = false;
  private isScanning = false;

  private backdropEl: HTMLDivElement | null = null;
  private modalEl: HTMLDivElement | null = null;
  private panelMounted = false;

  private readonly logger = new LogPanelController('smbl-log-list', 300);
  private readonly task = new BatchTaskController<ListerTaskMode>({
    wrapId: 'smbl-progress-wrap',
    labelId: 'smbl-progress-label',
    countId: 'smbl-progress-count',
    fillId: 'smbl-progress-fill',
  });
  private readonly historyView: ListingHistoryView;

  constructor() {
    this.historyView = new ListingHistoryView({
      getRecords: () => this.historyRecords,
      setRecords: (next) => {
        this.historyMutatedByUser = true;
        this.historyRecords = next;
        this.historySaveDirty = true;
      },
      getStoragePath: () => this.historyStoragePath,
      flushSave: () => this.flushHistorySave(),
      onLog: (level, text) => this.addLog(level, text),
    });
  }

  public async mount(): Promise<void> {
    if (this.panelMounted) return;
    this.panelMounted = true;

    injectPluginStyles();
    const ctx = resolveSteamPageContext();
    this.wallet = createWalletFeeConfig(ctx.walletInfo);
    // Load localStorage synchronously first so buttons & panel mount immediately even if Lua FFI is slow/blocked
    this.settings = loadSettingsSync();
    this.historyRecords = filterTombstonedRecords(loadListingHistorySync());
    this.historyStoragePath = '浏览器本地存储 (localStorage)';

    this.mountTriggerButtons();
    this.createPanelDom();
    this.observeGameTabChanges();

    if (this.settings.autoOpenOnInventory) {
      this.openPanel();
    }

    void this.hydrateBackendState();
  }

  private async hydrateBackendState(): Promise<void> {
    try {
      const [backendSettings, backendHistory, storagePath] = await Promise.all([
        loadSettings(),
        loadListingHistory(),
        getHistoryStoragePath(),
      ]);

      if (!this.settingsMutatedByUser) {
        this.settings = backendSettings;
        this.syncSettingsControls();
      }

      if (!this.historyMutatedByUser) {
        this.historyRecords = backendHistory;
      } else {
        // Merge newly created in-session records with hydrated disk records while respecting tombstones
        const map = new Map<string, ListingHistoryRecord>();
        for (const r of backendHistory) map.set(r.id, r);
        for (const r of this.historyRecords) map.set(r.id, r);
        this.historyRecords = filterTombstonedRecords(Array.from(map.values())).sort(
          (a, b) => b.timestamp - a.timestamp,
        );
      }

      this.historyStoragePath = storagePath;
      this.historyView.renderTabBadge();
      if (this.activeView === 'history') {
        this.historyView.render();
      }
      if (this.settings?.autoOpenOnInventory && !this.isOpen) {
        this.openPanel();
      }
    } catch {
      // Non-fatal: localStorage fallback is already active
    }
  }

  private rebuildGroupMap(): void {
    this.groupMap.clear();
    for (const g of this.groups) {
      this.groupMap.set(g.groupKey, g);
    }
  }

  private persistSettings(): void {
    if (!this.settings) return;
    this.settingsMutatedByUser = true;
    void saveSettings(this.settings);
  }

  private scheduleHistorySave(): void {
    this.historyMutatedByUser = true;
    this.historySaveDirty = true;
    if (this.historySaveTimer !== null) return;
    this.historySaveTimer = window.setTimeout(() => {
      this.historySaveTimer = null;
      void this.flushHistorySave();
    }, 1500);
  }

  private async flushHistorySave(): Promise<void> {
    if (this.historySaveTimer !== null) {
      window.clearTimeout(this.historySaveTimer);
      this.historySaveTimer = null;
    }
    if (this.historySaveInFlight) {
      await this.historySaveInFlight;
      if (!this.historySaveDirty) return;
    }
    if (!this.historySaveDirty) return;

    const runner = (async () => {
      while (this.historySaveDirty) {
        this.historySaveDirty = false;
        const snapshot = [...this.historyRecords];
        await saveListingHistory(snapshot);
      }
    })();

    this.historySaveInFlight = runner;
    try {
      await runner;
    } finally {
      if (this.historySaveInFlight === runner) {
        this.historySaveInFlight = null;
      }
    }
  }

  private mountTriggerButtons(): void {
    if (!document.getElementById('smbl-fab-btn')) {
      const fab = document.createElement('button');
      fab.id = 'smbl-fab-btn';
      fab.type = 'button';
      fab.className = 'smbl-fab';
      fab.textContent = '⚡ 市场批量上架';
      fab.addEventListener('click', () => this.openPanel());
      document.body.appendChild(fab);
    }

    const tryMountInline = (): boolean => {
      if (document.getElementById('smbl-inline-btn')?.isConnected) return true;
      const target =
        document.querySelector('.filter_ctn') ||
        document.querySelector('.inventory_page_left .filter_control_ctn') ||
        document.querySelector('.inventory_links');
      if (!target) return false;
      const btn = document.createElement('button');
      btn.id = 'smbl-inline-btn';
      btn.type = 'button';
      btn.className = 'smbl-trigger-btn';
      btn.textContent = '⚡ 批量上架助手';
      btn.addEventListener('click', () => this.openPanel());
      target.appendChild(btn);
      return true;
    };

    if (!tryMountInline()) {
      let tries = 0;
      const timer = window.setInterval(() => {
        tries += 1;
        if (tryMountInline() || tries >= 25) {
          window.clearInterval(timer);
        }
      }, 400);
    }
  }

  private observeGameTabChanges(): void {
    const gamesList = document.querySelector('.games_list_tabs');
    if (!gamesList) return;
    gamesList.addEventListener('click', () => {
      if (!this.isOpen || this.task.isBusy) return;
      window.setTimeout(() => {
        const activeId = getActiveAppIdFromPage();
        if (activeId && activeId !== this.currentAppId) {
          void this.scanCurrentInventory();
        }
      }, 450);
    });
  }

  private createPanelDom(): void {
    const backdrop = document.createElement('div');
    backdrop.className = 'smbl-backdrop';
    backdrop.id = 'smbl-backdrop';
    backdrop.innerHTML = `
      <div class="smbl-panel" role="dialog" aria-label="Steam 市场批量上架助手">
        <div class="smbl-header">
          <div class="smbl-title-wrap">
            <h2 class="smbl-title">⚡ Steam 市场批量上架助手</h2>
            <span class="smbl-badge" id="smbl-app-badge">等待扫描</span>
            <span class="smbl-badge" id="smbl-wallet-badge"></span>
            <span class="smbl-fx-badge" id="smbl-fx-badge" title="点击可手动设定自定义汇率（留空恢复每日自动查询）">💱 汇率加载中...</span>
            <button type="button" class="smbl-btn smbl-btn-ghost" id="smbl-fx-refresh-btn" title="强制刷新今日实时汇率" style="padding:2px 6px;font-size:11px;">↻</button>
          </div>
          <div class="smbl-header-actions">
            <div class="smbl-nav-tabs" id="smbl-nav-tabs">
              <button type="button" class="smbl-nav-tab smbl-active" data-view="sell" id="smbl-tab-sell">📦 批量上架</button>
              <button type="button" class="smbl-nav-tab" data-view="history" id="smbl-tab-history">📜 上架记录 (0)</button>
            </div>
            <button type="button" class="smbl-btn" id="smbl-rescan-btn">🔄 扫描当前库存</button>
            <button type="button" class="smbl-btn smbl-btn-ghost" id="smbl-close-btn">✕ 关闭</button>
          </div>
        </div>

        <div class="smbl-view smbl-view-active" id="smbl-view-sell">
        <div class="smbl-gamebar" id="smbl-gamebar"></div>

        <div class="smbl-toolbar">
          <input type="text" class="smbl-input smbl-search" id="smbl-search-input" placeholder="搜索物品名 / 英文名 / 类型..." />

          <div class="smbl-filter-pills" id="smbl-filter-pills" title="快捷筛选库存分类">
            <button type="button" class="smbl-pill smbl-active" data-qfilter="all">全部</button>
            <button type="button" class="smbl-pill" data-qfilter="commodity">大宗</button>
            <button type="button" class="smbl-pill" data-qfilter="priced">已查价</button>
            <button type="button" class="smbl-pill" data-qfilter="modified">含修饰</button>
            <button type="button" class="smbl-pill" data-qfilter="with_cost">已填成本</button>
          </div>

          <select class="smbl-select" id="smbl-sort-select" title="列表排序方式">
            <option value="default">默认排序（数量多→少）</option>
            <option value="price_desc">按单价（高→低）</option>
            <option value="price_asc">按单价（低→高）</option>
            <option value="total_desc">按整组总价（高→低）</option>
            <option value="ratio_asc">按余额率（低→高·最优）</option>
            <option value="spread_desc">按求购贴近度（秒出优先）</option>
            <option value="name_asc">按名称排序</option>
          </select>

          <button type="button" class="smbl-btn" id="smbl-sel-all-btn">全选</button>
          <button type="button" class="smbl-btn" id="smbl-sel-dup-btn">仅选重复</button>
          <button type="button" class="smbl-btn" id="smbl-sel-inv-btn">反选</button>
          <button type="button" class="smbl-btn" id="smbl-sel-none-btn">清空</button>

          <div class="smbl-strategy-group" id="smbl-strategy-group">
            <button type="button" class="smbl-strategy-btn" data-strategy="lowest_sell">最低卖价</button>
            <button type="button" class="smbl-strategy-btn" data-strategy="lowest_sell_minus_1">卖家减 0.01</button>
            <button type="button" class="smbl-strategy-btn" data-strategy="highest_buy">最高求购 (秒出)</button>
            <button type="button" class="smbl-strategy-btn" data-strategy="custom">自定义价格</button>
          </div>

          <button type="button" class="smbl-btn smbl-btn-primary" id="smbl-fetch-price-btn">📊 批量查价</button>
          <button type="button" class="smbl-btn" id="smbl-refresh-price-btn">↻ 强制刷新行情</button>
        </div>

        <div class="smbl-custom-bar" id="smbl-custom-bar">
          <strong>自定义定价：</strong>
          <select class="smbl-select" id="smbl-custom-mode">
            <option value="fixed_buyer">统一固定价（买家付 · 免查价直挂）</option>
            <option value="fixed_seller">统一固定价（卖家实收 · 免查价直挂）</option>
            <option value="offset_lowest_sell">最低卖价 ± 固定金额偏移</option>
            <option value="percent_lowest_sell">最低卖价 × 百分比(%)</option>
          </select>
          <label class="smbl-check-label" id="smbl-custom-val-label">
            <span id="smbl-custom-val-prefix">金额:</span>
            <input type="number" step="0.01" class="smbl-input" id="smbl-custom-val-input" style="width:92px;height:28px;" />
            <span id="smbl-custom-val-suffix">元</span>
          </label>
          <button type="button" class="smbl-btn" id="smbl-apply-custom-selected-btn" title="把当前自定义价写入已勾选行作为独立手动价，便于分批设不同价格">📌 应用到已选行</button>
          <button type="button" class="smbl-btn smbl-btn-ghost" id="smbl-clear-manual-btn">清除全部手动价</button>
          <span class="smbl-custom-hint" id="smbl-custom-hint"></span>
        </div>

        <div class="smbl-settings-row">
          <label class="smbl-check-label" title="模拟真实玩家操作节奏：随机区间间隔 + 偶尔微停顿 + 分批自动休眠 + 429 熔断保护">
            <input type="checkbox" id="smbl-opt-human-mode" />
            <strong style="color:#86efac;">🛡 拟真防风控</strong>
          </label>
          <span id="smbl-human-range-wrap" style="display:inline-flex;align-items:center;gap:5px;">
            随机上架(ms):
            <input type="number" min="800" max="30000" step="200" class="smbl-mini-input" id="smbl-opt-sell-min" />
            ~
            <input type="number" min="1000" max="60000" step="200" class="smbl-mini-input" id="smbl-opt-sell-max" />
            ｜每
            <input type="number" min="0" max="500" step="5" class="smbl-mini-input" style="width:48px;" id="smbl-opt-rest-every" />
            件休眠
            <input type="number" min="5" max="600" step="5" class="smbl-mini-input" style="width:48px;" id="smbl-opt-rest-min" />
            ~
            <input type="number" min="5" max="600" step="5" class="smbl-mini-input" style="width:48px;" id="smbl-opt-rest-max" />s
          </span>
          <label class="smbl-check-label" id="smbl-fixed-sell-wrap">
            上架间隔(ms):
            <input type="number" min="500" max="10000" step="100" class="smbl-mini-input" id="smbl-opt-sell-delay" />
          </label>
          <label class="smbl-check-label">
            查价间隔(ms):
            <input type="number" min="500" max="10000" step="100" class="smbl-mini-input" id="smbl-opt-price-delay" />
          </label>
          <label class="smbl-check-label">
            <input type="checkbox" id="smbl-opt-skip-mod" />
            跳过印花/改名/宝石
          </label>
          <label class="smbl-check-label">
            <input type="checkbox" id="smbl-opt-keep-one" />
            保留 1 件
          </label>
          <label class="smbl-check-label" title="单件折合人民币达到或超过该金额时标红并在确认弹窗提醒（0 关闭）">
            高价提醒(¥):
            <input type="number" min="0" step="10" class="smbl-mini-input" style="width:58px;" id="smbl-opt-threshold" />
          </label>
          <label class="smbl-check-label" title="上架价低于市场最低卖价的该百分比时标红拦截提醒（0 关闭）">
            低价警告(&lt;%):
            <input type="number" min="0" max="95" step="5" class="smbl-mini-input" style="width:50px;" id="smbl-opt-low-warn" />
          </label>
          <label class="smbl-check-label" title="将提交给 Steam 的实收价对齐到整数货币单位（如卢比/卢布去小数，避免部分地区小数取整误差）">
            <input type="checkbox" id="smbl-opt-whole-units" />
            整数上架
          </label>
          <span style="display:inline-flex;align-items:center;gap:4px;" title="检测到卖单前几件挂单价格显著偏低（疑似压价）时，自动跳过压价档改按主力卖价计算">
            <label class="smbl-check-label">
              <input type="checkbox" id="smbl-opt-anti-undercut" />
              <strong style="color:#fbbf24;">🛡 防压价跳过</strong>
            </label>
            ≤
            <input type="number" min="1" max="20" step="1" class="smbl-mini-input" style="width:42px;" id="smbl-opt-undercut-qty" />
            件且低
            <input type="number" min="1" max="50" step="1" class="smbl-mini-input" style="width:44px;" id="smbl-opt-undercut-gap" />%
          </span>
        </div>

        <div class="smbl-body">
          <div class="smbl-table-wrap">
            <table class="smbl-table">
              <thead>
                <tr>
                  <th style="width: 34px; text-align: center;">选</th>
                  <th>物品名称（可上架）</th>
                  <th style="width: 104px;">上架 / 库存</th>
                  <th style="width: 96px;">最低卖价</th>
                  <th style="width: 82px;">最高求购</th>
                  <th style="width: 116px;">买家付(上架价)</th>
                  <th style="width: 92px;">预计实收</th>
                  <th style="width: 84px;">成本价(¥)</th>
                  <th style="width: 66px;">余额率</th>
                  <th style="width: 78px; text-align: center;">盘口/查</th>
                </tr>
              </thead>
              <tbody id="smbl-tbody"></tbody>
            </table>
          </div>
          <aside class="smbl-log-pane">
            <div class="smbl-log-header">
              <span>运行日志</span>
              <button type="button" class="smbl-btn smbl-btn-ghost" id="smbl-clear-log-btn" style="padding:2px 6px;font-size:11px;">清空</button>
            </div>
            <div class="smbl-log-list" id="smbl-log-list"></div>
          </aside>
        </div>

        <div class="smbl-footer">
          <div class="smbl-progress-wrap" id="smbl-progress-wrap">
            <div class="smbl-progress-text">
              <span id="smbl-progress-label">准备中...</span>
              <span id="smbl-progress-count">0 / 0</span>
            </div>
            <div class="smbl-progress-bar">
              <div class="smbl-progress-fill" id="smbl-progress-fill"></div>
            </div>
          </div>

          <div class="smbl-summary" id="smbl-summary"></div>

          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <button type="button" class="smbl-btn" id="smbl-multisell-btn" title="针对 CS2 箱子/胶囊、集换式卡牌等同类大宗物品，打开 Steam 官方原生批量出售页（单次请求，零限流风险）">📦 官方批量出售(大宗)</button>
            <button type="button" class="smbl-btn" id="smbl-retry-failed-btn" style="display:none;">🔁 重试失败项</button>
            <button type="button" class="smbl-btn" id="smbl-skip-rest-btn" style="display:none;">⏭ 跳过休眠</button>
            <button type="button" class="smbl-btn" id="smbl-pause-btn" style="display:none;">⏸ 暂停</button>
            <button type="button" class="smbl-btn smbl-btn-danger" id="smbl-stop-btn" style="display:none;">⏹ 停止</button>
            <button type="button" class="smbl-btn smbl-btn-success" id="smbl-start-sell-btn">🚀 确认批量上架</button>
          </div>
        </div>
        </div>

        <div class="smbl-view" id="smbl-view-history">
          <div class="smbl-hist-bar">
            <input type="text" class="smbl-input smbl-search" id="smbl-hist-search" placeholder="搜索物品名 / 英文名 / 策略..." />
            <select class="smbl-select" id="smbl-hist-app">
              <option value="all">全部游戏</option>
            </select>
            <select class="smbl-select" id="smbl-hist-range">
              <option value="all">全部时间</option>
              <option value="today">今天</option>
              <option value="7d">近 7 天</option>
              <option value="30d">近 30 天</option>
            </select>
            <button type="button" class="smbl-btn smbl-btn-primary" id="smbl-hist-export">📥 导出 CSV</button>
            <button type="button" class="smbl-btn smbl-btn-danger" id="smbl-hist-clear">🗑 清空记录</button>
          </div>

          <div class="smbl-hist-summary" id="smbl-hist-summary"></div>

          <div class="smbl-table-wrap">
            <table class="smbl-table">
              <thead>
                <tr>
                  <th style="width: 138px;">上架时间</th>
                  <th style="width: 78px;">游戏</th>
                  <th>物品名称</th>
                  <th style="width: 136px;">定价策略</th>
                  <th style="width: 100px;">上架价(买家付)</th>
                  <th style="width: 100px;">实收价</th>
                  <th style="width: 76px;">成本价(¥)</th>
                  <th style="width: 68px;">余额率</th>
                  <th style="width: 44px; text-align: center;">删</th>
                </tr>
              </thead>
              <tbody id="smbl-hist-tbody"></tbody>
            </table>
          </div>

          <div class="smbl-hist-footer">
            <span id="smbl-hist-path">本地记录持久化中...</span>
            <span>仅记录通过本插件成功提交的上架数据（最多保留最近 5000 条）</span>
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
    modal.id = 'smbl-confirm-modal';
    modal.innerHTML = `
      <div class="smbl-modal" role="alertdialog" aria-label="确认批量上架">
        <div class="smbl-modal-head">确认批量上架预览</div>
        <div class="smbl-modal-body" id="smbl-modal-body"></div>
        <div class="smbl-modal-foot">
          <button type="button" class="smbl-btn" id="smbl-modal-cancel">取消</button>
          <button type="button" class="smbl-btn smbl-btn-success" id="smbl-modal-confirm">确认开始上架</button>
        </div>
      </div>
    `;
    modal.addEventListener('click', (e) => {
      if (e.target === modal) {
        this.pendingSellPlan = [];
        modal.classList.remove('smbl-open');
      }
    });

    document.body.appendChild(backdrop);
    document.body.appendChild(modal);
    this.backdropEl = backdrop;
    this.modalEl = modal;

    this.bindPanelEvents();
    this.historyView.bindEvents();
    this.syncSettingsControls();
    this.renderWalletBadge();
    this.renderAll();
  }

  private bindPanelEvents(): void {
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

    $<HTMLButtonElement>('smbl-close-btn').addEventListener('click', () => this.closePanel());
    $<HTMLButtonElement>('smbl-rescan-btn').addEventListener('click', () => {
      if (this.activeView !== 'sell') {
        this.switchView('sell');
      }
      void this.scanCurrentInventory();
    });

    $<HTMLDivElement>('smbl-nav-tabs').addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-view]');
      if (!btn) return;
      const view = btn.dataset.view === 'history' ? 'history' : 'sell';
      this.switchView(view);
    });

    $<HTMLButtonElement>('smbl-fx-refresh-btn').addEventListener('click', () => {
      if (this.settings && this.settings.manualFxRateToCny > 0) {
        this.settings.manualFxRateToCny = 0;
        this.persistSettings();
      }
      void this.refreshExchangeRate(true);
    });

    $<HTMLSpanElement>('smbl-fx-badge').addEventListener('click', () => {
      if (!this.settings || this.wallet.currencyCode === 'CNY') return;
      const curText = this.fxRate ? String(this.fxRate.rateToCny) : '';
      const input = window.prompt(
        `输入自定义汇率（1 ${this.wallet.currencyCode} = ? 人民币 CNY），留空并确定则恢复每日自动查询：`,
        this.settings.manualFxRateToCny > 0 ? String(this.settings.manualFxRateToCny) : curText,
      );
      if (input === null) return;
      const trimmed = input.trim();
      if (!trimmed) {
        this.settings.manualFxRateToCny = 0;
        this.persistSettings();
        void this.refreshExchangeRate(false);
        return;
      }
      const val = Number(trimmed);
      if (Number.isFinite(val) && val > 0 && val <= 1000) {
        this.settings.manualFxRateToCny = val;
        this.persistSettings();
        void this.refreshExchangeRate(false);
      } else {
        this.addLog('warn', '输入的汇率格式无效，请填写大于 0 的数字');
      }
    });

    const onSearchInput = debounce((val: string) => {
      this.searchQuery = val.trim().toLowerCase();
      this.tableDisplayLimit = TABLE_PAGE_SIZE;
      this.renderTable();
      this.renderSummary();
    }, 150);
    $<HTMLInputElement>('smbl-search-input').addEventListener('input', (e) => {
      onSearchInput((e.target as HTMLInputElement).value);
    });

    $<HTMLDivElement>('smbl-filter-pills').addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-qfilter]');
      if (!btn) return;
      const next = (btn.dataset.qfilter as ListerQuickFilter) || 'all';
      if (next === this.quickFilter) return;
      this.quickFilter = next;
      this.tableDisplayLimit = TABLE_PAGE_SIZE;
      document
        .querySelectorAll<HTMLButtonElement>('#smbl-filter-pills button[data-qfilter]')
        .forEach((el) => el.classList.toggle('smbl-active', el.dataset.qfilter === next));
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLSelectElement>('smbl-sort-select').addEventListener('change', (e) => {
      this.sortMode = (e.target as HTMLSelectElement).value as ListerSortMode;
      this.tableDisplayLimit = TABLE_PAGE_SIZE;
      this.renderTable();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (this.modalEl?.classList.contains('smbl-open')) {
        this.pendingSellPlan = [];
        this.modalEl.classList.remove('smbl-open');
        return;
      }
      if (this.isOpen && !this.task.isBusy) {
        this.closePanel();
      }
    });

    $<HTMLButtonElement>('smbl-sel-all-btn').addEventListener('click', () => this.selectFiltered('all'));
    $<HTMLButtonElement>('smbl-sel-dup-btn').addEventListener('click', () => this.selectFiltered('duplicates'));
    $<HTMLButtonElement>('smbl-sel-inv-btn').addEventListener('click', () => this.selectFiltered('invert'));
    $<HTMLButtonElement>('smbl-sel-none-btn').addEventListener('click', () => this.selectFiltered('none'));

    const strategyGroup = $<HTMLDivElement>('smbl-strategy-group');
    strategyGroup.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-strategy]');
      if (!btn || !this.settings) return;
      const strategy = btn.dataset.strategy as PricingStrategy;
      if (strategy === this.settings.strategy) return;
      this.settings.strategy = strategy;
      this.persistSettings();
      this.addLog('info', `已切换定价策略：${getStrategyLabel(strategy, this.getCustomPriceOptions())}`);
      this.syncSettingsControls();
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLSelectElement>('smbl-custom-mode').addEventListener('change', (e) => {
      if (!this.settings) return;
      this.settings.customPriceMode = (e.target as HTMLSelectElement).value as CustomPriceMode;
      this.persistSettings();
      this.syncSettingsControls();
      this.renderTable();
      this.renderSummary();
    });

    const onCustomValChanged = (e: Event) => {
      if (!this.settings) return;
      const raw = (e.target as HTMLInputElement).value;
      const mode = this.settings.customPriceMode;
      if (mode === 'fixed_buyer' || mode === 'fixed_seller') {
        const cents = inputValueToCents(raw);
        if (cents !== null) {
          this.settings.customFixedPriceCents = cents;
          this.persistSettings();
        }
      } else if (mode === 'offset_lowest_sell') {
        const cents = signedInputValueToCents(raw);
        if (cents !== null) {
          this.settings.customOffsetCents = cents;
          this.persistSettings();
        }
      } else if (mode === 'percent_lowest_sell') {
        const pct = Math.round(Number(raw));
        if (Number.isFinite(pct) && pct >= 10 && pct <= 500) {
          this.settings.customPercent = pct;
          this.persistSettings();
        }
      }
      this.syncSettingsControls();
      this.renderTable();
      this.renderSummary();
    };
    const customValInputEl = $<HTMLInputElement>('smbl-custom-val-input');
    customValInputEl.addEventListener('input', onCustomValChanged);
    customValInputEl.addEventListener('change', onCustomValChanged);

    $<HTMLButtonElement>('smbl-apply-custom-selected-btn').addEventListener('click', () => {
      if (!this.settings) return;
      const selected = this.groups.filter((g) => g.selected);
      if (selected.length === 0) {
        this.addLog('warn', '请先勾选要应用自定义价格的物品');
        return;
      }
      let applied = 0;
      let skipped = 0;
      const opts = this.getCustomPriceOptions();
      for (const g of selected) {
        const calc = resolveStrategyPrice('custom', g.quote, null, g.publisherFeePercent, this.wallet, opts);
        if (calc) {
          g.manualBuyerPriceCents = calc.buyerPaysCents;
          applied += 1;
        } else {
          skipped += 1;
        }
      }
      this.addLog(
        applied > 0 ? 'ok' : 'warn',
        `已将自定义价格锁定到 ${applied} 组选中物品${skipped > 0 ? `（${skipped} 组缺行情已跳过）` : ''}`,
      );
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLButtonElement>('smbl-clear-manual-btn').addEventListener('click', () => {
      let cleared = 0;
      for (const g of this.groups) {
        if (g.manualBuyerPriceCents !== null) {
          g.manualBuyerPriceCents = null;
          cleared += 1;
        }
      }
      this.addLog('info', cleared > 0 ? `已清除 ${cleared} 组手动自定义价` : '当前没有手动改价项');
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLButtonElement>('smbl-fetch-price-btn').addEventListener('click', () => {
      void this.runBatchPriceFetch(false);
    });
    $<HTMLButtonElement>('smbl-refresh-price-btn').addEventListener('click', () => {
      clearMemoryQuoteCache();
      void this.runBatchPriceFetch(true);
    });

    $<HTMLInputElement>('smbl-opt-human-mode').addEventListener('change', (e) => {
      if (!this.settings) return;
      this.settings.humanMode = (e.target as HTMLInputElement).checked;
      this.persistSettings();
      this.syncSettingsControls();
      this.addLog(
        'info',
        this.settings.humanMode
          ? '已开启「🛡 拟真防风控」：随机延迟 + 分批休眠 + 429 熔断保护'
          : '已切换为固定间隔模式（请注意避免触发 Steam 429 限流）',
      );
    });

    $<HTMLInputElement>('smbl-opt-sell-min').addEventListener('change', (e) => {
      if (!this.settings) return;
      const ms = Math.max(800, Math.min(30000, parseInt((e.target as HTMLInputElement).value, 10) || 2200));
      this.settings.sellDelayMinMs = ms;
      if (this.settings.sellDelayMaxMs < ms) {
        this.settings.sellDelayMaxMs = ms;
      }
      this.persistSettings();
      this.syncSettingsControls();
    });

    $<HTMLInputElement>('smbl-opt-sell-max').addEventListener('change', (e) => {
      if (!this.settings) return;
      const ms = Math.max(1000, Math.min(60000, parseInt((e.target as HTMLInputElement).value, 10) || 5200));
      this.settings.sellDelayMaxMs = Math.max(ms, this.settings.sellDelayMinMs);
      this.persistSettings();
      this.syncSettingsControls();
    });

    $<HTMLInputElement>('smbl-opt-rest-every').addEventListener('change', (e) => {
      if (!this.settings) return;
      const n = Math.max(0, Math.min(500, parseInt((e.target as HTMLInputElement).value, 10) || 0));
      this.settings.batchRestEvery = n;
      (e.target as HTMLInputElement).value = String(n);
      this.persistSettings();
    });

    $<HTMLInputElement>('smbl-opt-rest-min').addEventListener('change', (e) => {
      if (!this.settings) return;
      const sec = Math.max(5, Math.min(600, parseInt((e.target as HTMLInputElement).value, 10) || 30));
      this.settings.batchRestMinSec = sec;
      if (this.settings.batchRestMaxSec < sec) {
        this.settings.batchRestMaxSec = sec;
      }
      this.persistSettings();
      this.syncSettingsControls();
    });

    $<HTMLInputElement>('smbl-opt-rest-max').addEventListener('change', (e) => {
      if (!this.settings) return;
      const sec = Math.max(5, Math.min(600, parseInt((e.target as HTMLInputElement).value, 10) || 60));
      this.settings.batchRestMaxSec = Math.max(sec, this.settings.batchRestMinSec);
      this.persistSettings();
      this.syncSettingsControls();
    });

    $<HTMLInputElement>('smbl-opt-low-warn').addEventListener('change', (e) => {
      if (!this.settings) return;
      const pct = Math.max(0, Math.min(95, parseInt((e.target as HTMLInputElement).value, 10) || 0));
      this.settings.lowPriceWarnPercent = pct;
      (e.target as HTMLInputElement).value = String(pct);
      this.persistSettings();
      this.renderTable();
    });

    $<HTMLInputElement>('smbl-opt-whole-units').addEventListener('change', (e) => {
      if (!this.settings) return;
      this.settings.roundToWholeUnits = (e.target as HTMLInputElement).checked;
      this.persistSettings();
      this.syncSettingsControls();
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLInputElement>('smbl-opt-anti-undercut').addEventListener('change', (e) => {
      if (!this.settings) return;
      this.settings.antiUndercutSkip = (e.target as HTMLInputElement).checked;
      this.persistSettings();
      this.addLog(
        'info',
        this.settings.antiUndercutSkip
          ? `已开启「🛡 防压价跳过」（前 ≤ ${this.settings.antiUndercutMaxQty} 件且低 ≥ ${this.settings.antiUndercutMinGapPercent}% 时按主力档定价）`
          : '已关闭防压价自动跳过（仍会标出疑似压价提示与卖单深度）',
      );
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLInputElement>('smbl-opt-undercut-qty').addEventListener('change', (e) => {
      if (!this.settings) return;
      const qty = Math.max(1, Math.min(20, parseInt((e.target as HTMLInputElement).value, 10) || 3));
      this.settings.antiUndercutMaxQty = qty;
      (e.target as HTMLInputElement).value = String(qty);
      this.persistSettings();
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLInputElement>('smbl-opt-undercut-gap').addEventListener('change', (e) => {
      if (!this.settings) return;
      const gap = Math.max(1, Math.min(50, parseInt((e.target as HTMLInputElement).value, 10) || 5));
      this.settings.antiUndercutMinGapPercent = gap;
      (e.target as HTMLInputElement).value = String(gap);
      this.persistSettings();
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLInputElement>('smbl-opt-skip-mod').addEventListener('change', (e) => {
      if (!this.settings) return;
      this.settings.skipModified = (e.target as HTMLInputElement).checked;
      this.persistSettings();
    });

    $<HTMLInputElement>('smbl-opt-keep-one').addEventListener('change', (e) => {
      if (!this.settings) return;
      this.settings.keepOneDuplicate = (e.target as HTMLInputElement).checked;
      this.persistSettings();
      this.applyKeepOneToGroups();
      this.renderTable();
      this.renderSummary();
    });

    $<HTMLInputElement>('smbl-opt-threshold').addEventListener('change', (e) => {
      if (!this.settings) return;
      const major = Math.max(0, Number((e.target as HTMLInputElement).value) || 0);
      this.settings.highValueThresholdCents = Math.round(major * 100);
      this.persistSettings();
      this.renderTable();
    });

    $<HTMLInputElement>('smbl-opt-price-delay').addEventListener('change', (e) => {
      if (!this.settings) return;
      const ms = Math.max(500, Math.min(10000, parseInt((e.target as HTMLInputElement).value, 10) || 1500));
      this.settings.priceDelayMs = ms;
      (e.target as HTMLInputElement).value = String(ms);
      this.persistSettings();
    });

    $<HTMLInputElement>('smbl-opt-sell-delay').addEventListener('change', (e) => {
      if (!this.settings) return;
      const ms = Math.max(500, Math.min(10000, parseInt((e.target as HTMLInputElement).value, 10) || 1200));
      this.settings.sellDelayMs = ms;
      (e.target as HTMLInputElement).value = String(ms);
      this.persistSettings();
    });

    $<HTMLButtonElement>('smbl-clear-log-btn').addEventListener('click', () => {
      this.logger.clear();
    });

    $<HTMLButtonElement>('smbl-multisell-btn').addEventListener('click', () => {
      this.openOfficialMultisell();
    });

    $<HTMLButtonElement>('smbl-skip-rest-btn').addEventListener('click', () => {
      if (this.task.skipRest()) {
        this.addLog('info', '已手动跳过本次休眠，继续上架...');
      }
    });

    $<HTMLButtonElement>('smbl-pause-btn').addEventListener('click', () => {
      const paused = this.task.togglePause();
      this.addLog('warn', paused ? '任务已暂停，点击“继续”恢复' : '任务已继续');
      this.renderTaskControls();
    });

    $<HTMLButtonElement>('smbl-stop-btn').addEventListener('click', () => {
      this.task.abort();
      this.addLog('warn', '正在停止当前任务...');
    });

    $<HTMLButtonElement>('smbl-start-sell-btn').addEventListener('click', () => {
      this.openSellConfirmationModal();
    });

    $<HTMLButtonElement>('smbl-retry-failed-btn').addEventListener('click', () => {
      void this.runRetryFailedQueue();
    });

    $<HTMLButtonElement>('smbl-modal-cancel').addEventListener('click', () => {
      this.pendingSellPlan = [];
      this.modalEl?.classList.remove('smbl-open');
    });

    $<HTMLButtonElement>('smbl-modal-confirm').addEventListener('click', () => {
      const snapshot = this.pendingSellPlan;
      this.pendingSellPlan = [];
      this.modalEl?.classList.remove('smbl-open');
      if (snapshot.length > 0) {
        void this.executeSellPlan(snapshot);
      } else {
        void this.runBatchSell();
      }
    });

    // Delegated table interactions with O(1) single-row updates that preserve Tab focus
    const tbody = $<HTMLTableSectionElement>('smbl-tbody');
    tbody.addEventListener('change', (e) => {
      const target = e.target as HTMLInputElement;
      const tr = target.closest<HTMLTableRowElement>('tr[data-group-key]');
      if (!tr) return;
      const key = tr.dataset.groupKey!;
      const group = this.groupMap.get(key);
      if (!group) return;

      if (target.classList.contains('smbl-row-check')) {
        group.selected = target.checked;
        tr.classList.toggle('smbl-row-selected', group.selected);
        this.renderSummary();
      } else if (target.classList.contains('smbl-qty-input')) {
        const maxQty = getGroupTotalUnits(group);
        const val = Math.max(1, Math.min(maxQty, parseInt(target.value, 10) || 1));
        group.quantityToSell = val;
        target.value = String(val);
        this.renderSummary();
      } else if (target.classList.contains('smbl-price-input')) {
        const cents = inputValueToCents(target.value);
        group.manualBuyerPriceCents = cents;
        this.updateGroupRowDom(group);
        this.renderSummary();
      } else if (target.classList.contains('smbl-cost-input')) {
        const raw = target.value.trim().replace(/,/g, '.');
        const num = raw ? Number(raw) : NaN;
        const costCny = Number.isFinite(num) && num > 0 ? num : null;
        group.costPriceCny = costCny;
        saveCostPriceCny(group.appid, group.marketHashName, costCny);
        this.updateGroupRowDom(group);
        // Sync identical marketHashName groups (e.g. split modified copies)
        for (const other of this.groups) {
          if (other !== group && other.appid === group.appid && other.marketHashName === group.marketHashName) {
            other.costPriceCny = costCny;
            this.updateGroupRowDom(other);
          }
        }
        this.renderSummary();
      }
    });

    tbody.addEventListener('click', (e) => {
      const targetEl = e.target as HTMLElement;

      const loadMoreBtn = targetEl.closest<HTMLButtonElement>('button[data-load-more-sell]');
      if (loadMoreBtn) {
        if (loadMoreBtn.dataset.loadMoreSell === 'all') {
          this.tableDisplayLimit = Number.MAX_SAFE_INTEGER;
        } else {
          this.tableDisplayLimit += TABLE_PAGE_SIZE;
        }
        this.renderTable();
        return;
      }

      // Clicking a price tier row inside the expanded orderbook drawer sets that manual price
      const obRow = targetEl.closest<HTMLTableRowElement>('tr[data-ob-price-cents]');
      if (obRow) {
        const drawerTr = obRow.closest<HTMLTableRowElement>('tr[data-group-key]');
        if (!drawerTr) return;
        const group = this.groupMap.get(drawerTr.dataset.groupKey || '');
        const cents = parseInt(obRow.dataset.obPriceCents || '', 10);
        if (group && Number.isFinite(cents) && cents > 0) {
          group.manualBuyerPriceCents = cents;
          group.selected = true;
          this.addLog('info', `[${group.displayName}] 已从盘口快速设定标价为 ${formatCents(cents, this.wallet)}`);
          this.updateGroupRowDom(group);
          this.renderSummary();
        }
        return;
      }

      // Clicking the lowest-sell cell also toggles the orderbook drawer
      const depthCell = targetEl.closest<HTMLTableCellElement>('td.smbl-depth-cell');
      if (depthCell && !targetEl.closest('button, input')) {
        const tr = depthCell.closest<HTMLTableRowElement>('tr[data-group-key]');
        const group = tr ? this.groupMap.get(tr.dataset.groupKey || '') : null;
        if (group) {
          this.toggleGroupDepthDrawer(group);
        }
        return;
      }

      const btn = targetEl.closest<HTMLButtonElement>('button[data-action]');
      if (!btn) return;
      const tr = btn.closest<HTMLTableRowElement>('tr[data-group-key]');
      if (!tr) return;
      const group = this.groupMap.get(tr.dataset.groupKey || '');
      if (!group) return;

      if (btn.dataset.action === 'fetch-one') {
        void this.fetchSingleGroupPrice(group, true);
      } else if (btn.dataset.action === 'reset-manual') {
        group.manualBuyerPriceCents = null;
        this.updateGroupRowDom(group);
        this.renderSummary();
      } else if (btn.dataset.action === 'toggle-depth') {
        this.toggleGroupDepthDrawer(group);
      } else if (btn.dataset.action === 'quick-price') {
        const cents = parseInt(btn.dataset.priceCents || '', 10);
        if (Number.isFinite(cents) && cents > 0) {
          group.manualBuyerPriceCents = cents;
          group.selected = true;
          this.addLog('info', `[${group.displayName}] 已快捷设定标价为 ${formatCents(cents, this.wallet)}`);
          this.updateGroupRowDom(group);
          this.renderSummary();
        }
      }
    });

    $<HTMLDivElement>('smbl-gamebar').addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-appid]');
      if (!btn || this.task.isBusy || this.isScanning) return;
      const appid = Number(btn.dataset.appid);
      if (!appid) return;
      void this.handleSwitchGameTab(appid);
    });
  }

  public openPanel(): void {
    const ctx = resolveSteamPageContext();
    if (ctx.viewingOwnProfile === false) {
      window.alert('当前正在浏览他人库存，无法执行批量上架操作。请打开自己的 Steam 库存页面。');
      return;
    }

    this.isOpen = true;
    this.backdropEl?.classList.add('smbl-open');
    this.wallet = createWalletFeeConfig(ctx.walletInfo);
    this.renderWalletBadge();
    void this.refreshExchangeRate(false);

    if (this.groups.length === 0 || getActiveAppIdFromPage() !== this.currentAppId) {
      void this.scanCurrentInventory();
    } else {
      this.gameTabs = getAvailableGameTabs();
      this.renderGameTabs();
    }
  }

  private async refreshExchangeRate(forceRefresh: boolean): Promise<void> {
    if (this.isLoadingFx) return;
    this.isLoadingFx = true;
    this.renderFxBadge();
    try {
      const info = await fetchDailyExchangeRateToCny(this.wallet.currencyCode, {
        forceRefresh,
        manualOverrideRate: this.settings?.manualFxRateToCny || 0,
      });
      this.fxRate = info;
      if (info && this.wallet.currencyCode !== 'CNY') {
        this.addLog(
          'info',
          `汇率已更新：1 ${info.currencyCode} = ¥${info.rateToCny.toFixed(4)} (${info.date} · ${info.source})`,
        );
      } else if (!info && this.wallet.currencyCode !== 'CNY') {
        this.addLog('warn', `获取 ${this.wallet.currencyCode}→CNY 汇率失败，可点击顶部汇率标签手动填写`);
      }
    } finally {
      this.isLoadingFx = false;
      this.renderFxBadge();
      this.renderTable();
      this.renderSummary();
    }
  }

  public closePanel(): void {
    if (this.task.isBusy) {
      const ok = window.confirm('当前仍有批量任务正在运行，确定要停止并关闭面板吗？');
      if (!ok) return;
      this.task.abort();
    }
    this.isOpen = false;
    this.pendingSellPlan = [];
    this.backdropEl?.classList.remove('smbl-open');
    this.modalEl?.classList.remove('smbl-open');
    void this.flushHistorySave();
  }

  private async handleSwitchGameTab(appid: number): Promise<void> {
    this.addLog('info', `正在切换至库存 AppID ${appid}...`);
    const switched = await switchInventoryTab(appid);
    if (!switched) {
      this.addLog('warn', `未能自动切换到 AppID ${appid}，请直接在 Steam 库存页点击对应游戏标签`);
      return;
    }
    await this.scanCurrentInventory();
  }

  public async scanCurrentInventory(): Promise<void> {
    if (this.isScanning || this.task.isBusy) return;
    this.isScanning = true;
    this.failedQueue = [];
    this.tableDisplayLimit = TABLE_PAGE_SIZE;
    this.renderTaskControls();

    const badge = document.getElementById('smbl-app-badge');
    if (badge) badge.textContent = '正在加载完整库存...';
    this.addLog('info', '正在扫描并加载当前库存全部页面...');

    try {
      const ctx = resolveSteamPageContext();
      this.wallet = createWalletFeeConfig(ctx.walletInfo);
      this.renderWalletBadge();
      if (!this.fxRate || this.fxRate.currencyCode !== this.wallet.currencyCode) {
        void this.refreshExchangeRate(false);
      }

      const result = await loadActiveSteamInventory(this.wallet);
      this.currentAppId = result.appid;
      this.currentAppName = result.appName;
      this.totalScannedAssets = result.totalScanned;
      this.groups = groupInventoryAssets(result.assets, {
        keepOneDuplicate: this.settings?.keepOneDuplicate,
        skipModified: this.settings?.skipModified,
      });
      for (const g of this.groups) {
        g.costPriceCny = getSavedCostPriceCny(g.appid, g.marketHashName);
      }
      this.rebuildGroupMap();
      this.gameTabs = getAvailableGameTabs();

      const totalMarketableUnits = this.groups.reduce((s, g) => s + getGroupTotalUnits(g), 0);
      this.addLog(
        'ok',
        `扫描完成 [${this.currentAppName}]：共扫描 ${this.totalScannedAssets} 项，可上架 ${totalMarketableUnits} 件（${this.groups.length} 组）｜钱包 ${this.wallet.currencyCode}${this.wallet.walletDetected ? '' : '(未检测到，使用默认)'} 费率 ${(this.wallet.steamFeePercent * 100).toFixed(0)}%+${(this.wallet.publisherFeePercentDefault * 100).toFixed(0)}%`,
      );
      if (result.truncated) {
        this.addLog(
          'warn',
          '库存已达单次 API 分页上限（25 页），超出部分的物品未继续拉取；上架一批后重新扫描即可加载剩余物品',
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.addLog('err', `扫描失败：${msg}`);
    } finally {
      this.isScanning = false;
      this.renderAll();
    }
  }

  private applyKeepOneToGroups(): void {
    const keepOne = Boolean(this.settings?.keepOneDuplicate);
    for (const g of this.groups) {
      const total = getGroupTotalUnits(g);
      if (keepOne) {
        g.quantityToSell = Math.max(1, total - 1);
      } else {
        g.quantityToSell = total;
      }
    }
  }

  private getFilteredGroups(): ItemGroup[] {
    const q = this.searchQuery;
    const qf = this.quickFilter;

    const filtered = this.groups.filter((g) => {
      if (qf === 'commodity' && !g.commodity) return false;
      if (qf === 'priced' && !g.quote && g.manualBuyerPriceCents === null) return false;
      if (qf === 'modified' && !g.hasModifier) return false;
      if (qf === 'with_cost' && (g.costPriceCny === null || g.costPriceCny <= 0)) return false;

      if (q) {
        return (
          g.displayName.toLowerCase().includes(q) ||
          g.marketHashName.toLowerCase().includes(q) ||
          g.typeText.toLowerCase().includes(q)
        );
      }
      return true;
    });

    if (this.sortMode === 'default') {
      return filtered;
    }

    const fx = this.getEffectiveFxRate();
    const unitPrice = (g: ItemGroup): number | null => {
      const calc = this.getEffectivePrice(g);
      return calc ? calc.buyerPaysCents : g.quote?.lowestSellCents ?? null;
    };
    const groupBalanceRatio = (g: ItemGroup): number | null => {
      if (!g.costPriceCny || g.costPriceCny <= 0) return null;
      const calc = this.getEffectivePrice(g);
      const sellerCny = calc ? centsToCnyYuan(calc.sellerReceivesCents, fx) : null;
      const br = calculateBalanceRatio(g.costPriceCny, sellerCny);
      return br ? br.ratio : null;
    };
    const buySellSpread = (g: ItemGroup): number | null => {
      const sell = g.quote?.lowestSellCents ?? null;
      const buy = g.quote?.highestBuyCents ?? null;
      if (!sell || sell <= 0 || !buy || buy <= 0) return null;
      return buy / sell;
    };

    const sorted = [...filtered];
    sorted.sort((a, b) => {
      switch (this.sortMode) {
        case 'price_desc': {
          const pa = unitPrice(a);
          const pb = unitPrice(b);
          if (pa === null && pb === null) return 0;
          if (pa === null) return 1;
          if (pb === null) return -1;
          return pb - pa;
        }
        case 'price_asc': {
          const pa = unitPrice(a);
          const pb = unitPrice(b);
          if (pa === null && pb === null) return 0;
          if (pa === null) return 1;
          if (pb === null) return -1;
          return pa - pb;
        }
        case 'total_desc': {
          const pa = unitPrice(a);
          const pb = unitPrice(b);
          const ta = pa !== null ? pa * getGroupTotalUnits(a) : null;
          const tb = pb !== null ? pb * getGroupTotalUnits(b) : null;
          if (ta === null && tb === null) return 0;
          if (ta === null) return 1;
          if (tb === null) return -1;
          return tb - ta;
        }
        case 'ratio_asc': {
          const ra = groupBalanceRatio(a);
          const rb = groupBalanceRatio(b);
          if (ra === null && rb === null) return 0;
          if (ra === null) return 1;
          if (rb === null) return -1;
          return ra - rb;
        }
        case 'spread_desc': {
          const sa = buySellSpread(a);
          const sb = buySellSpread(b);
          if (sa === null && sb === null) return 0;
          if (sa === null) return 1;
          if (sb === null) return -1;
          return sb - sa;
        }
        case 'name_asc':
          return a.displayName.localeCompare(b.displayName, 'zh-CN');
        default:
          return 0;
      }
    });

    return sorted;
  }

  private selectFiltered(mode: 'all' | 'duplicates' | 'invert' | 'none'): void {
    const visible = this.getFilteredGroups();
    const skipModified = Boolean(this.settings?.skipModified);

    for (const g of visible) {
      const totalUnits = getGroupTotalUnits(g);
      if (mode === 'none') {
        g.selected = false;
      } else if (mode === 'all') {
        g.selected = !(skipModified && g.hasModifier);
        if (g.selected && this.settings?.keepOneDuplicate && totalUnits <= 1) {
          g.selected = false;
        }
      } else if (mode === 'duplicates') {
        if (totalUnits > 1 && !(skipModified && g.hasModifier)) {
          g.selected = true;
          g.quantityToSell = totalUnits - 1;
        } else {
          g.selected = false;
        }
      } else if (mode === 'invert') {
        g.selected = !g.selected;
      }
    }

    this.renderTable();
    this.renderSummary();
  }

  private getCustomPriceOptions(): CustomPriceOptions | undefined {
    if (!this.settings) return undefined;
    return {
      mode: this.settings.customPriceMode,
      fixedPriceCents: this.settings.customFixedPriceCents,
      offsetCents: this.settings.customOffsetCents,
      percent: this.settings.customPercent,
      roundToWholeUnits: this.settings.roundToWholeUnits,
      antiUndercutSkip: this.settings.antiUndercutSkip,
      antiUndercutMaxQty: this.settings.antiUndercutMaxQty,
      antiUndercutMinGapPercent: this.settings.antiUndercutMinGapPercent,
    };
  }

  private getGroupUndercut(group: ItemGroup) {
    if (!this.settings || !group.quote) return null;
    return detectPriceUndercut(group.quote, this.wallet, {
      maxQty: this.settings.antiUndercutMaxQty,
      minGapPercent: this.settings.antiUndercutMinGapPercent,
    });
  }

  private getEffectiveFxRate(): number | null {
    if (this.wallet.currencyCode === 'CNY') return 1;
    if (this.settings && this.settings.manualFxRateToCny > 0) {
      return this.settings.manualFxRateToCny;
    }
    return this.fxRate?.rateToCny ?? null;
  }

  private getEffectivePrice(group: ItemGroup): CalculatedListingPrice | null {
    if (!this.settings) return null;
    return resolveStrategyPrice(
      this.settings.strategy,
      group.quote,
      group.manualBuyerPriceCents,
      group.publisherFeePercent,
      this.wallet,
      this.getCustomPriceOptions(),
    );
  }

  private toggleGroupDepthDrawer(group: ItemGroup): void {
    if (this.expandedGroupKeys.has(group.groupKey)) {
      this.expandedGroupKeys.delete(group.groupKey);
      this.updateGroupRowDom(group);
      return;
    }
    this.expandedGroupKeys.add(group.groupKey);
    this.updateGroupRowDom(group);

    const hasLevels =
      (group.quote?.sellOrderLevels?.length ?? 0) > 0 ||
      (group.quote?.buyOrderLevels?.length ?? 0) > 0;
    if (!hasLevels && group.priceStatus !== 'loading' && !this.task.isBusy) {
      void this.fetchSingleGroupPrice(group, false);
    }
  }

  private renderGroupDepthDrawerRow(
    g: ItemGroup,
    undercut: ReturnType<BatchListerUI['getGroupUndercut']>,
    busy: boolean,
  ): string {
    const q = g.quote;
    const sellLevels = q?.sellOrderLevels ?? [];
    const buyLevels = q?.buyOrderLevels ?? [];
    const forceWhole = Boolean(this.settings?.roundToWholeUnits);
    const step = this.wallet.zeroDecimal || forceWhole ? 100 : 1;
    const minBuyer = getMinimumBuyerPriceCents(g.publisherFeePercent, this.wallet, forceWhole);
    const marketUrl = `https://steamcommunity.com/market/listings/${g.appid}/${encodeURIComponent(g.marketHashName)}`;

    const lowestSell = q?.lowestSellCents ?? null;
    const highestBuy = q?.highestBuyCents ?? null;
    const lowestMinus1 =
      lowestSell !== null ? Math.max(minBuyer, lowestSell - step) : null;
    const anchorCents =
      undercut && undercut.source === 'orderbook' ? undercut.anchorPriceCents : null;

    let bodyHtml: string;
    if (g.priceStatus === 'loading') {
      bodyHtml = `<div class="smbl-muted" style="padding:8px 0;">正在拉取 Steam 市场出售与购买深度盘口（前 10 档）...</div>`;
    } else if (sellLevels.length === 0 && buyLevels.length === 0) {
      bodyHtml = `
        <div class="smbl-muted" style="padding:6px 0;">
          暂无完整盘口深度数据${q?.source === 'overview' ? '（当前仅查了概览价）' : ''}，请点击右上角「🔄 刷新盘口」获取。
        </div>
      `;
    } else {
      const renderRows = (
        levels: NonNullable<typeof q>['sellOrderLevels'],
        isSell: boolean,
      ): string => {
        if (!levels || levels.length === 0) {
          return `<tr><td colspan="2" class="smbl-muted" style="text-align:center;">暂无挂单</td></tr>`;
        }
        return levels
          .slice(0, 10)
          .map((lv, idx) => {
            let rowCls = 'smbl-ob-clickable';
            let tag = '';
            if (isSell && undercut?.source === 'orderbook' && undercut.anchorTierIndex !== null) {
              if (idx < undercut.anchorTierIndex) {
                rowCls += ' smbl-ob-bait';
                tag = ' ⚠';
              } else if (idx === undercut.anchorTierIndex) {
                rowCls += ' smbl-ob-anchor';
                tag = ' ★';
              }
            }
            return `
              <tr class="${rowCls}" data-ob-price-cents="${lv.priceCents}" title="点击直接采用 ${escapeHtml(formatCents(lv.priceCents, this.wallet))} 作为此物品标价">
                <td style="text-align:left;">${escapeHtml(formatCents(lv.priceCents, this.wallet))}${tag}</td>
                <td style="text-align:right;">${lv.tierQty}</td>
              </tr>
            `;
          })
          .join('');
      };

      bodyHtml = `
        <div class="smbl-orderbook-grid">
          <div class="smbl-ob-col">
            <div class="smbl-ob-title">出售</div>
            <table class="smbl-ob-table">
              <thead>
                <tr>
                  <th style="text-align:left;">价格</th>
                  <th style="text-align:right;">数量</th>
                </tr>
              </thead>
              <tbody>${renderRows(sellLevels, true)}</tbody>
            </table>
          </div>
          <div class="smbl-ob-col">
            <div class="smbl-ob-title smbl-ob-buy">购买</div>
            <table class="smbl-ob-table">
              <thead>
                <tr>
                  <th style="text-align:left;">价格</th>
                  <th style="text-align:right;">数量</th>
                </tr>
              </thead>
              <tbody>${renderRows(buyLevels, false)}</tbody>
            </table>
          </div>
        </div>
      `;
    }

    const quickBtns: string[] = [];
    if (highestBuy !== null) {
      quickBtns.push(
        `<button type="button" class="smbl-quick-price-btn" data-action="quick-price" data-price-cents="${highestBuy}" title="按最高求购价秒出" ${busy ? 'disabled' : ''}>秒出 ${escapeHtml(formatCents(highestBuy, this.wallet))}</button>`,
      );
    }
    if (lowestMinus1 !== null && lowestMinus1 !== lowestSell) {
      quickBtns.push(
        `<button type="button" class="smbl-quick-price-btn" data-action="quick-price" data-price-cents="${lowestMinus1}" title="比最低卖价低一档抢排第一" ${busy ? 'disabled' : ''}>低一档 ${escapeHtml(formatCents(lowestMinus1, this.wallet))}</button>`,
      );
    }
    if (lowestSell !== null) {
      quickBtns.push(
        `<button type="button" class="smbl-quick-price-btn" data-action="quick-price" data-price-cents="${lowestSell}" title="跟随当前最低卖价" ${busy ? 'disabled' : ''}>最低卖 ${escapeHtml(formatCents(lowestSell, this.wallet))}</button>`,
      );
    }
    if (anchorCents !== null && anchorCents !== lowestSell) {
      quickBtns.push(
        `<button type="button" class="smbl-quick-price-btn smbl-qp-anchor" data-action="quick-price" data-price-cents="${anchorCents}" title="跳过前排疑似压价单，按主力档定价" ${busy ? 'disabled' : ''}>🛡 主力档 ${escapeHtml(formatCents(anchorCents, this.wallet))}</button>`,
      );
    }

    return `
      <tr class="smbl-depth-drawer-row" data-group-key="${escapeHtml(g.groupKey)}">
        <td colspan="10">
          <div class="smbl-depth-drawer">
            <div class="smbl-depth-drawer-head">
              <div>
                <span>起始价格：<strong>${escapeHtml(formatCents(lowestSell, this.wallet))}</strong></span>
                <span style="margin-left:12px;">最高求购：<strong>${escapeHtml(formatCents(highestBuy, this.wallet))}</strong></span>
                ${q?.volume ? `<span style="margin-left:12px;">24h 成交：<strong>${escapeHtml(q.volume)}</strong> 件</span>` : ''}
                <span class="smbl-muted" style="margin-left:12px;">（点击任意价位行可直接设为上架标价）</span>
              </div>
              <div style="display:flex;align-items:center;gap:8px;">
                <a href="${escapeHtml(marketUrl)}" target="_blank" rel="noopener noreferrer" class="smbl-btn smbl-btn-ghost" style="padding:2px 8px;font-size:11.5px;text-decoration:none;">在社区市场查看 ↗</a>
                <button type="button" class="smbl-btn" data-action="fetch-one" style="padding:2px 8px;font-size:11.5px;" ${busy ? 'disabled' : ''}>🔄 刷新盘口</button>
              </div>
            </div>
            ${bodyHtml}
            ${quickBtns.length > 0 ? `<div class="smbl-ob-quick-bar"><span class="smbl-muted" style="font-size:11.5px;">快捷定价：</span>${quickBtns.join('')}</div>` : ''}
          </div>
        </td>
      </tr>
    `;
  }

  private async fetchSingleGroupPrice(group: ItemGroup, forceRefresh: boolean): Promise<void> {
    if (this.task.isBusy || !this.settings) return;
    group.priceStatus = 'loading';
    this.updateGroupRowDom(group);

    try {
      const quote = await fetchMarketQuote(group.appid, group.marketHashName, this.wallet, {
        includeBuyOrder: true,
        forceRefresh,
        onRateLimit: (waitMs, attempt) => {
          this.addLog('warn', `触发 Steam 限流 (429)，第 ${attempt} 次退避等待 ${(waitMs / 1000).toFixed(1)}s...`);
        },
      });
      group.quote = quote;
      group.priceStatus = 'ready';
      this.addLog(
        'ok',
        `[${group.displayName}] 最低卖价 ${formatCents(quote.lowestSellCents, this.wallet)} / 最高求购 ${formatCents(quote.highestBuyCents, this.wallet)}`,
      );
    } catch (err) {
      group.priceStatus = 'error';
      const msg = err instanceof Error ? err.message : String(err);
      this.addLog('err', `[${group.displayName}] 查价失败：${msg}`);
    } finally {
      this.updateGroupRowDom(group);
      this.renderSummary();
    }
  }

  private async runBatchPriceFetch(forceRefresh: boolean): Promise<void> {
    if (this.task.isBusy || !this.settings) return;

    const selected = this.groups.filter((g) => g.selected);
    const targets = selected.length > 0 ? selected : this.getFilteredGroups();
    if (targets.length === 0) {
      this.addLog('warn', '当前没有可查价的物品');
      return;
    }

    const uniqueKeyToGroups = new Map<string, ItemGroup[]>();
    for (const g of targets) {
      const key = `${g.appid}:${g.marketHashName}`;
      const list = uniqueKeyToGroups.get(key) || [];
      list.push(g);
      uniqueKeyToGroups.set(key, list);
    }

    const entries = Array.from(uniqueKeyToGroups.values());
    const includeBuyOrder = true;
    const settings = this.settings;

    this.addLog(
      'info',
      `开始批量查价：共 ${entries.length} 种唯一物品（完整挂单簿 · 含防压价深度分析，已缓存项将自动零延迟复用）`,
    );

    let successCount = 0;
    let cachedHitCount = 0;
    let failCount = 0;

    await this.task.runQueue({
      mode: 'pricing',
      items: entries,
      initialLabel: '正在批量查价（含卖单深度与求购）...',
      circuitBreakerMax429: settings.circuitBreakerMax429,
      getDelayMs: () => computeNextPriceDelayMs(settings),
      onCircuitBreakerTrip: (consecutiveCount) => ({
        progressLabel: `🛑 熔断暂停：连续 ${consecutiveCount} 次 429 限流`,
        onTripped: () => {
          this.addLog(
            'warn',
            `🛑 429 熔断保护触发：查价连续遭遇 ${consecutiveCount} 次限流，已自动暂停！建议冷却 2~5 分钟后再点击“继续”`,
          );
        },
      }),
      executeItem: async (groupBatch, _idx, signal, setProgressLabel) => {
        const sample = groupBatch[0];

        // Fast-path: zero-delay instant cache reuse when not forceRefresh
        if (!forceRefresh) {
          const cached =
            (sample.priceStatus === 'ready' && sample.quote ? sample.quote : null) ||
            getCachedMarketQuote(sample.appid, sample.marketHashName, this.wallet, includeBuyOrder);
          if (cached) {
            for (const g of groupBatch) {
              g.quote = cached;
              g.priceStatus = 'ready';
              this.updateGroupRowDom(g);
            }
            successCount += 1;
            cachedHitCount += 1;
            setProgressLabel(`已复用缓存行情：${sample.displayName}`);
            return { skipDelay: true };
          }
        }

        for (const g of groupBatch) {
          g.priceStatus = 'loading';
          this.updateGroupRowDom(g);
        }
        setProgressLabel(`查价中：${sample.displayName}`);

        try {
          const quote = await fetchMarketQuote(sample.appid, sample.marketHashName, this.wallet, {
            includeBuyOrder,
            forceRefresh,
            signal,
            onRateLimit: (waitMs, attempt) => {
              setProgressLabel(`触发 429 限流，冷却 ${(waitMs / 1000).toFixed(1)}s (重试 ${attempt})...`);
              this.addLog(
                'warn',
                `查价触发 Steam 429 限流，自动等待 ${(waitMs / 1000).toFixed(1)}s 后重试`,
              );
            },
          });

          for (const g of groupBatch) {
            g.quote = quote;
            g.priceStatus = 'ready';
            this.updateGroupRowDom(g);
          }

          const detectedUndercut = detectPriceUndercut(quote, this.wallet, {
            maxQty: settings.antiUndercutMaxQty,
            minGapPercent: settings.antiUndercutMinGapPercent,
          });
          if (detectedUndercut) {
            if (detectedUndercut.source === 'orderbook') {
              this.addLog(
                'warn',
                `[疑似压价] ${sample.displayName}：最低 ${formatCents(detectedUndercut.lowestPriceCents, this.wallet)}（仅 ${detectedUndercut.undercutQty} 件），主力档 ${formatCents(detectedUndercut.anchorPriceCents, this.wallet)}（低 ${detectedUndercut.dropPercent.toFixed(1)}%）${settings.antiUndercutSkip ? ' → 已自动按主力档定价' : ''}`,
              );
            } else {
              this.addLog(
                'warn',
                `[低于中位价] ${sample.displayName}：最低 ${formatCents(detectedUndercut.lowestPriceCents, this.wallet)}，近期中位价 ${formatCents(detectedUndercut.anchorPriceCents, this.wallet)}（低 ${detectedUndercut.dropPercent.toFixed(1)}%）`,
              );
            }
          }
          successCount += 1;
          return {};
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            for (const g of groupBatch) {
              if (g.priceStatus === 'loading') {
                g.priceStatus = 'idle';
                this.updateGroupRowDom(g);
              }
            }
            throw err;
          }
          for (const g of groupBatch) {
            g.priceStatus = 'error';
            this.updateGroupRowDom(g);
          }
          failCount += 1;
          const msg = err instanceof Error ? err.message : String(err);
          this.addLog('err', `[${sample.displayName}] 查价失败：${msg}`);
          return { rateLimited: err instanceof SteamRateLimitError };
        }
      },
      onStepSettled: () => {
        this.renderSummary();
      },
      onCompleted: () => {
        this.addLog(
          'ok',
          `批量查价结束：成功 ${successCount} 项${cachedHitCount > 0 ? `（含缓存秒回 ${cachedHitCount} 项）` : ''}，失败 ${failCount} 项`,
        );
      },
      onAborted: (done, total) => {
        this.addLog('warn', `批量查价已手动停止（已完成 ${done}/${total}）`);
      },
      onError: (err) => {
        this.addLog('err', `批量查价异常中断：${err instanceof Error ? err.message : String(err)}`);
      },
      onStateChange: () => {
        this.renderTaskControls();
      },
    });

    if (this.sortMode !== 'default' || this.quickFilter !== 'all') {
      this.renderTable();
    }
    this.renderSummary();
  }

  private openOfficialMultisell(): void {
    const selectedCommodity = this.groups.filter((g) => g.selected && g.commodity);
    const pool =
      selectedCommodity.length > 0
        ? selectedCommodity
        : this.getFilteredGroups().filter((g) => g.commodity);

    if (pool.length === 0) {
      this.addLog(
        'warn',
        '当前库存未找到可走官方批量出售的大宗商品（如 CS2 箱子/胶囊、集换式卡牌等）；普通单件饰品请直接用“确认批量上架”',
      );
      return;
    }

    const primary = pool[0];
    const sameContext = pool.filter(
      (g) => g.appid === primary.appid && g.contextid === primary.contextid,
    );

    const entries = sameContext.map((g) => ({
      marketHashName: g.marketHashName,
      quantity: Math.max(1, Math.min(getGroupTotalUnits(g), g.quantityToSell)),
    }));

    const url = buildSteamMultisellUrl(primary.appid, primary.contextid, entries, 25);
    if (!url) return;

    const totalQty = entries.slice(0, 25).reduce((sum, e) => sum + e.quantity, 0);
    const truncated = entries.length > 25 ? `（超出单页上限，已取前 25 种）` : '';
    this.addLog(
      'ok',
      `正在打开 Steam 官方批量出售页（${Math.min(entries.length, 25)} 种大宗物品，共 ${totalQty} 件）${truncated}`,
    );

    const opened = window.open(url, '_blank');
    if (!opened) {
      window.location.href = url;
    }
  }

  private buildSellPlan(): {
    plan: FailedSellItem[];
    missingPriceGroups: ItemGroup[];
    modifiedCount: number;
    highValueCount: number;
    undercutSkippedCount: number;
    undercutRiskItems: Array<{ name: string; lowestCents: number; anchorCents: number; dropPercent: number; qtyText: string }>;
    abnormalLowItems: Array<{ name: string; buyerPaysCents: number; lowestSellCents: number; ratioPercent: number }>;
    costLossItems: Array<{ name: string; costCny: number; sellerCny: number; ratioFormatted: string }>;
    totalBuyerCents: number;
    totalSellerCents: number;
  } {
    const plan: FailedSellItem[] = [];
    const missingPriceGroups: ItemGroup[] = [];
    const undercutRiskItems: Array<{
      name: string;
      lowestCents: number;
      anchorCents: number;
      dropPercent: number;
      qtyText: string;
    }> = [];
    const abnormalLowItems: Array<{
      name: string;
      buyerPaysCents: number;
      lowestSellCents: number;
      ratioPercent: number;
    }> = [];
    const costLossItems: Array<{
      name: string;
      costCny: number;
      sellerCny: number;
      ratioFormatted: string;
    }> = [];
    let modifiedCount = 0;
    let highValueCount = 0;
    let undercutSkippedCount = 0;
    let totalBuyerCents = 0;
    let totalSellerCents = 0;

    const threshold = this.settings?.highValueThresholdCents ?? 10000;
    const lowWarnPct = this.settings?.lowPriceWarnPercent ?? 70;
    const fx = this.getEffectiveFxRate();
    const strategyUsesLowest =
      this.settings?.strategy === 'lowest_sell' ||
      this.settings?.strategy === 'lowest_sell_minus_1' ||
      (this.settings?.strategy === 'custom' &&
        (this.settings.customPriceMode === 'offset_lowest_sell' ||
          this.settings.customPriceMode === 'percent_lowest_sell'));

    for (const group of this.groups) {
      if (!group.selected) continue;
      const calc = this.getEffectivePrice(group);
      if (!calc) {
        missingPriceGroups.push(group);
        continue;
      }

      const totalAvailable = getGroupTotalUnits(group);
      const qty = Math.max(1, Math.min(totalAvailable, group.quantityToSell));
      if (group.hasModifier) modifiedCount += qty;
      if (isHighValueListing(calc.buyerPaysCents, threshold, this.wallet, fx)) {
        highValueCount += qty;
      }

      if (group.costPriceCny !== null && group.costPriceCny > 0) {
        const unitSellerCny = centsToCnyYuan(calc.sellerReceivesCents, fx);
        const br = calculateBalanceRatio(group.costPriceCny, unitSellerCny);
        if (br && unitSellerCny !== null && br.ratio > 1.0) {
          costLossItems.push({
            name: group.displayName,
            costCny: group.costPriceCny,
            sellerCny: unitSellerCny,
            ratioFormatted: br.formatted,
          });
        }
      }

      const undercut = this.getGroupUndercut(group);
      if (undercut && group.manualBuyerPriceCents === null && strategyUsesLowest) {
        if (undercut.source === 'orderbook' && this.settings?.antiUndercutSkip) {
          undercutSkippedCount += 1;
        } else {
          undercutRiskItems.push({
            name: group.displayName,
            lowestCents: undercut.lowestPriceCents,
            anchorCents: undercut.anchorPriceCents,
            dropPercent: undercut.dropPercent,
            qtyText:
              undercut.source === 'orderbook' && undercut.undercutQty !== null
                ? `前${undercut.undercutQty}件压价`
                : '低于中位价',
          });
        }
      }

      const lowCheck = checkAbnormalLowPrice(calc.buyerPaysCents, group.quote, lowWarnPct);
      if (lowCheck) {
        abnormalLowItems.push({
          name: group.displayName,
          buyerPaysCents: calc.buyerPaysCents,
          lowestSellCents: lowCheck.lowestSellCents,
          ratioPercent: lowCheck.ratioPercent,
        });
      }

      const activeStrategy: PricingStrategy = this.settings?.strategy ?? 'lowest_sell';
      const strategyLabel =
        group.manualBuyerPriceCents !== null
          ? '单行手动价'
          : getStrategyLabel(activeStrategy, this.getCustomPriceOptions());

      let remaining = qty;
      for (let i = 0; i < group.assets.length && remaining > 0; i += 1) {
        const asset = group.assets[i];
        const assetUnits = Math.max(1, asset.amount || 1);
        const sellUnits = Math.min(remaining, assetUnits);
        remaining -= sellUnits;

        plan.push({
          groupKey: group.groupKey,
          appid: asset.appid,
          appName: this.currentAppName,
          contextid: asset.contextid,
          assetid: asset.assetid,
          amount: sellUnits,
          marketHashName: group.marketHashName,
          displayName: group.displayName,
          buyerPaysCents: calc.buyerPaysCents,
          sellerReceivesCents: calc.sellerReceivesCents,
          costPriceCny: group.costPriceCny,
          strategy: activeStrategy,
          strategyLabel,
        });
        totalBuyerCents += calc.buyerPaysCents * sellUnits;
        totalSellerCents += calc.sellerReceivesCents * sellUnits;
      }
    }

    return {
      plan,
      missingPriceGroups,
      modifiedCount,
      highValueCount,
      undercutSkippedCount,
      undercutRiskItems,
      abnormalLowItems,
      costLossItems,
      totalBuyerCents,
      totalSellerCents,
    };
  }

  private openSellConfirmationModal(): void {
    if (this.task.isBusy || !this.settings) return;

    const ctx = resolveSteamPageContext();
    if (!ctx.sessionId) {
      this.addLog('err', '未检测到 Steam 会话 (sessionid)，请确认已登录 Steam 客户端并刷新库存页');
      return;
    }

    const summary = this.buildSellPlan();
    if (summary.plan.length === 0) {
      if (summary.missingPriceGroups.length > 0) {
        this.addLog(
          'warn',
          `已选中的 ${summary.missingPriceGroups.length} 组物品尚未查到可用价格（当前策略：${getStrategyLabel(this.settings.strategy, this.getCustomPriceOptions())}），请先点击“批量查价”或手动输入价格`,
        );
      } else {
        this.addLog('warn', '请先勾选至少一件要上架的物品');
      }
      return;
    }

    const modalBody = document.getElementById('smbl-modal-body');
    if (!modalBody) return;

    const fx = this.getEffectiveFxRate();
    const isNonCny = this.wallet.currencyCode !== 'CNY';

    const warnings: string[] = [];
    if (summary.missingPriceGroups.length > 0) {
      warnings.push(
        `有 ${summary.missingPriceGroups.length} 组已选物品缺少当前策略报价，本次将自动跳过。`,
      );
    }
    if (summary.modifiedCount > 0) {
      warnings.push(`注意：包含 ${summary.modifiedCount} 件带印花 / 改名 / 宝石等特殊修饰的物品！`);
    }
    if (summary.highValueCount > 0) {
      const threshDesc =
        this.wallet.currencyCode === 'CNY' || fx !== null
          ? formatCnyYuan(this.settings.highValueThresholdCents / 100)
          : formatCents(this.settings.highValueThresholdCents, this.wallet);
      warnings.push(
        `高价提醒：包含 ${summary.highValueCount} 件单价达到或超过 ${threshDesc} 的物品！`,
      );
    }

    const previewMap = new Map<
      string,
      { name: string; count: number; buyer: number; seller: number; costCny: number | null }
    >();
    for (const item of summary.plan) {
      const existing = previewMap.get(item.groupKey);
      if (existing) {
        existing.count += item.amount;
      } else {
        const g = this.groupMap.get(item.groupKey);
        previewMap.set(item.groupKey, {
          name: item.displayName,
          count: item.amount,
          buyer: item.buyerPaysCents,
          seller: item.sellerReceivesCents,
          costCny: g?.costPriceCny ?? null,
        });
      }
    }

    const totalPlannedUnits = summary.plan.reduce((s, it) => s + it.amount, 0);
    const totalBuyerCny = centsToCnyYuan(summary.totalBuyerCents, fx);
    const totalSellerCny = centsToCnyYuan(summary.totalSellerCents, fx);

    let costCoveredCostCny = 0;
    let costCoveredSellerCny = 0;
    for (const r of previewMap.values()) {
      if (r.costCny !== null && r.costCny > 0) {
        const netYuan = centsToCnyYuan(r.seller, fx);
        if (netYuan !== null && netYuan > 0) {
          costCoveredCostCny += r.costCny * r.count;
          costCoveredSellerCny += netYuan * r.count;
        }
      }
    }
    const overallRatio = calculateBalanceRatio(costCoveredCostCny, costCoveredSellerCny);

    const previewRows = Array.from(previewMap.values()).slice(0, 60);
    const moreCount = previewMap.size - previewRows.length;

    const pacingDesc = this.settings.humanMode
      ? `🛡 拟真随机 ${(this.settings.sellDelayMinMs / 1000).toFixed(1)}~${(this.settings.sellDelayMaxMs / 1000).toFixed(1)}s${
          this.settings.batchRestEvery > 0
            ? ` · 每 ${this.settings.batchRestEvery} 件休眠 ${this.settings.batchRestMinSec}~${this.settings.batchRestMaxSec}s`
            : ''
        }${this.settings.circuitBreakerMax429 > 0 ? ` · 连续 ${this.settings.circuitBreakerMax429} 次 429 自动熔断` : ''}`
      : `固定间隔 ${this.settings.sellDelayMs}ms`;

    const fxLine =
      isNonCny && fx !== null
        ? `<div style="margin-top:4px;font-size:12px;color:#93e2ff;">当前汇率：1 ${escapeHtml(this.wallet.currencyCode)} = ¥${fx.toFixed(4)}${this.fxRate ? `（${escapeHtml(this.fxRate.date)} · ${escapeHtml(this.fxRate.source)}）` : ''}</div>`
        : '';

    modalBody.innerHTML = `
      <div>当前库存：<strong>${escapeHtml(this.currentAppName)}</strong> ｜ 定价策略：<strong>${escapeHtml(getStrategyLabel(this.settings.strategy, this.getCustomPriceOptions()))}</strong></div>
      <div style="margin-top:4px;font-size:12px;color:#86efac;">防风控节奏：${escapeHtml(pacingDesc)}</div>
      ${fxLine}
      <div style="margin-top:6px;">
        即将上架：<strong>${totalPlannedUnits}</strong> 件 ｜
        预计买家总付：<strong class="smbl-price-sell">${escapeHtml(formatCents(summary.totalBuyerCents, this.wallet))}</strong>${isNonCny && totalBuyerCny !== null ? ` <span class="smbl-muted">(≈${escapeHtml(formatCnyYuan(totalBuyerCny))})</span>` : ''} ｜
        预计实收总额：<strong class="smbl-price-net">${escapeHtml(formatCents(summary.totalSellerCents, this.wallet))}</strong>${isNonCny && totalSellerCny !== null ? ` <span class="smbl-muted">(≈${escapeHtml(formatCnyYuan(totalSellerCny))})</span>` : ''}
      </div>
      ${
        overallRatio
          ? `<div style="margin-top:4px;font-size:12.5px;">
              已填成本合计：<strong>${escapeHtml(formatCnyYuan(costCoveredCostCny))}</strong> ｜
              对应实收：<strong>${escapeHtml(formatCnyYuan(costCoveredSellerCny))}</strong> ｜
              综合余额率：<strong class="${getBalanceRatioClass(overallRatio.ratio)}">${overallRatio.formatted}</strong>
            </div>`
          : ''
      }
      ${
        summary.undercutSkippedCount > 0
          ? `<div style="margin-top:6px;font-size:12px;color:#86efac;">🛡 防压价已生效：自动跳过 ${summary.undercutSkippedCount} 组疑似压价挂单，已按主力参考档定价。</div>`
          : ''
      }
      ${
        summary.costLossItems.length > 0
          ? `<div style="margin-top:8px;padding:8px 10px;border-radius:4px;background:rgba(220,38,38,0.18);border:1px solid rgba(248,113,113,0.55);color:#fecaca;">
              <div><strong>💸 成本倒挂预警（共 ${summary.costLossItems.length} 组预计实收低于填报成本价，余额率 &gt; 1.000）：</strong></div>
              ${summary.costLossItems
                .slice(0, 5)
                .map(
                  (it) =>
                    `<div style="font-size:12px;margin-top:2px;">• ${escapeHtml(it.name)}：成本 ${escapeHtml(formatCnyYuan(it.costCny))} &gt; 实收 ${escapeHtml(formatCnyYuan(it.sellerCny))}（余额率 ${escapeHtml(it.ratioFormatted)}）</div>`,
                )
                .join('')}
              ${
                summary.costLossItems.length > 5
                  ? `<div style="font-size:11.5px;margin-top:2px;">... 其余 ${summary.costLossItems.length - 5} 组请仔细核对</div>`
                  : ''
              }
            </div>`
          : ''
      }
      ${
        summary.undercutRiskItems.length > 0
          ? `<div style="margin-top:8px;padding:8px 10px;border-radius:4px;background:rgba(217,119,6,0.18);border:1px solid rgba(251,191,36,0.55);color:#fde68a;">
              <div><strong>⚠ 疑似压价提醒（共 ${summary.undercutRiskItems.length} 组当前按低价档挂出，请留意）：</strong></div>
              ${summary.undercutRiskItems
                .slice(0, 6)
                .map(
                  (it) =>
                    `<div style="font-size:12px;margin-top:2px;">• ${escapeHtml(it.name)}：最低 ${escapeHtml(formatCents(it.lowestCents, this.wallet))}（${escapeHtml(it.qtyText)}，比主力/中位 ${escapeHtml(formatCents(it.anchorCents, this.wallet))} 低 ${it.dropPercent.toFixed(1)}%）</div>`,
                )
                .join('')}
            </div>`
          : ''
      }
      ${
        summary.abnormalLowItems.length > 0
          ? `<div style="margin-top:8px;padding:8px 10px;border-radius:4px;background:rgba(220,38,38,0.18);border:1px solid rgba(248,113,113,0.55);color:#fecaca;">
              <div><strong>🚨 异常低价拦截警告（共 ${summary.abnormalLowItems.length} 组低于市场最低价的 ${this.settings.lowPriceWarnPercent}%）：</strong></div>
              ${summary.abnormalLowItems
                .slice(0, 6)
                .map(
                  (it) =>
                    `<div style="font-size:12px;margin-top:2px;">• ${escapeHtml(it.name)}：计划标价 ${escapeHtml(formatCents(it.buyerPaysCents, this.wallet))}（仅为最低卖价 ${escapeHtml(formatCents(it.lowestSellCents, this.wallet))} 的 ${it.ratioPercent}%）</div>`,
                )
                .join('')}
              ${
                summary.abnormalLowItems.length > 6
                  ? `<div style="font-size:11.5px;margin-top:2px;">... 其余 ${summary.abnormalLowItems.length - 6} 组请仔细核对</div>`
                  : ''
              }
            </div>`
          : ''
      }
      ${
        warnings.length > 0
          ? `<div style="margin-top:8px;padding:8px 10px;border-radius:4px;background:rgba(217,119,6,0.16);border:1px solid rgba(251,191,36,0.45);color:#fde68a;">
              ${warnings.map((w) => `<div>⚠ ${escapeHtml(w)}</div>`).join('')}
            </div>`
          : ''
      }
      <div class="smbl-modal-list">
        ${previewRows
          .map((r) => {
            const sellerCny = centsToCnyYuan(r.seller, fx);
            const ratioObj = calculateBalanceRatio(r.costCny, sellerCny);
            const cnyPart =
              isNonCny && sellerCny !== null ? ` (实收≈${formatCnyYuan(sellerCny)})` : '';
            const ratioPart = ratioObj ? ` · 余额率 ${ratioObj.formatted}` : '';
            return `
          <div class="smbl-modal-row">
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(r.name)} × ${r.count}</span>
            <span class="smbl-num" style="flex-shrink:0;">
              标价 ${escapeHtml(formatCents(r.buyer, this.wallet))} / 实收 ${escapeHtml(formatCents(r.seller, this.wallet))}${escapeHtml(cnyPart + ratioPart)}
            </span>
          </div>`;
          })
          .join('')}
        ${moreCount > 0 ? `<div class="smbl-muted" style="padding-top:4px;">... 其余 ${moreCount} 组已省略</div>` : ''}
      </div>
      <div class="smbl-muted" style="margin-top:8px;font-size:12px;">
        提示：触发 Steam 安全规则的挂单提交后会进入手机 Steam Guard 令牌确认队列，请在手机端统一确认。
      </div>
    `;

    this.pendingSellPlan = summary.plan;
    this.modalEl?.classList.add('smbl-open');
  }

  private async runBatchSell(): Promise<void> {
    const { plan } = this.buildSellPlan();
    if (plan.length === 0) return;
    await this.executeSellPlan(plan);
  }

  private async runRetryFailedQueue(): Promise<void> {
    if (this.failedQueue.length === 0 || this.task.isBusy) return;
    const retryItems = [...this.failedQueue];
    this.failedQueue = [];
    await this.executeSellPlan(retryItems);
  }

  private async executeSellPlan(plan: FailedSellItem[]): Promise<void> {
    if (!this.settings || plan.length === 0) return;
    const settings = this.settings;
    const ctx = resolveSteamPageContext();
    const sessionId = ctx.sessionId;
    if (!sessionId) {
      this.addLog('err', '缺少 Steam sessionid，无法上架');
      return;
    }

    const modeLog = settings.humanMode
      ? `🛡 拟真模式 ${(settings.sellDelayMinMs / 1000).toFixed(1)}~${(settings.sellDelayMaxMs / 1000).toFixed(1)}s`
      : `固定间隔 ${settings.sellDelayMs}ms`;
    this.addLog('info', `开始批量上架：共 ${plan.length} 笔挂单（${modeLog}）`);

    let listedDirect = 0;
    let listedNeedConfirm = 0;
    const newFailed: FailedSellItem[] = [];

    try {
      await this.task.runQueue({
        mode: 'selling',
        items: plan,
        initialLabel: '正在批量上架...',
        circuitBreakerMax429: settings.circuitBreakerMax429,
        getDelayMs: () => computeNextSellDelayMs(settings),
        getWaitLabel: (waitMs) =>
          settings.humanMode ? `🛡 等待下一次上架 (${(waitMs / 1000).toFixed(1)}s)...` : null,
        batchRest:
          settings.humanMode && settings.batchRestEvery > 0
            ? {
                every: settings.batchRestEvery,
                getRestMs: () => computeBatchRestMs(settings),
                onRestStart: (every, restSec) => {
                  this.addLog(
                    'info',
                    `🛡 拟真分批休眠：本批已上架 ${every} 笔，自动休息 ${restSec}s（期间可到手机端确认令牌，或点“跳过休眠”）`,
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
              `🛑 429 熔断保护触发：上架连续遭遇 ${consecutiveCount} 次 Steam 限流，已自动暂停队列！建议冷却 3~5 分钟后再点击“继续”`,
            );
          },
        }),
        executeItem: async (item, idx, signal, setProgressLabel) => {
          setProgressLabel(`上架中 (${idx + 1}/${plan.length})：${item.displayName}`);

          const res = await listItemOnMarket({
            sessionId,
            appid: item.appid,
            contextid: item.contextid,
            assetid: item.assetid,
            amount: item.amount,
            sellerReceivesCents: item.sellerReceivesCents,
            signal,
            onRateLimit: (waitMs, attempt) => {
              setProgressLabel(`上架触发限流，冷却 ${(waitMs / 1000).toFixed(1)}s (重试 ${attempt})...`);
              this.addLog('warn', `上架触发 Steam 限流，等待 ${(waitMs / 1000).toFixed(1)}s 后重试`);
            },
          });

          if (res.ok) {
            const fx = this.getEffectiveFxRate();
            const netCny = centsToCnyYuan(item.sellerReceivesCents, fx);
            const cnyNote =
              this.wallet.currencyCode !== 'CNY' && netCny !== null
                ? ` ≈ ${formatCnyYuan(netCny)}`
                : '';
            const qtyNote = item.amount > 1 ? ` ×${item.amount}` : '';
            if (res.requiresConfirmation) {
              listedNeedConfirm += 1;
              this.addLog(
                'ok',
                `[待令牌确认] ${item.displayName}${qtyNote} | 标价 ${formatCents(item.buyerPaysCents, this.wallet)} / 实收 ${formatCents(item.sellerReceivesCents, this.wallet)}${cnyNote} (price=${item.sellerReceivesCents})`,
              );
            } else {
              listedDirect += 1;
              this.addLog(
                'ok',
                `[已上架] ${item.displayName}${qtyNote} | 标价 ${formatCents(item.buyerPaysCents, this.wallet)} / 实收 ${formatCents(item.sellerReceivesCents, this.wallet)}${cnyNote} (price=${item.sellerReceivesCents})`,
              );
            }
            const record = createHistoryRecord({
              appid: item.appid,
              appName: item.appName,
              contextid: item.contextid,
              assetid: item.assetid,
              marketHashName: item.marketHashName,
              displayName: item.displayName,
              amount: item.amount,
              wallet: this.wallet,
              buyerPaysCents: item.buyerPaysCents,
              sellerReceivesCents: item.sellerReceivesCents,
              fxRateToCny: fx,
              costPriceCny: item.costPriceCny,
              strategy: item.strategy,
              strategyLabel: item.strategyLabel,
            });
            this.historyRecords.unshift(record);
            this.scheduleHistorySave();
            this.historyView.renderTabBadge();
            this.removeSoldAssetFromGroups(item.groupKey, item.assetid, item.amount);
            return { countForBatchRest: true };
          }

          newFailed.push(item);
          this.addLog('err', `[失败] ${item.displayName}：${res.message}`);
          return { rateLimited: res.rateLimited };
        },
        onStepSettled: () => {
          this.renderAppCountBadge();
          this.renderSummary();
        },
        onCompleted: () => {
          this.addLog(
            'ok',
            `批量上架完成：直接上架 ${listedDirect} 笔，待手机令牌确认 ${listedNeedConfirm} 笔，失败 ${newFailed.length} 笔`,
          );
          if (listedNeedConfirm > 0) {
            this.addLog('warn', `请在手机 Steam App -> 确认 中统一确认这 ${listedNeedConfirm} 条挂单`);
          }
        },
        onAborted: (done, total) => {
          this.addLog('warn', `批量上架已停止（已处理 ${done}/${total}）`);
        },
        onError: (err) => {
          this.addLog('err', `批量上架异常中断：${err instanceof Error ? err.message : String(err)}`);
        },
        onStateChange: () => {
          this.renderTaskControls();
        },
      });
    } finally {
      await this.flushHistorySave();
      this.failedQueue = newFailed;
      this.renderAll();
    }
  }

  private removeSoldAssetFromGroups(groupKey: string, assetid: string, soldAmount = 1): void {
    const group = this.groupMap.get(groupKey);
    if (!group) return;

    const targetAsset = group.assets.find((a) => a.assetid === assetid);
    if (targetAsset) {
      targetAsset.amount = Math.max(0, (targetAsset.amount || 1) - Math.max(1, soldAmount));
    }
    group.assets = group.assets.filter((a) => (a.amount ?? 1) > 0);

    const totalRemaining = getGroupTotalUnits(group);
    if (group.assets.length === 0 || totalRemaining <= 0) {
      this.groupMap.delete(groupKey);
      this.expandedGroupKeys.delete(groupKey);
      const idx = this.groups.indexOf(group);
      if (idx !== -1) this.groups.splice(idx, 1);
      this.removeGroupRowsFromDom(groupKey);
    } else {
      if (group.quantityToSell > totalRemaining) {
        group.quantityToSell = totalRemaining;
      }
      this.updateGroupRowDom(group);
    }
  }

  private addLog(level: LogLevel, text: string): void {
    this.logger.add(level, text);
  }

  private syncSettingsControls(): void {
    if (!this.settings) return;
    const humanMode = document.getElementById('smbl-opt-human-mode') as HTMLInputElement | null;
    const humanRangeWrap = document.getElementById('smbl-human-range-wrap');
    const fixedSellWrap = document.getElementById('smbl-fixed-sell-wrap');
    const sellMin = document.getElementById('smbl-opt-sell-min') as HTMLInputElement | null;
    const sellMax = document.getElementById('smbl-opt-sell-max') as HTMLInputElement | null;
    const restEvery = document.getElementById('smbl-opt-rest-every') as HTMLInputElement | null;
    const restMin = document.getElementById('smbl-opt-rest-min') as HTMLInputElement | null;
    const restMax = document.getElementById('smbl-opt-rest-max') as HTMLInputElement | null;
    const lowWarn = document.getElementById('smbl-opt-low-warn') as HTMLInputElement | null;
    const wholeUnits = document.getElementById('smbl-opt-whole-units') as HTMLInputElement | null;
    const antiUndercut = document.getElementById('smbl-opt-anti-undercut') as HTMLInputElement | null;
    const undercutQty = document.getElementById('smbl-opt-undercut-qty') as HTMLInputElement | null;
    const undercutGap = document.getElementById('smbl-opt-undercut-gap') as HTMLInputElement | null;
    const skipMod = document.getElementById('smbl-opt-skip-mod') as HTMLInputElement | null;
    const keepOne = document.getElementById('smbl-opt-keep-one') as HTMLInputElement | null;
    const threshold = document.getElementById('smbl-opt-threshold') as HTMLInputElement | null;
    const priceDelay = document.getElementById('smbl-opt-price-delay') as HTMLInputElement | null;
    const sellDelay = document.getElementById('smbl-opt-sell-delay') as HTMLInputElement | null;

    if (humanMode) humanMode.checked = this.settings.humanMode;
    if (humanRangeWrap) humanRangeWrap.style.display = this.settings.humanMode ? 'inline-flex' : 'none';
    if (fixedSellWrap) fixedSellWrap.style.display = this.settings.humanMode ? 'none' : 'inline-flex';
    if (sellMin) sellMin.value = String(this.settings.sellDelayMinMs);
    if (sellMax) sellMax.value = String(this.settings.sellDelayMaxMs);
    if (restEvery) restEvery.value = String(this.settings.batchRestEvery);
    if (restMin) restMin.value = String(this.settings.batchRestMinSec);
    if (restMax) restMax.value = String(this.settings.batchRestMaxSec);
    if (lowWarn) lowWarn.value = String(this.settings.lowPriceWarnPercent);
    if (wholeUnits) wholeUnits.checked = this.settings.roundToWholeUnits;
    if (antiUndercut) antiUndercut.checked = this.settings.antiUndercutSkip;
    if (undercutQty) undercutQty.value = String(this.settings.antiUndercutMaxQty);
    if (undercutGap) undercutGap.value = String(this.settings.antiUndercutMinGapPercent);
    if (skipMod) skipMod.checked = this.settings.skipModified;
    if (keepOne) keepOne.checked = this.settings.keepOneDuplicate;
    if (threshold) threshold.value = String(Math.round(this.settings.highValueThresholdCents / 100));
    if (priceDelay) priceDelay.value = String(this.settings.priceDelayMs);
    if (sellDelay) sellDelay.value = String(this.settings.sellDelayMs);

    const strategyBtns = document.querySelectorAll<HTMLButtonElement>('#smbl-strategy-group [data-strategy]');
    strategyBtns.forEach((btn) => {
      btn.classList.toggle('smbl-active', btn.dataset.strategy === this.settings?.strategy);
    });

    const customBar = document.getElementById('smbl-custom-bar');
    const customModeEl = document.getElementById('smbl-custom-mode') as HTMLSelectElement | null;
    const customValInput = document.getElementById('smbl-custom-val-input') as HTMLInputElement | null;
    const customValPrefix = document.getElementById('smbl-custom-val-prefix');
    const customValSuffix = document.getElementById('smbl-custom-val-suffix');
    const customHint = document.getElementById('smbl-custom-hint');

    if (customBar) {
      customBar.classList.toggle('smbl-visible', this.settings.strategy === 'custom');
    }
    if (customModeEl) {
      customModeEl.value = this.settings.customPriceMode;
    }
    if (customValInput && customValPrefix && customValSuffix && customHint) {
      const mode = this.settings.customPriceMode;
      const isFocused = document.activeElement === customValInput;
      if (mode === 'fixed_buyer') {
        customValPrefix.textContent = '买家付:';
        customValSuffix.textContent = this.wallet.currencySymbol.trim() || '元';
        customValInput.step = this.wallet.zeroDecimal || this.settings.roundToWholeUnits ? '1' : '0.01';
        customValInput.min = '0.01';
        if (!isFocused) customValInput.value = centsToInputValue(this.settings.customFixedPriceCents, this.wallet);
        const preview = resolveStrategyPrice(
          'custom',
          null,
          null,
          this.wallet.publisherFeePercentDefault,
          this.wallet,
          this.getCustomPriceOptions(),
        );
        const fx = this.getEffectiveFxRate();
        const netCny = preview ? centsToCnyYuan(preview.sellerReceivesCents, fx) : null;
        customHint.textContent = preview
          ? `免查价直挂 → 实际标价 ${formatCents(preview.buyerPaysCents, this.wallet)} / 实收 ${formatCents(preview.sellerReceivesCents, this.wallet)}${this.wallet.currencyCode !== 'CNY' && netCny !== null ? ` (≈${formatCnyYuan(netCny)})` : ''}`
          : '无需查价，所有选中物品统一按此挂单价出售';
      } else if (mode === 'fixed_seller') {
        customValPrefix.textContent = '实收:';
        customValSuffix.textContent = this.wallet.currencySymbol.trim() || '元';
        customValInput.step = this.wallet.zeroDecimal || this.settings.roundToWholeUnits ? '1' : '0.01';
        customValInput.min = '0.01';
        if (!isFocused) customValInput.value = centsToInputValue(this.settings.customFixedPriceCents, this.wallet);
        const preview = resolveStrategyPrice(
          'custom',
          null,
          null,
          this.wallet.publisherFeePercentDefault,
          this.wallet,
          this.getCustomPriceOptions(),
        );
        const fx = this.getEffectiveFxRate();
        const netCny = preview ? centsToCnyYuan(preview.sellerReceivesCents, fx) : null;
        customHint.textContent = preview
          ? `免查价直挂 → 买家付 ${formatCents(preview.buyerPaysCents, this.wallet)} / 实收 ${formatCents(preview.sellerReceivesCents, this.wallet)}${this.wallet.currencyCode !== 'CNY' && netCny !== null ? ` (≈${formatCnyYuan(netCny)})` : ''}`
          : '无需查价，自动叠加 Steam 手续费保证到手金额';
      } else if (mode === 'offset_lowest_sell') {
        customValPrefix.textContent = '偏移:';
        customValSuffix.textContent = this.wallet.currencySymbol.trim() || '元';
        customValInput.step = this.wallet.zeroDecimal ? '1' : '0.01';
        customValInput.removeAttribute('min');
        if (!isFocused) {
          customValInput.value = this.wallet.zeroDecimal
            ? String(Math.round(this.settings.customOffsetCents / 100))
            : (this.settings.customOffsetCents / 100).toFixed(2);
        }
        customHint.textContent = '填负数减价（如 -0.05），填正数加价（如 0.10），需先批量查价';
      } else {
        customValPrefix.textContent = '比例:';
        customValSuffix.textContent = '%';
        customValInput.step = '1';
        customValInput.min = '10';
        if (!isFocused) customValInput.value = String(this.settings.customPercent);
        customHint.textContent = '如 95 表示最低卖价的 95%，105 表示 105%，需先批量查价';
      }
    }
  }

  private renderWalletBadge(): void {
    const el = document.getElementById('smbl-wallet-badge');
    if (!el) return;
    const feePct = Math.round((this.wallet.steamFeePercent + this.wallet.publisherFeePercentDefault) * 100);
    el.textContent = `钱包 ${this.wallet.country} (${this.wallet.currencyCode} ${this.wallet.currencySymbol.trim()}) · 费率 ${feePct}%`;
    el.title = `Steam 费率 ${(this.wallet.steamFeePercent * 100).toFixed(1)}% + 发行商默认 ${(this.wallet.publisherFeePercentDefault * 100).toFixed(1)}%，最小手续费 ${this.wallet.feeMinimum} 最小单位`;
    this.renderFxBadge();
  }

  private renderFxBadge(): void {
    const el = document.getElementById('smbl-fx-badge');
    const refreshBtn = document.getElementById('smbl-fx-refresh-btn') as HTMLButtonElement | null;
    if (!el) return;

    if (this.wallet.currencyCode === 'CNY') {
      el.textContent = '💱 人民币本币 (1:1)';
      if (refreshBtn) refreshBtn.style.display = 'none';
      return;
    }

    if (refreshBtn) {
      refreshBtn.style.display = 'inline-flex';
      refreshBtn.disabled = this.isLoadingFx;
    }

    if (this.isLoadingFx && !this.fxRate) {
      el.textContent = `💱 查询 ${this.wallet.currencyCode}→CNY 汇率...`;
      return;
    }

    const rate = this.getEffectiveFxRate();
    if (rate !== null) {
      const manualTag = this.settings && this.settings.manualFxRateToCny > 0 ? '手动' : this.fxRate?.date || '今日';
      el.textContent = `💱 1 ${this.wallet.currencyCode} = ¥${rate.toFixed(4)} (${manualTag})`;
    } else {
      el.textContent = `💱 ${this.wallet.currencyCode}→CNY 获取失败(点此手动设)`;
    }
  }

  private renderGameTabs(): void {
    const bar = document.getElementById('smbl-gamebar');
    if (!bar) return;

    if (this.gameTabs.length === 0) {
      bar.innerHTML = `<span class="smbl-muted" style="font-size:12px;">支持 CS2 / Dota 2 / TF2 / Steam 通用库存及任意游戏库存</span>`;
      return;
    }

    bar.innerHTML = this.gameTabs
      .map((tab) => {
        const activeCls = tab.appid === this.currentAppId ? ' smbl-active' : '';
        const countStr = tab.countText ? ` (${tab.countText})` : '';
        return `<button type="button" class="smbl-gametab${activeCls}" data-appid="${tab.appid}">${escapeHtml(tab.shortName + countStr)}</button>`;
      })
      .join('');
  }

  private renderAppCountBadge(): void {
    const appBadge = document.getElementById('smbl-app-badge');
    if (appBadge && !this.isScanning) {
      const totalMarketable = this.groups.reduce((acc, g) => acc + getGroupTotalUnits(g), 0);
      appBadge.textContent = `${this.currentAppName} · 可上架 ${totalMarketable} 件 (${this.groups.length} 组)`;
    }
  }

  private buildGroupRowHtml(g: ItemGroup): string {
    const threshold = this.settings?.highValueThresholdCents ?? 10000;
    const busy = this.task.isBusy;
    const fx = this.getEffectiveFxRate();
    const isNonCny = this.wallet.currencyCode !== 'CNY';

    const calc = this.getEffectivePrice(g);
    const isHighValue = Boolean(
      calc && isHighValueListing(calc.buyerPaysCents, threshold, this.wallet, fx),
    );
    const isManual = g.manualBuyerPriceCents !== null;
    const inputVal = isManual
      ? centsToInputValue(g.manualBuyerPriceCents, this.wallet)
      : calc
        ? centsToInputValue(calc.buyerPaysCents, this.wallet)
        : '';
    const hasFeeSnapGap = Boolean(
      isManual && calc && g.manualBuyerPriceCents !== calc.buyerPaysCents,
    );

    const buyerCny = calc ? centsToCnyYuan(calc.buyerPaysCents, fx) : null;
    const sellerCny = calc ? centsToCnyYuan(calc.sellerReceivesCents, fx) : null;
    const balanceRatio = calculateBalanceRatio(g.costPriceCny, sellerCny);
    const ratioCls = getBalanceRatioClass(balanceRatio?.ratio);

    const costInputVal = g.costPriceCny !== null ? String(g.costPriceCny) : '';
    const totalUnits = getGroupTotalUnits(g);

    const lowestSellText =
      g.priceStatus === 'loading'
        ? '查价中...'
        : g.priceStatus === 'error'
          ? '失败'
          : formatCents(g.quote?.lowestSellCents, this.wallet);

    const highestBuyText =
      g.priceStatus === 'loading'
        ? '...'
        : g.quote?.source === 'overview' && g.quote.highestBuyCents === null
          ? '未查'
          : formatCents(g.quote?.highestBuyCents, this.wallet);

    const undercut = this.getGroupUndercut(g);
    const depthTooltip = formatSellDepthTooltip(g.quote, this.wallet, undercut);
    const undercutSkipped = Boolean(
      undercut &&
        undercut.source === 'orderbook' &&
        this.settings?.antiUndercutSkip &&
        g.manualBuyerPriceCents === null,
    );

    const badges: string[] = [];
    if (g.commodity && totalUnits > 1) {
      badges.push(
        `<span class="smbl-badge smbl-badge-ok" title="支持 Steam 官方批量出售 /market/multisell">大宗</span>`,
      );
    }
    if (undercut) {
      if (undercut.source === 'orderbook') {
        const label = undercutSkipped
          ? `🛡 已避压价(前${undercut.undercutQty}件低${undercut.dropPercent.toFixed(0)}%)`
          : `⚠ 疑似压价(前${undercut.undercutQty}件低${undercut.dropPercent.toFixed(0)}%)`;
        badges.push(
          `<span class="smbl-badge ${undercutSkipped ? 'smbl-badge-ok' : 'smbl-badge-warn'}" title="${escapeHtml(depthTooltip)}">${escapeHtml(label)}</span>`,
        );
      } else {
        badges.push(
          `<span class="smbl-badge smbl-badge-warn" title="${escapeHtml(depthTooltip)}">⚠ 低于中位价(-${undercut.dropPercent.toFixed(0)}%)</span>`,
        );
      }
    }
    if (g.hasModifier) {
      const modTitle =
        g.modifierDetails && g.modifierDetails.length > 0
          ? g.modifierDetails.join('\n')
          : g.modifierHints.join(' / ');
      badges.push(
        `<span class="smbl-badge smbl-badge-warn" title="${escapeHtml(modTitle)}">⚠ ${escapeHtml(g.modifierHints.join('/'))}</span>`,
      );
    }
    if (isHighValue) {
      badges.push(`<span class="smbl-badge smbl-badge-danger">高价</span>`);
    }
    const lowCheck = calc
      ? checkAbnormalLowPrice(
          calc.buyerPaysCents,
          g.quote,
          this.settings?.lowPriceWarnPercent ?? 70,
        )
      : null;
    if (lowCheck) {
      badges.push(
        `<span class="smbl-badge smbl-badge-danger" title="低于市场最低卖价（仅 ${lowCheck.ratioPercent}%）">⚠ 低价(${lowCheck.ratioPercent}%)</span>`,
      );
    }
    if (g.typeText) {
      badges.push(`<span>${escapeHtml(g.typeText)}</span>`);
    }

    const isExpanded = this.expandedGroupKeys.has(g.groupKey);
    const drawerRowHtml = isExpanded ? this.renderGroupDepthDrawerRow(g, undercut, busy) : '';

    return `
      <tr data-group-key="${escapeHtml(g.groupKey)}" class="${g.selected ? 'smbl-row-selected' : ''}">
        <td style="text-align:center;">
          <input type="checkbox" class="smbl-row-check" ${g.selected ? 'checked' : ''} ${busy ? 'disabled' : ''} />
        </td>
        <td>
          <div class="smbl-item-cell">
            ${g.iconUrl ? `<img class="smbl-item-icon" src="${escapeHtml(g.iconUrl)}" alt="" loading="lazy" />` : ''}
            <div class="smbl-item-meta">
              <div class="smbl-item-name" style="color:${escapeHtml(g.nameColor)};" title="${escapeHtml(g.marketHashName)}">
                ${escapeHtml(g.displayName)}
              </div>
              <div class="smbl-item-sub">${badges.join('')}</div>
            </div>
          </div>
        </td>
        <td class="smbl-num" style="overflow:visible;text-overflow:clip;">
          <div class="smbl-qty-wrap">
            <input type="number" class="smbl-qty-input" min="1" max="${totalUnits}" value="${g.quantityToSell}" ${busy || totalUnits <= 1 ? 'disabled' : ''} />
            <span class="smbl-muted">/ ${totalUnits}</span>
          </div>
        </td>
        <td class="smbl-num smbl-depth-cell" title="${escapeHtml(depthTooltip)}（点击展开完整出售/购买价格表）">
          <div class="smbl-price-sell${undercutSkipped ? ' smbl-price-struck' : ''}">${escapeHtml(lowestSellText)}</div>
          ${
            undercut
              ? `<div class="smbl-anchor-sub${undercutSkipped ? ' smbl-anchor-active' : ''}">${
                  undercut.source === 'orderbook'
                    ? `主力 ${escapeHtml(formatCents(undercut.anchorPriceCents, this.wallet))}`
                    : `中位 ${escapeHtml(formatCents(undercut.anchorPriceCents, this.wallet))}`
                }</div>`
              : ''
          }
        </td>
        <td class="smbl-num smbl-price-buy">${escapeHtml(highestBuyText)}</td>
        <td class="smbl-num">
          <div>
            <input type="number" step="${this.wallet.zeroDecimal || this.settings?.roundToWholeUnits ? '1' : '0.01'}" min="0" class="smbl-price-input${isManual ? ' smbl-manual' : ''}" value="${escapeHtml(inputVal)}" placeholder="未查价" ${busy ? 'disabled' : ''} />
            ${
              isManual
                ? `<button type="button" class="smbl-btn smbl-btn-ghost" data-action="reset-manual" title="恢复策略价" style="padding:2px 4px;font-size:11px;">↺</button>`
                : ''
            }
          </div>
          ${
            hasFeeSnapGap && calc
              ? `<div class="smbl-fee-snap-hint" title="Steam 手续费最小单位取整后买家实际支付金额">实际标价 ${escapeHtml(formatCents(calc.buyerPaysCents, this.wallet))}</div>`
              : ''
          }
          ${
            isNonCny && buyerCny !== null
              ? `<div class="smbl-cny-sub">≈ ${escapeHtml(formatCnyYuan(buyerCny))}</div>`
              : ''
          }
        </td>
        <td class="smbl-num">
          <div class="smbl-price-net">${escapeHtml(formatCents(calc?.sellerReceivesCents, this.wallet))}</div>
          ${
            isNonCny && sellerCny !== null
              ? `<div class="smbl-cny-sub">≈ ${escapeHtml(formatCnyYuan(sellerCny))}</div>`
              : ''
          }
        </td>
        <td class="smbl-num">
          <input type="number" step="0.01" min="0" class="smbl-cost-input" value="${escapeHtml(costInputVal)}" placeholder="选填 ¥" title="填入单件饰品成本价（人民币）自动计算余额率" ${busy ? 'disabled' : ''} />
        </td>
        <td class="smbl-num ${ratioCls}" title="${balanceRatio ? `成本 ¥${g.costPriceCny} ÷ 实收 ${formatCnyYuan(sellerCny)} = ${balanceRatio.formatted}` : '填入成本价后自动计算'}">
          ${balanceRatio ? balanceRatio.formatted : '--'}
        </td>
        <td style="text-align:center;white-space:nowrap;">
          <button type="button" class="smbl-expand-btn${isExpanded ? ' smbl-expanded' : ''}" data-action="toggle-depth" title="${isExpanded ? '收起出售/购买价格数量表' : '展开出售/购买前10档价格数量表'}" style="margin-right:4px;">${isExpanded ? '▼' : '▶'}</button>
          <button type="button" class="smbl-btn" data-action="fetch-one" title="查询此物品完整挂单价" style="padding:3px 7px;" ${busy ? 'disabled' : ''}>查</button>
        </td>
      </tr>
      ${drawerRowHtml}
    `;
  }

  private findGroupDomRows(tbody: HTMLElement, groupKey: string): HTMLTableRowElement[] {
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(groupKey)
        : groupKey.replace(/(["\\])/g, '\\$1');
    return Array.from(tbody.querySelectorAll<HTMLTableRowElement>(`tr[data-group-key="${escaped}"]`));
  }

  private removeGroupRowsFromDom(groupKey: string): void {
    const tbody = document.getElementById('smbl-tbody');
    if (!tbody) return;
    const rows = this.findGroupDomRows(tbody, groupKey);
    for (const r of rows) r.remove();
    if (this.groups.length === 0) {
      this.renderTable();
    }
  }

  /**
   * Patches only the target group's `<tr>` (+ optional expanded drawer row) in O(1),
   * preserving focus when the user Tabs between inputs inside the same row or adjacent rows.
   */
  private updateGroupRowDom(group: ItemGroup): void {
    const tbody = document.getElementById('smbl-tbody');
    if (!tbody) return;
    const existingRows = this.findGroupDomRows(tbody, group.groupKey);
    if (existingRows.length === 0) return;

    // Remember focused control selector if focus is currently inside this row (e.g. Tabbed to .smbl-cost-input)
    let focusRestoreSelector: string | null = null;
    const activeEl = document.activeElement as HTMLElement | null;
    if (activeEl && existingRows.some((row) => row.contains(activeEl))) {
      if (activeEl.classList.contains('smbl-cost-input')) focusRestoreSelector = '.smbl-cost-input';
      else if (activeEl.classList.contains('smbl-price-input')) focusRestoreSelector = '.smbl-price-input';
      else if (activeEl.classList.contains('smbl-qty-input')) focusRestoreSelector = '.smbl-qty-input';
      else if (activeEl.classList.contains('smbl-row-check')) focusRestoreSelector = '.smbl-row-check';
      else if (activeEl instanceof HTMLButtonElement && activeEl.dataset.action) {
        focusRestoreSelector = `button[data-action="${activeEl.dataset.action}"]`;
      }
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
      const target = newMainRow.querySelector<HTMLElement>(focusRestoreSelector);
      target?.focus();
    }
  }

  private renderTable(): void {
    const tbody = document.getElementById('smbl-tbody');
    if (!tbody) return;

    this.renderAppCountBadge();

    const visible = this.getFilteredGroups();
    if (visible.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="10" class="smbl-empty">
            ${
              this.isScanning
                ? '正在加载完整库存，请稍候...'
                : this.groups.length === 0
                  ? '当前库存标签页暂无可上架物品，可点击上方游戏标签切换或点击“扫描当前库存”。'
                  : '没有匹配当前筛选或搜索条件的物品。'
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
            <td colspan="10" class="smbl-empty" style="padding:12px;">
              当前已展示 ${displaySlice.length} / ${visible.length} 组物品（“全选 / 批量查价”会自动覆盖全部 ${visible.length} 组）
              <button type="button" class="smbl-btn" data-load-more-sell="page" style="margin-left:8px;">加载更多 (+${TABLE_PAGE_SIZE} 组)</button>
              <button type="button" class="smbl-btn smbl-btn-ghost" data-load-more-sell="all" style="margin-left:4px;">显示全部</button>
            </td>
          </tr>`
        : '');
  }

  private renderSummary(): void {
    const el = document.getElementById('smbl-summary');
    if (!el) return;

    let selectedGroups = 0;
    let selectedItems = 0;
    let pricedItems = 0;
    let unpricedGroups = 0;
    let totalBuyer = 0;
    let totalSeller = 0;
    let costCoveredCostCny = 0;
    let costCoveredSellerCny = 0;

    const fx = this.getEffectiveFxRate();
    const isNonCny = this.wallet.currencyCode !== 'CNY';

    for (const g of this.groups) {
      if (!g.selected) continue;
      selectedGroups += 1;
      const qty = Math.max(1, Math.min(getGroupTotalUnits(g), g.quantityToSell));
      selectedItems += qty;
      const calc = this.getEffectivePrice(g);
      if (calc) {
        pricedItems += qty;
        totalBuyer += calc.buyerPaysCents * qty;
        totalSeller += calc.sellerReceivesCents * qty;
        if (g.costPriceCny !== null && g.costPriceCny > 0) {
          const unitSellerCny = centsToCnyYuan(calc.sellerReceivesCents, fx);
          if (unitSellerCny !== null && unitSellerCny > 0) {
            costCoveredCostCny += g.costPriceCny * qty;
            costCoveredSellerCny += unitSellerCny * qty;
          }
        }
      } else {
        unpricedGroups += 1;
      }
    }

    const totalBuyerCny = centsToCnyYuan(totalBuyer, fx);
    const totalSellerCny = centsToCnyYuan(totalSeller, fx);
    const overallRatio = calculateBalanceRatio(costCoveredCostCny, costCoveredSellerCny);
    const overallRatioCls = getBalanceRatioClass(overallRatio?.ratio, '');

    el.innerHTML = `
      <span>已选 <strong>${selectedGroups}</strong> 组 / <strong>${selectedItems}</strong> 件</span>
      <span>可上架 <strong>${pricedItems}</strong> 件${unpricedGroups > 0 ? ` <span class="smbl-badge smbl-badge-warn">${unpricedGroups} 组待查价</span>` : ''}</span>
      <span>预计标价 <strong class="smbl-price-sell">${escapeHtml(formatCents(totalBuyer, this.wallet))}</strong>${isNonCny && totalBuyerCny !== null ? ` <span class="smbl-muted">(≈${escapeHtml(formatCnyYuan(totalBuyerCny))})</span>` : ''}</span>
      <span>预计实收 <strong class="smbl-price-net">${escapeHtml(formatCents(totalSeller, this.wallet))}</strong>${isNonCny && totalSellerCny !== null ? ` <span class="smbl-muted">(≈${escapeHtml(formatCnyYuan(totalSellerCny))})</span>` : ''}</span>
      ${
        overallRatio
          ? `<span>成本 <strong>${escapeHtml(formatCnyYuan(costCoveredCostCny))}</strong> · 综合余额率 <strong class="${overallRatioCls}">${overallRatio.formatted}</strong></span>`
          : ''
      }
    `;
  }

  private renderTaskControls(): void {
    const busy = this.task.isBusy;
    const pauseBtn = document.getElementById('smbl-pause-btn') as HTMLButtonElement | null;
    const skipRestBtn = document.getElementById('smbl-skip-rest-btn') as HTMLButtonElement | null;
    const stopBtn = document.getElementById('smbl-stop-btn') as HTMLButtonElement | null;
    const sellBtn = document.getElementById('smbl-start-sell-btn') as HTMLButtonElement | null;
    const multisellBtn = document.getElementById('smbl-multisell-btn') as HTMLButtonElement | null;
    const fetchBtn = document.getElementById('smbl-fetch-price-btn') as HTMLButtonElement | null;
    const refreshBtn = document.getElementById('smbl-refresh-price-btn') as HTMLButtonElement | null;
    const rescanBtn = document.getElementById('smbl-rescan-btn') as HTMLButtonElement | null;
    const retryBtn = document.getElementById('smbl-retry-failed-btn') as HTMLButtonElement | null;

    if (pauseBtn) {
      pauseBtn.style.display = busy ? 'inline-flex' : 'none';
      pauseBtn.textContent = this.task.isPaused ? '▶ 继续' : '⏸ 暂停';
    }
    if (skipRestBtn) {
      skipRestBtn.style.display = busy && this.task.isResting ? 'inline-flex' : 'none';
    }
    if (stopBtn) stopBtn.style.display = busy ? 'inline-flex' : 'none';
    if (sellBtn) sellBtn.disabled = busy || this.isScanning;
    if (multisellBtn) multisellBtn.disabled = busy || this.isScanning;
    if (fetchBtn) fetchBtn.disabled = busy || this.isScanning;
    if (refreshBtn) refreshBtn.disabled = busy || this.isScanning;
    if (rescanBtn) rescanBtn.disabled = busy || this.isScanning;
    if (retryBtn) {
      retryBtn.style.display = !busy && this.failedQueue.length > 0 ? 'inline-flex' : 'none';
      retryBtn.textContent = `🔁 重试失败项 (${this.failedQueue.length})`;
    }
    this.task.renderProgress();
  }

  private switchView(view: 'sell' | 'history'): void {
    this.activeView = view;
    const sellView = document.getElementById('smbl-view-sell');
    const histView = document.getElementById('smbl-view-history');
    const sellTab = document.getElementById('smbl-tab-sell');
    const histTab = document.getElementById('smbl-tab-history');

    sellView?.classList.toggle('smbl-view-active', view === 'sell');
    histView?.classList.toggle('smbl-view-active', view === 'history');
    sellTab?.classList.toggle('smbl-active', view === 'sell');
    histTab?.classList.toggle('smbl-active', view === 'history');

    if (view === 'history') {
      this.historyView.render();
    }
  }

  private renderAll(): void {
    this.syncSettingsControls();
    this.renderGameTabs();
    this.renderTable();
    this.renderSummary();
    this.logger.renderAll();
    this.renderTaskControls();
    this.historyView.renderTabBadge();
    if (this.activeView === 'history') {
      this.historyView.render();
    }
  }
}
