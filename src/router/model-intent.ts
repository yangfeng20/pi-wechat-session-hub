import type { WorkerModel } from "../runtime/worker-model.ts";

/** 模型操作的确定性意图类别。 */
export type ModelIntentKind =
  | "list"
  | "status"
  | "default"
  | "previous"
  | "select"
  | "index"
  | "none";

/** 解析出的模型操作意图, 不含任何原始消息正文。 */
export interface ModelIntent {
  kind: ModelIntentKind;
  query?: string;
  index?: number;
}

/** 模型昵称到可匹配关键词的映射; 关键词同时在 provider、id 和 name 中查找。 */
const MODEL_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "混元": ["hunyuan", "混元", "hy4"],
  "hy4": ["hy4"],
  "flash": ["flash"],
  "免费": ["free", "免费"],
  "free": ["free", "免费"],
  "deepseek": ["deepseek"],
  "gpt": ["gpt"],
  "claude": ["claude"],
  "qwen": ["qwen", "通义"],
  "通义": ["qwen", "通义"],
  "glm": ["glm", "智谱"],
  "智谱": ["glm", "智谱"],
  "kimi": ["kimi"],
  "豆包": ["doubao", "豆包"],
  "llama": ["llama"],
  "gemma": ["gemma"],
};

const FILLER_PATTERN = /[的了那个这个一款个请帮我麻烦一下谢谢哈呀呢吧]/g;

/** 明确换模动词; 不含“改成”以免把“把日报改成 markdown”误判为换模。 */
const SWITCH_VERB_PATTERN = /(?:换成|切换到|切成|切到|改为|设置为|设置成|改用|使用|用)/;

/** 模型语义词, 防止纯业务动词触发模型切换。 */
const MODEL_SEMANTIC_PATTERN =
  /模型|model|provider|混元|hy4|flash|免费|free|deepseek|gpt|claude|qwen|通义|glm|智谱|kimi|豆包|llama|gemma|[\w-]+\/[\w-]+/i;

/** 疑问、否定与转述语气; 出现这些语气时不把消息当作换模指令。 */
const DOUBT_PATTERN = /[?？“”「」"`]|不想|不用|不需要|无需|不能|不准|不能够|别再|举例|比如|假如|如果|为什么|怎么|如何|示例|示范|测试一下|能否|可否|能不能|可以不可以|吗|呢|吧|不要|别(?=[切换恢复用改写把给])|禁止|切勿|不是要|你说|他说|她说|提到|说道|写道|讨论|分析一下|引用|原文|这话/;

/**
 * 解析 `/router model` 的确定性子命令与参数。
 *
 * @param raw `/router model` 之后的原始参数文本。
 * @returns 模型操作意图; 非法参数返回 none。
 */
export function parseModelCommandArgument(raw: string): ModelIntent {
  const argument = raw.trim();
  if (!argument) return { kind: "status" };
  if (argument.toLowerCase() === "list" || argument.toLowerCase() === "ls") {
    return { kind: "list" };
  }
  const normalized = argument.toLowerCase();
  if (normalized === "status" || normalized === "current") {
    return { kind: "status" };
  }
  if (normalized === "default") {
    return { kind: "default" };
  }
  if (normalized === "previous" || normalized === "prev" || normalized === "last") {
    return { kind: "previous" };
  }
  const index = parseIndex(argument);
  if (index !== undefined) {
    return { kind: "index", index };
  }
  if (DOUBT_PATTERN.test(argument) || !/[a-z0-9\u4e00-\u9fff]/iu.test(argument)) {
    return { kind: "none" };
  }
  return { kind: "select", query: argument };
}

/**
 * 用确定性规则从普通智能路由消息中识别模型操作意图。
 *
 * 只有在明确表达换模/查询且没有疑问、否定或转述语气时才返回操作意图,
 * 其余消息一律返回 none 交给正常业务路由, 避免引用和问句误改模型。
 *
 * @param text 用户原始消息。
 * @returns 模型操作意图。
 */
export function classifyModelMessage(text: string): ModelIntent {
  const raw = text.trim();
  if (!raw) {
    return { kind: "none" };
  }

  if (/^(?:请|帮我)?(?:路由|当前工作|当前|现在|目前|#\d+|[^，。！？?]{1,24}会话).{0,6}(?:用的?|是)(?:什么|哪个|那个|啥)模型[呢吗？?。]*$/u.test(raw)) {
    return { kind: "status" };
  }
  if (DOUBT_PATTERN.test(raw) || /[\r\n]|帮我(?:查|看|写|分析)|排查一下|生效了吗|是否|日志|代码|写个|功能|支持|测试用例|例子|举个|示例/u.test(raw)) {
    return { kind: "none" };
  }

  if (/(有哪些|可用|列出|看看|展示).{0,6}(模型)|模型.{0,4}(列表|有哪些|可用)/.test(raw)) {
    return { kind: "list" };
  }
  if (/(当前|现在|目前|路由).{0,10}(用|使用|是).{0,6}(什么|哪个|啥)|^(?:查看|查询)?(?:当前|现在|目前)模型(?:是什么)?$/.test(raw)) {
    return { kind: "status" };
  }
  if (/(?:恢复|重置|用回|切回|回到)\s*默认(?:的)?模型\s*[。!！]?$/.test(raw) ||
      /默认模型\s*(?:恢复|重置)\s*[。!！]?$/.test(raw)) {
    return { kind: "default" };
  }
  if (/(?:切回|换回|回到|恢复)\s*(?:到)?\s*(?:上一个|之前的|原来的)\s*(?:的)?\s*模型\s*[。!！]?$/.test(raw)) {
    return { kind: "previous" };
  }

  const switchMatch = raw.match(SWITCH_VERB_PATTERN);
  if (!switchMatch || switchMatch.index === undefined) {
    return { kind: "none" };
  }
  const tail = raw.slice(switchMatch.index + switchMatch[0].length).trim();
  if (!tail || !MODEL_SEMANTIC_PATTERN.test(raw) || /[，,;；:：]|排查|帮我|实现|继续|然后|查询|如何|问题|怎么|看看|生成|分析|检查|翻译|修复|写一/u.test(tail)) {
    return { kind: "none" };
  }
  const index = parseIndex(tail);
  if (index !== undefined) {
    return { kind: "index", index };
  }
  const query = normalizeQueryText(tail);
  if (!query) {
    return { kind: "none" };
  }
  return { kind: "select", query };
}

/**
 * 解析用户在候选项列表之后的序号回复。
 *
 * @param text 用户回复文本。
 * @returns 1 起的序号; 不是明确序号时返回 undefined。
 */
export function parseModelSelectionReply(text: string): number | undefined {
  const raw = text.trim();
  if (DOUBT_PATTERN.test(raw) || raw.length > 24) {
    return undefined;
  }
  const withPrefix = raw.match(/^(?:用|选|选择)?\s*(?:第|#)\s*(\d+)\s*(?:个|号|项)?$/);
  if (withPrefix) {
    return parseIndex(withPrefix[1]);
  }
  return parseIndex(raw);
}

/**
 * 将模型列表按给定关键词匹配, 保留完整 provider/id。
 *
 * @param models 可用模型列表。
 * @param query 用户关键词或完整 provider/id。
 * @returns 全部匹配的模型; 无匹配时返回空数组。
 */
export function matchModelsByQuery(models: readonly WorkerModel[], query: string): WorkerModel[] {
  const trimmed = query.trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed.includes("/")) {
    const separator = trimmed.indexOf("/");
    const providerPart = trimmed.slice(0, separator).trim().toLowerCase();
    const idPart = trimmed.slice(separator + 1).trim().toLowerCase();
    return models.filter((model) =>
      model.provider.toLowerCase() === providerPart &&
      model.id.toLowerCase() === idPart
    );
  }
  const tokens = tokenizeQuery(trimmed);
  if (tokens.length === 0) {
    return [];
  }
  return models.filter((model) => {
    const haystack = `${model.provider} ${model.id} ${model.name ?? ""}`.toLowerCase();
    return tokens.every((token) => (MODEL_ALIASES[token] ?? [token]).some((keyword) =>
      haystack.includes(keyword.toLowerCase())
    ));
  });
}

/**
 * 规范化模型关键词文本, 去除语气填充词。
 *
 * @param text 关键词文本。
 * @returns 规范化关键词; 空文本返回空字符串。
 */
function normalizeQueryText(text: string): string {
  const cleaned = text.replace(FILLER_PATTERN, " ").replace(/[，。！？、；：""''`]/g, " ").trim();
  return cleaned.replace(/\s+/g, " ");
}

/**
 * 把关键词拆成别名键或 ASCII 词。
 *
 * @param query 规范化关键词。
 * @returns 匹配用 token 列表。
 */
function tokenizeQuery(query: string): string[] {
  const tokens: string[] = [];
  const lowered = query.toLowerCase();
  for (const alias of Object.keys(MODEL_ALIASES)) {
    if (lowered.includes(alias.toLowerCase())) {
      tokens.push(alias);
    }
  }
  for (const word of lowered.match(/[a-z0-9][\w.-]*/g) ?? []) {
    if (!tokens.includes(word)) {
      tokens.push(word);
    }
  }
  return tokens;
}

/**
 * 提取关键词对应的匹配词, 供目标会话定位时剔除模型名。
 *
 * @param query 用户关键词或完整 provider/id。
 * @returns 需要剔除的词列表。
 */
export function modelKeywords(query: string): string[] {
  return tokenizeQuery(query);
}

/**
 * 解析 1 起的序号表达, 如 “2”、“第2个”、“选 3”、“#4”。
 *
 * @param text 序号文本。
 * @returns 正整数序号; 不匹配时返回 undefined。
 */
function parseIndex(text: string): number | undefined {
  const match = text.trim().match(/^(?:第|选|#)?\s*(\d+)\s*(?:个|号|项)?$/);
  if (!match) {
    return undefined;
  }
  const index = Number(match[1]);
  return Number.isInteger(index) && index >= 1 ? index : undefined;
}
