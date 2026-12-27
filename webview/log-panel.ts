import { nowTimeStr } from './dom-utils';

export type LogLevel = 'info' | 'ok' | 'warn' | 'err';

export interface LogEntry {
  time: string;
  level: LogLevel;
  text: string;
}

/**
 * Shared incremental DOM log controller for both BatchListerUI and BatchDelistUI.
 * Appends single log nodes in O(1) instead of rebuilding 300 innerHTML entries on every tick.
 */
export class LogPanelController {
  private entries: LogEntry[] = [];
  private readonly listElementId: string;
  private readonly maxEntries: number;

  constructor(listElementId: string, maxEntries = 300) {
    this.listElementId = listElementId;
    this.maxEntries = maxEntries;
  }

  public getEntries(): readonly LogEntry[] {
    return this.entries;
  }

  public add(level: LogLevel, text: string): void {
    const entry: LogEntry = { time: nowTimeStr(), level, text };
    this.entries.push(entry);

    let trimmedCount = 0;
    if (this.entries.length > this.maxEntries) {
      trimmedCount = this.entries.length - this.maxEntries;
      this.entries.splice(0, trimmedCount);
    }

    if (typeof document === 'undefined') return;
    const el = document.getElementById(this.listElementId);
    if (!el) return;

    // Fast O(1) incremental append when DOM child count matches
    const expectedBeforeAppend = this.entries.length - 1 + trimmedCount;
    if (el.childElementCount === expectedBeforeAppend) {
      for (let i = 0; i < trimmedCount; i += 1) {
        el.firstElementChild?.remove();
      }
      el.appendChild(this.createLogNode(entry));
      el.scrollTop = el.scrollHeight;
      return;
    }

    this.renderAll();
  }

  public clear(): void {
    this.entries = [];
    if (typeof document === 'undefined') return;
    const el = document.getElementById(this.listElementId);
    if (el) {
      el.textContent = '';
    }
  }

  public renderAll(): void {
    if (typeof document === 'undefined') return;
    const el = document.getElementById(this.listElementId);
    if (!el) return;

    const frag = document.createDocumentFragment();
    for (const entry of this.entries) {
      frag.appendChild(this.createLogNode(entry));
    }
    el.textContent = '';
    el.appendChild(frag);
    el.scrollTop = el.scrollHeight;
  }

  private createLogNode(entry: LogEntry): HTMLDivElement {
    const div = document.createElement('div');
    div.className = `smbl-log-item smbl-log-${entry.level}`;
    div.textContent = `[${entry.time}] ${entry.text}`;
    return div;
  }
}
