import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { detectImageMime, MAX_IMAGE_BYTES } from "../gateway/inbound-images.ts";

type Branch = ReturnType<ExtensionCommandContext["sessionManager"]["getBranch"]>;
type SavedImage = { label: string; data: string; mimeType: string };

/** 只索引当前分支用户的实际图片块, 不读助手、工具结果或正文中的路径. */
export function collectSessionImages(branch: Branch): SavedImage[] {
  const results: SavedImage[] = [];
  for (const entry of [...branch].reverse()) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const parts = entry.message.content;
    if (!Array.isArray(parts)) continue;
    const caption = parts.find(part => part.type === "text")?.text?.split("\n\n")[0]
      .replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 52) || "图片";
    const when = new Date(entry.timestamp).toLocaleString("zh-CN", { hour12: false });
    const images = parts.filter(part => part.type === "image");
    images.forEach((image, i) => {
      if (typeof image.data !== "string" || !image.data) return;
      const label = `${results.length + 1}. ${when}  ${i + 1}/${images.length}  ${caption}`;
      results.push({ label, data: image.data, mimeType: image.mimeType });
    });
  }
  return results;
}

const previews = new Set<string>();

async function removePreview(directory: string): Promise<void> {
  if (!previews.has(directory)) return;
  await rm(directory, { recursive: true, force: true });
  previews.delete(directory);
}

/** 正常关闭会话时提前移除本进程创建的预览副本. */
export async function clearSessionPreviews(): Promise<void> {
  await Promise.allSettled([...previews].map(removePreview));
}

async function openViewer(path: string): Promise<void> {
  const executable = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe")
    : process.platform === "darwin" ? "/usr/bin/open" : "/usr/bin/xdg-open";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, [path], { shell: false, stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

/** 由本机用户显式选择后才解码. 不调用模型, 不下载, 不执行会话内的命令. */
export async function showSessionImages(ctx: ExtensionCommandContext, open = openViewer): Promise<void> {
  if (ctx.mode !== "tui" || !ctx.hasUI) {
    ctx.ui.notify("请在本机 Pi 终端中回看图片.", "error");
    return;
  }
  const images = collectSessionImages(ctx.sessionManager.getBranch());
  if (!images.length) {
    ctx.ui.notify("当前分支没有保存用户图片.", "info");
    return;
  }
  const selected = await ctx.ui.select("当前分支的用户图片 (最新在前, 选择后用系统看图程序打开)", images.map(item => item.label));
  const image = images.find(item => item.label === selected);
  if (!image) return;
  const data = image.data.length <= Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ? Buffer.from(image.data, "base64") : undefined;
  const mime = data && detectImageMime(data);
  if (!data || !mime || mime !== image.mimeType || data.length > MAX_IMAGE_BYTES || data.toString("base64") !== image.data) {
    ctx.ui.notify("图片内容无效、格式不匹配或超过 8 MiB, 未打开.", "error");
    return;
  }
  let directory: string | undefined;
  try {
    const folder = directory = await mkdtemp(join(tmpdir(), "pi-wx-preview-"));
    previews.add(folder);
    const path = join(folder, "image." + mime.slice("image/".length));
    await writeFile(path, data, { flag: "wx", mode: 0o600 });
    await open(path);
    setTimeout(() => { void removePreview(folder).catch(() => undefined); }, 5 * 60_000).unref();
  } catch {
    if (directory) await removePreview(directory).catch(() => undefined);
    ctx.ui.notify("无法打开图片, 请检查本机看图程序和临时目录权限.", "error");
  }
}
