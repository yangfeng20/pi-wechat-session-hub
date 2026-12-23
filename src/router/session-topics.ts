import { open } from "node:fs/promises";

/** 只提取可见文本, 过滤敏感内容. 助手保留开头结论和末尾追问, 跳过代码块. */
export function excerpt(content: unknown, assistant: boolean): string {
  const raw = typeof content === "string" ? content : Array.isArray(content)
    ? content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n")
    : "";
  if (!raw || /HUB_ROUTING_TURN|密码|密钥|验证码|凭证|口令|token|secret|password|api[_-]?key|bearer|-----BEGIN|authorization|cookie|私钥/i.test(raw)) return "";
  const lines = raw.replace(/```[\s\S]*?(?:```|$)/gu, "")
    .replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+|[\w-]{24,}|\d{7,}/gi, "[已隐藏]")
    .split(/[\r\n]+/u).map(line => line.trim()).filter(Boolean);
  const first = lines[0] ?? "";
  if (!assistant) return Array.from(first).slice(0, 80).join("");
  const text = Array.from(lines.length > 1 ? first + " … " + lines.at(-1) : first);
  return text.length <= 120 ? text.join("") : [...text.slice(0, 78), "…", ...text.slice(-41)].join("");
}

/** 仅按需读取当前分支末尾的 3 条用户话题及最多 2 条对应的最终回复. */
export async function readRecentTopics(sessionFile: string): Promise<string[]> {
  const file = await open(sessionFile, "r").catch(() => undefined);
  if (!file) return [];
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, 256 * 1024));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length);
    const topics: string[] = [];
    let reply: string | undefined;
    let replies = 0;
    let parent: string | null | undefined;
    for (const line of buffer.toString("utf8", 0, bytesRead).split("\n").reverse()) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (parent === null) break;
        if (parent !== undefined && entry.id !== parent) continue;
        parent = entry.parentId;
        if (entry.type !== "message") continue;
        const message = entry.message;
        if (message?.role === "assistant" && reply === undefined) {
          // 反向遇到的最后一次输出决定是否可用, 中断或工具轮次不能回溯到旧答案.
          reply = message.stopReason === "stop" && !message.errorMessage && replies < 2
            ? excerpt(message.content, true) : "";
        }
        if (message?.role !== "user") continue;
        const answer = reply;
        reply = undefined;
        // 不把附件轮次的转写、文件路径和模型复述送回路由模型.
        if (Array.isArray(message.content) && message.content.some((part: { type?: string }) => part?.type === "image")) continue;
        if (JSON.stringify(message.content ?? "").includes("[微信附件：")) continue;
        const topic = excerpt(message.content, false);
        if (!topic) continue;
        if (answer) replies++;
        topics.push(answer ? `用户: ${topic}\n助手: ${answer}` : topic);
        if (topics.length === 3) break;
      } catch {
        // 截断行不能用于跨轮配对.
        reply = undefined;
      }
    }
    return topics;
  } catch {
    return [];
  } finally {
    await file.close();
  }
}
