import { open } from "node:fs/promises";

/** 只读会话末尾的近期用户主题, 不把工具、助手输出、附件和完整历史注入路由. */
export async function readRecentTopics(sessionFile: string): Promise<string[]> {
  const file = await open(sessionFile, "r").catch(() => undefined);
  if (!file) return [];
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, 64 * 1024));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length);
    const topics: string[] = [];
    for (const line of buffer.toString("utf8", 0, bytesRead).split("\n").reverse()) {
      if (!line.includes('"user"')) continue;
      try {
        const entry = JSON.parse(line);
        const message = entry?.message;
        if (entry?.type !== "message" || message?.role !== "user") continue;
        const raw = typeof message.content === "string" ? message.content :
          message.content?.find((part: { type: string }) => part?.type === "text")?.text;
        if (typeof raw !== "string" || /HUB_ROUTING_TURN|密码|密钥|验证码|凭证|口令|token|secret|password|api[_-]?key|bearer|-----BEGIN/i.test(raw)) continue;
        const topic = raw.trim().split(/[\r\n]/, 1)[0]
          .replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+|[\w-]{24,}|\d{7,}/gi, "[已隐藏]").slice(0, 80);
        if (topic && !topics.includes(topic)) topics.push(topic);
        if (topics.length === 3) break;
      } catch {
        // 尾部可能只有半行, 不回退读取完整文件.
      }
    }
    return topics;
  } catch {
    return [];
  } finally {
    await file.close();
  }
}
