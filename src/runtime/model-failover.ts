/** 两类入口共用完整标识校验, 允许模型 ID 内含斜杠. */
export function validFallbackModels(primary: string, value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 5 &&
    value.every(id => typeof id === "string" && /^[\w][\w.-]*\/[\w][\w./-]*$/.test(id)) &&
    new Set([primary, ...value]).size === value.length + 1;
}

/** 只按序向前选取, 明确不可用时跳过, 不吞掉中断、状态不明等异常. */
export async function selectCandidate(
  chain: readonly string[], start: number, select: (name: string, index: number) => Promise<boolean>,
): Promise<number | undefined> {
  if (start >= chain.length) return;
  if (await select(chain[start], start)) return start;
  return selectCandidate(chain, start + 1, select);
}

/** 仅处理来自模型的失败, 不接收工具结果、任务正文或 RPC 传输错误. */
export function failureKind(text: string) {
  if (/aborted|cancelled|canceled|context.?length|context.?window|too many tokens|invalid.?request|\b(?:400|401|403|413|422)\b|permission denied|unauthoriz|forbidden|invalid api key|认证失败|无权限|已取消/i.test(text)) return;
  if (/\b402\b|insufficient[_ -]?(?:quota|funds|balance|credits?)|(?:quota|credits?|balance).{0,28}(?:exceeded|exhausted|depleted|insufficient)|exceeded.{0,32}quota|(?:weekly|monthly|daily) usage (?:limit|quota)|(?:余额|额度|配额).{0,8}(?:不足|耗尽|用完|超限)/i.test(text)) return "quota";
  if (/^\s*404\b|model.{0,55}(?:not found|not_found|does not exist|unavailable|not available|disabled|decommissioned)|unknown model|no available channel|模型.{0,8}(?:不可用|不存在|下线)/i.test(text)) return "unavailable";
  if (/\b(?:429|5\d\d)\b|rate.?limit|too many requests|overloaded|timeout|timed out|econnreset|etimedout|fetch failed|socket hang up|限流|超时/i.test(text)) return "transient";
}

export const reasons = { quota: "额度不足", unavailable: "模型不可用", transient: "临时故障" } as const;
export type FailureKind = keyof typeof reasons;

/** 只有分类和序号可以进入通知. */
export class TaskModelFailure extends Error {
  constructor(kinds: FailureKind[]) {
    super("模型链未完成: " + kinds.map((kind, i) => "#" + (i + 1) + " " + reasons[kind]).join(", "));
    this.name = "TaskModelFailure";
  }
}
