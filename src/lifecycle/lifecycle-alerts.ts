import type {
  LifecycleAlertRecord,
  LifecycleStateSnapshot,
  LifecycleStore,
} from "./lifecycle-state.ts";

const DEFAULT_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_ALERT_TEXT_LENGTH = 1500;

/** 告警发送接口, 复用通知服务的有限积压/丢弃策略. */
export interface LifecycleAlertSink {
  notify(options: { title?: string; text: string; source?: string }): Promise<unknown>;
}

/** 一条待发送的生命周期告警. */
export interface LifecycleAlertInput {
  key: string;
  kind: string;
  title: string;
  text: string;
}

/**
 * 生命周期微信告警的测试隔离与去重发送器.
 *
 * 同一 key 在去重窗口内最多发送一次; 发送失败也记录尝试时间, 避免故障期间反复刷屏.
 */
export class LifecycleAlerts {
  private readonly dedupeWindowMs: number;
  private readonly inFlight = new Set<string>();
  private readonly now: () => number;

  /**
   * 创建告警发送器.
   *
   * @param store 持久化去重状态.
   * @param sink 可注入的告警发送端; 缺省时不发送.
   * @param now 可注入时钟.
   * @param dedupeWindowMs 同一告警 key 的去重窗口.
   */
  constructor(
    private readonly store: LifecycleStore,
    private readonly sink?: LifecycleAlertSink,
    now: () => number = Date.now,
    dedupeWindowMs = DEFAULT_DEDUPE_WINDOW_MS,
  ) {
    this.now = now;
    this.dedupeWindowMs = dedupeWindowMs;
  }

  /**
   * 发送一条去重告警, 返回是否尝试发送.
   *
   * @param alert 告警内容与去重 key.
   * @returns 未被去重且实际尝试发送时返回 true.
   */
  async send(alert: LifecycleAlertInput): Promise<boolean> {
    if (!this.sink || this.inFlight.has(alert.key)) {
      return false;
    }
    this.inFlight.add(alert.key);
    try {
      const nowMs = this.now();
      let shouldSend = false;
      await this.store.update((current) => {
        const existing = current.alerts[alert.key];
        if (existing && nowMs - Date.parse(existing.sentAt) < this.dedupeWindowMs) {
          return current;
        }
        shouldSend = true;
        return withAlert(current, {
          key: alert.key,
          kind: alert.kind,
          sentAt: new Date(nowMs).toISOString(),
        });
      });
      if (!shouldSend) {
        return false;
      }
      const title = truncate(alert.title, 80);
      const text = truncate(alert.text, MAX_ALERT_TEXT_LENGTH);
      try {
        await this.sink.notify({
          title,
          text,
          source: `lifecycle:${alert.kind}`,
        });
      } catch {
        // 告警发送失败不阻断生命周期操作; 去重记录避免故障时重复刷屏.
      }
      return true;
    } catch {
      return false;
    } finally {
      this.inFlight.delete(alert.key);
    }
  }
}

function withAlert(
  snapshot: LifecycleStateSnapshot,
  record: LifecycleAlertRecord,
): LifecycleStateSnapshot {
  return {
    ...snapshot,
    alerts: {
      ...snapshot.alerts,
      [record.key]: record,
    },
  };
}

function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}
