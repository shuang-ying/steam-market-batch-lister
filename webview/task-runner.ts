import { sleepCountdownWithSkip, sleepWithAbort } from './market-api';

export interface ProgressDomIds {
  wrapId: string;
  labelId: string;
  countId: string;
  fillId: string;
}

export interface TaskStepOutcome {
  /** True when this step succeeded and should count toward `batchRestEvery` */
  countForBatchRest?: boolean;
  /** True when this step hit HTTP 429 / EResult 84 rate limiting */
  rateLimited?: boolean;
  /** True when this step hit local cache with zero network I/O and needs no pacing sleep */
  skipDelay?: boolean;
}

export interface RunQueueConfig<T, Mode extends string> {
  mode: Mode;
  items: T[];
  initialLabel: string;
  circuitBreakerMax429: number;
  getDelayMs: () => number;
  getWaitLabel?: (waitMs: number) => string | null;
  batchRest?: {
    every: number;
    getRestMs: () => number;
    onRestStart: (every: number, restSec: number) => void;
    getRestTickLabel: (remainingSec: number) => string;
  } | null;
  onCircuitBreakerTrip: (consecutiveCount: number) => {
    progressLabel: string;
    onTripped?: () => void;
  };
  executeItem: (
    item: T,
    index: number,
    signal: AbortSignal,
    setProgressLabel: (label: string) => void,
  ) => Promise<TaskStepOutcome>;
  onStepSettled?: (index: number) => void;
  onCompleted?: () => void;
  onAborted?: (completed: number, total: number) => void;
  onError?: (err: unknown) => void;
  onStateChange?: () => void;
}

/**
 * Unified async queue scheduler with pause/resume, AbortController cancellation,
 * consecutive-429 circuit breaker (preserving trip status label while paused),
 * zero-delay cache-hit fast path, and human-like batch rest countdowns.
 */
export class BatchTaskController<Mode extends string = string> {
  public mode: Mode | 'none' = 'none';
  public isPaused = false;
  public isResting = false;
  public progressCurrent = 0;
  public progressTotal = 0;
  public progressLabel = '';

  private skipCurrentRest = false;
  private abortController: AbortController | null = null;
  private readonly domIds: ProgressDomIds | null;

  constructor(domIds: ProgressDomIds | null = null) {
    this.domIds = domIds;
  }

  public get isBusy(): boolean {
    return this.mode !== 'none';
  }

  public togglePause(): boolean {
    if (!this.isBusy) return false;
    this.isPaused = !this.isPaused;
    this.renderProgress();
    return this.isPaused;
  }

  public skipRest(): boolean {
    if (!this.isResting) return false;
    this.skipCurrentRest = true;
    return true;
  }

  public abort(): void {
    if (this.abortController) {
      this.abortController.abort();
    }
    this.isPaused = false;
  }

  public setLabel(label: string): void {
    this.progressLabel = label;
    this.renderProgress();
  }

  public renderProgress(): void {
    if (!this.domIds || typeof document === 'undefined') return;
    const wrap = document.getElementById(this.domIds.wrapId);
    const label = document.getElementById(this.domIds.labelId);
    const count = document.getElementById(this.domIds.countId);
    const fill = document.getElementById(this.domIds.fillId);
    if (!wrap || !label || !count || !fill) return;

    const visible = this.isBusy;
    wrap.classList.toggle('smbl-visible', visible);
    if (!visible) return;

    const pct =
      this.progressTotal > 0
        ? Math.min(100, (this.progressCurrent / this.progressTotal) * 100)
        : 0;
    label.textContent = this.isPaused ? `已暂停 — ${this.progressLabel}` : this.progressLabel;
    count.textContent = `${this.progressCurrent} / ${this.progressTotal}`;
    fill.style.width = `${pct.toFixed(1)}%`;
  }

  private async waitIfPaused(signal: AbortSignal): Promise<void> {
    while (this.isPaused) {
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      await sleepWithAbort(200, signal);
    }
  }

  public async runQueue<T>(config: RunQueueConfig<T, Mode>): Promise<void> {
    if (this.isBusy || config.items.length === 0) return;

    this.mode = config.mode;
    this.isPaused = false;
    this.isResting = false;
    this.skipCurrentRest = false;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    this.progressCurrent = 0;
    this.progressTotal = config.items.length;
    this.progressLabel = config.initialLabel;
    config.onStateChange?.();
    this.renderProgress();

    let consecutive429 = 0;
    let batchSinceRest = 0;
    const max429 = config.circuitBreakerMax429;

    try {
      for (let i = 0; i < config.items.length; i += 1) {
        await this.waitIfPaused(signal);

        const outcome = await config.executeItem(config.items[i], i, signal, (lbl) => {
          this.setLabel(lbl);
        });

        if (outcome.rateLimited) {
          consecutive429 += 1;
          if (max429 > 0 && consecutive429 >= max429 && i < config.items.length - 1) {
            const trippedCount = consecutive429;
            consecutive429 = 0;
            this.isPaused = true;
            const tripInfo = config.onCircuitBreakerTrip(trippedCount);
            this.progressLabel = tripInfo.progressLabel;
            tripInfo.onTripped?.();
            config.onStateChange?.();
          }
        } else {
          consecutive429 = 0;
          if (outcome.countForBatchRest) {
            batchSinceRest += 1;
          }
        }

        this.progressCurrent = i + 1;
        config.onStepSettled?.(i);
        this.renderProgress();

        if (i < config.items.length - 1) {
          // If circuit breaker or user paused the queue, preserve current progressLabel and wait at top of next loop
          if (this.isPaused) {
            continue;
          }

          if (
            config.batchRest &&
            config.batchRest.every > 0 &&
            batchSinceRest >= config.batchRest.every
          ) {
            batchSinceRest = 0;
            const restMs = config.batchRest.getRestMs();
            const restSec = Math.round(restMs / 1000);
            this.isResting = true;
            this.skipCurrentRest = false;
            config.batchRest.onRestStart(config.batchRest.every, restSec);
            config.onStateChange?.();
            try {
              await sleepCountdownWithSkip(restMs, {
                signal,
                shouldSkip: () => this.skipCurrentRest,
                onTick: (remSec) => {
                  if (config.batchRest) {
                    this.setLabel(config.batchRest.getRestTickLabel(remSec));
                  }
                },
              });
            } finally {
              this.isResting = false;
              this.skipCurrentRest = false;
              config.onStateChange?.();
            }
          } else if (!outcome.skipDelay) {
            const waitMs = config.getDelayMs();
            if (waitMs > 0) {
              const waitLbl = config.getWaitLabel?.(waitMs);
              if (waitLbl) {
                this.setLabel(waitLbl);
              }
              await sleepWithAbort(waitMs, signal);
            }
          }
        }
      }

      config.onCompleted?.();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        config.onAborted?.(this.progressCurrent, this.progressTotal);
      } else if (config.onError) {
        config.onError(err);
      } else {
        throw err;
      }
    } finally {
      this.mode = 'none';
      this.isPaused = false;
      this.isResting = false;
      this.skipCurrentRest = false;
      this.abortController = null;
      config.onStateChange?.();
      this.renderProgress();
    }
  }
}
