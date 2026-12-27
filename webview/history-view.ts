import { debounce, escapeHtml } from './dom-utils';
import {
  buildHistoryCsv,
  computeHistoryStats,
  formatHistoryDateTime,
  formatRecordCents,
  recordHistoryClear,
  recordHistoryDeletion,
} from './history';
import { formatCnyYuan, getBalanceRatioClass } from './pricing';
import type { ListingHistoryRecord } from './types';

export interface HistoryViewCallbacks {
  getRecords: () => ListingHistoryRecord[];
  setRecords: (next: ListingHistoryRecord[]) => void;
  getStoragePath: () => string;
  flushSave: () => Promise<void>;
  onLog: (level: 'info' | 'ok' | 'warn' | 'err', text: string) => void;
}

/**
 * Encapsulates the "📜 上架记录" tab view: filtering, summary aggregation,
 * paginated table rendering (+500 rows), tombstone-safe deletion, and UTF-8 CSV export.
 */
export class ListingHistoryView {
  private searchQuery = '';
  private appFilter = 'all';
  private rangeFilter: 'all' | 'today' | '7d' | '30d' = 'all';
  private displayLimit = 500;
  private readonly cb: HistoryViewCallbacks;

  constructor(callbacks: HistoryViewCallbacks) {
    this.cb = callbacks;
  }

  public bindEvents(): void {
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;

    const onHistSearch = debounce((val: string) => {
      this.searchQuery = val.trim().toLowerCase();
      this.displayLimit = 500;
      this.render();
    }, 150);

    $<HTMLInputElement>('smbl-hist-search')?.addEventListener('input', (e) => {
      onHistSearch((e.target as HTMLInputElement).value);
    });

    $<HTMLSelectElement>('smbl-hist-app')?.addEventListener('change', (e) => {
      this.appFilter = (e.target as HTMLSelectElement).value;
      this.displayLimit = 500;
      this.render();
    });

    $<HTMLSelectElement>('smbl-hist-range')?.addEventListener('change', (e) => {
      this.rangeFilter = (e.target as HTMLSelectElement).value as 'all' | 'today' | '7d' | '30d';
      this.displayLimit = 500;
      this.render();
    });

    $<HTMLButtonElement>('smbl-hist-export')?.addEventListener('click', () => {
      this.exportCsv();
    });

    $<HTMLButtonElement>('smbl-hist-clear')?.addEventListener('click', () => {
      const records = this.cb.getRecords();
      if (records.length === 0) return;
      if (
        !window.confirm(
          `确定要清空本地保存的全部 ${records.length} 条上架记录吗？此操作不可撤销。`,
        )
      ) {
        return;
      }
      recordHistoryClear();
      this.cb.setRecords([]);
      void this.cb.flushSave();
      this.renderTabBadge();
      this.render();
      this.cb.onLog('warn', '已清空本地全部上架记录');
    });

    $<HTMLTableSectionElement>('smbl-hist-tbody')?.addEventListener('click', (e) => {
      const targetEl = e.target as HTMLElement;
      const moreBtn = targetEl.closest<HTMLButtonElement>('button[data-load-more-history]');
      if (moreBtn) {
        this.displayLimit += 500;
        this.render();
        return;
      }
      const btn = targetEl.closest<HTMLButtonElement>('button[data-del-id]');
      if (!btn) return;
      const id = btn.dataset.delId;
      if (!id) return;
      recordHistoryDeletion(id);
      this.cb.setRecords(this.cb.getRecords().filter((r) => r.id !== id));
      void this.cb.flushSave();
      this.renderTabBadge();
      this.render();
    });
  }

  public renderTabBadge(): void {
    const histTab = document.getElementById('smbl-tab-history');
    if (histTab) {
      histTab.textContent = `📜 上架记录 (${this.cb.getRecords().length})`;
    }
  }

  public getFilteredRecords(): ListingHistoryRecord[] {
    const records = this.cb.getRecords();
    const now = Date.now();
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayTs = startOfToday.getTime();

    return records.filter((r) => {
      if (this.appFilter !== 'all' && String(r.appid) !== this.appFilter) {
        return false;
      }
      if (this.rangeFilter === 'today' && r.timestamp < todayTs) {
        return false;
      }
      if (this.rangeFilter === '7d' && r.timestamp < now - 7 * 86400 * 1000) {
        return false;
      }
      if (this.rangeFilter === '30d' && r.timestamp < now - 30 * 86400 * 1000) {
        return false;
      }
      if (this.searchQuery) {
        const q = this.searchQuery;
        const hit =
          r.displayName.toLowerCase().includes(q) ||
          r.marketHashName.toLowerCase().includes(q) ||
          r.strategyLabel.toLowerCase().includes(q) ||
          r.appName.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }

  public render(): void {
    this.renderTabBadge();
    const allRecords = this.cb.getRecords();

    const appSelect = document.getElementById('smbl-hist-app') as HTMLSelectElement | null;
    if (appSelect) {
      const appMap = new Map<string, string>();
      for (const r of allRecords) {
        const key = String(r.appid);
        if (!appMap.has(key)) {
          appMap.set(key, r.appName || `App ${key}`);
        }
      }
      const prevVal = this.appFilter;
      appSelect.innerHTML = [
        `<option value="all">全部游戏 (${allRecords.length})</option>`,
        ...Array.from(appMap.entries()).map(
          ([id, name]) => `<option value="${escapeHtml(id)}">${escapeHtml(name)}</option>`,
        ),
      ].join('');
      appSelect.value = appMap.has(prevVal) ? prevVal : 'all';
      this.appFilter = appSelect.value;
    }

    const filtered = this.getFilteredRecords();
    const stats = computeHistoryStats(filtered);

    const summaryEl = document.getElementById('smbl-hist-summary');
    if (summaryEl) {
      const ratioNum = stats.overallBalanceRatio ? Number(stats.overallBalanceRatio) : null;
      const ratioCls = getBalanceRatioClass(ratioNum, '');

      summaryEl.innerHTML = `
        <span>筛选结果：<strong>${stats.count}</strong> 条（总计 ${allRecords.length} 条）</span>
        ${
          stats.cnyCoveredCount > 0
            ? `<span>累计标价 <strong class="smbl-price-sell">${escapeHtml(formatCnyYuan(stats.totalBuyerCny))}</strong></span>
               <span>累计实收 <strong class="smbl-price-net">${escapeHtml(formatCnyYuan(stats.totalSellerCny))}</strong></span>`
            : ''
        }
        ${
          stats.overallBalanceRatio
            ? `<span>已填成本合计 <strong>${escapeHtml(formatCnyYuan(stats.totalCostCny))}</strong> · 综合余额率 <strong class="${ratioCls}">${stats.overallBalanceRatio}</strong></span>`
            : ''
        }
      `;
    }

    const pathEl = document.getElementById('smbl-hist-path');
    if (pathEl) {
      pathEl.textContent = `本地保存位置：${this.cb.getStoragePath() || '本地存储'}`;
    }

    const tbody = document.getElementById('smbl-hist-tbody');
    if (!tbody) return;

    if (filtered.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="9" class="smbl-empty">
            ${
              allRecords.length === 0
                ? '暂无上架记录。通过本插件成功上架物品后，会自动记录当时的价格、汇率、成本价、余额率与策略。'
                : '没有匹配当前筛选条件的上架记录。'
            }
          </td>
        </tr>
      `;
      return;
    }

    const displayList = filtered.slice(0, this.displayLimit);
    const hiddenCount = filtered.length - displayList.length;

    tbody.innerHTML =
      displayList
        .map((r) => {
          const isNonCny = r.currencyCode !== 'CNY';
          const ratioNum = r.balanceRatio ? Number(r.balanceRatio) : null;
          const ratioCls = getBalanceRatioClass(ratioNum, 'smbl-muted');
          const fxTooltip =
            isNonCny && r.fxRateToCny !== null
              ? `当时汇率：1 ${r.currencyCode} = ¥${r.fxRateToCny.toFixed(4)}`
              : '';

          return `
            <tr>
              <td class="smbl-num" style="font-size:11.5px;color:#9bb2c5;">${escapeHtml(formatHistoryDateTime(r.timestamp))}</td>
              <td><span class="smbl-badge">${escapeHtml(r.appName)}</span></td>
              <td title="${escapeHtml(`${r.marketHashName} (AssetID: ${r.assetid})`)}">
                <div class="smbl-item-name" style="color:#e5eef5;">${escapeHtml(r.displayName)}</div>
              </td>
              <td style="font-size:11.5px;color:#a7bed3;" title="${escapeHtml(r.strategyLabel)}">${escapeHtml(r.strategyLabel)}</td>
              <td class="smbl-num" title="${escapeHtml(fxTooltip)}">
                <div class="smbl-price-sell">${escapeHtml(formatRecordCents(r.buyerPaysCents, r))}</div>
                ${isNonCny && r.buyerPaysCny !== null ? `<div class="smbl-cny-sub">≈ ${escapeHtml(formatCnyYuan(r.buyerPaysCny))}</div>` : ''}
              </td>
              <td class="smbl-num" title="${escapeHtml(fxTooltip)}">
                <div class="smbl-price-net">${escapeHtml(formatRecordCents(r.sellerReceivesCents, r))}</div>
                ${isNonCny && r.sellerReceivesCny !== null ? `<div class="smbl-cny-sub">≈ ${escapeHtml(formatCnyYuan(r.sellerReceivesCny))}</div>` : ''}
              </td>
              <td class="smbl-num">${r.costPriceCny !== null ? escapeHtml(formatCnyYuan(r.costPriceCny)) : '<span class="smbl-muted">--</span>'}</td>
              <td class="smbl-num ${ratioCls}">${r.balanceRatio ? escapeHtml(r.balanceRatio) : '--'}</td>
              <td style="text-align:center;">
                <button type="button" class="smbl-btn smbl-btn-ghost" data-del-id="${escapeHtml(r.id)}" title="删除此条记录" style="padding:2px 6px;">✕</button>
              </td>
            </tr>
          `;
        })
        .join('') +
      (hiddenCount > 0
        ? `<tr><td colspan="9" class="smbl-empty" style="padding:12px;">当前已展示 ${displayList.length} 条，剩余 ${hiddenCount} 条 <button type="button" class="smbl-btn" data-load-more-history="1" style="margin-left:8px;">加载更多 (+500 条)</button></td></tr>`
        : '');
  }

  private exportCsv(): void {
    const filtered = this.getFilteredRecords();
    if (filtered.length === 0) {
      window.alert('当前没有可导出的上架记录。');
      return;
    }
    const csv = buildHistoryCsv(filtered);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateTag = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `steam-market-listings-${dateTag}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.cb.onLog('ok', `已导出 ${filtered.length} 条上架记录为 CSV 文件`);
  }
}
