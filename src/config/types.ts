export type RuntimeMode = "background" | "ui";

export interface ProjectDefinition {
  displayName: string;
  path: string;
  [key: string]: unknown;
}

export interface WechatConfiguration {
  authorizedUserId: string;
  credentialFile: string;
  [key: string]: unknown;
}

export interface RuntimeConfiguration {
  heartbeatIntervalMs: number;
  staleAfterMs: number;
  maxBackgroundWorkers: number;
  maxQueuePerSession: number;
  imageMergeWindowMs: number;
  scheduleWakeLeadMs: number;
  backgroundIdleReleaseMs: number;
  [key: string]: unknown;
}

/**
 * 通知入口的过期处理策略。
 */
export type NotificationOverflowPolicy = "queue" | "drop";

/**
 * 通知入口配置。
 */
export interface NotificationConfiguration {
  /**
   * 过期通知的处理策略: queue 为积压补发, drop 为直接拒绝。
   */
  overflowPolicy: NotificationOverflowPolicy;
  [key: string]: unknown;
}

/**
 * 微信入口的消息路由模式。
 */
export type RoutingMode = "direct" | "smart";

/** 智能路由会话默认模型的最小标识; provider 与 id 均为完整原值。 */
export interface RoutingModelConfiguration {
  provider: string;
  id: string;
}

/** 智能路由上下文注入配置。 */
export interface RoutingContextConfiguration {
  /** 注入的最近路由摘要条数, 默认 5。 */
  recentTurns?: number;
  /** 注入摘要的最大历史 token 估算, 默认 2000。 */
  maxHistoryTokens?: number;
}

/**
 * 智能路由会话的静态配置。
 */
export interface RoutingConfiguration {
  /** 当前微信入口模式。 */
  mode: RoutingMode;
  /** 智能路由默认使用的项目 alias, 缺省时使用 defaultProject。 */
  routerProject?: string;
  /** 智能路由会话名称。 */
  routerSessionName: string;
  /** 可选的用户追加系统提示词。 */
  systemPrompt?: string;
  /** 可选默认模型; 未配置时沿用 Pi 当前设置或首次实测模型。 */
  model?: RoutingModelConfiguration;
  /** 智能路由专用备用模型列表, 按完整 provider/id 排序. */
  fallbackModels?: string[];
  /** 路由轮次的上下文注入配置。 */
  context?: RoutingContextConfiguration;
  [key: string]: unknown;
}

export interface ManagerConfiguration {
  schemaVersion: 1;
  autoStartOnWindowsLogon: boolean;
  defaultMode: RuntimeMode;
  defaultProject?: string;
  allowedProjectRoots: string[];
  projects: Record<string, ProjectDefinition>;
  wechat: WechatConfiguration;
  runtime: RuntimeConfiguration;
  notification: NotificationConfiguration;
  routing: RoutingConfiguration;
  [key: string]: unknown;
}
