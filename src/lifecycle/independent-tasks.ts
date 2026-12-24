import { TaskModelFailure, validFallbackModels } from "../runtime/model-failover.ts";
import { createHash } from "node:crypto";
import { mkdir, open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { SessionLifecycleService } from "../gateway/session-lifecycle-service.ts";

/** 仅从 Hub 私有目录读取, 项目仓库不能自行注册执行指令. */
interface Task {
  id: string;
  project: string;
  sessionName: string;
  task: string;
  model: string;
  thinking: string;
  fallbackModels?: string[];
  paused?: boolean;
  activate?: false;
  manualAt?: string;
  manualAliases?: string[];
  trigger: { type: "once"; at: string; timezone: string } |
    { type: "daily"; time: string; timezone: string } |
    { type: "weekly"; time: string; timezone: string; on: number[] };
}

interface Dependencies {
  directory: string;
  assertOwned(): Promise<void>;
  create: SessionLifecycleService["createSession"];
  prompt(sessionId: string, task: string): Promise<unknown>;
  alert(text: string): Promise<unknown>;
}

function check(value: unknown): asserts value {
  if (!value) throw new Error("独立任务配置无效");
}

function instant(value: string): number {
  check(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value));
  const ms = Date.parse(value);
  check(Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/(T\d\d:\d\d:\d\d)Z$/, "$1.000Z"));
  return ms;
}

function validate(task: Task): void {
  check(task && typeof task === "object" && Object.keys(task).every(key =>
    ["id", "project", "sessionName", "task", "model", "thinking", "fallbackModels", "paused", "activate", "manualAt", "manualAliases", "trigger"].includes(key)));
  for (const s of [task.id, task.project, task.sessionName, task.task, task.model, task.thinking]) {
    check(typeof s === "string" && s.trim() && s === s.trim() && !s.includes("\0"));
  }
  check(/^[a-z0-9][a-z0-9_-]{0,63}$/.test(task.id) && task.task.length <= 16000);
  check(task.sessionName.replaceAll("{date}", "2000-01-01").length <= 100);
  check(/^[\w][\w.-]*\/[\w][\w./-]*$/.test(task.model));
  check(["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(task.thinking));
  if (task.fallbackModels !== undefined) check(validFallbackModels(task.model, task.fallbackModels));
  check(task.activate === undefined || task.activate === false);
  check(task.paused === undefined || typeof task.paused === "boolean");
  if (task.manualAt !== undefined) instant(task.manualAt);
  if (task.manualAliases !== undefined) check(Array.isArray(task.manualAliases) && task.manualAliases.length <= 10 &&
    task.manualAliases.every(s => typeof s === "string" && /^[^/\r\n][^\r\n]{1,63}$/u.test(s) && s === s.trim()));
  const t = task.trigger;
  check(t && typeof t.timezone === "string" && t.timezone);
  const keys = t.type === "once" ? ["at"] : t.type === "weekly" ? ["time", "on"] : ["time"];
  check(Object.keys(t).every(k => ["timezone", "type", ...keys].includes(k)));
  if (t.type === "once") instant(t.at);
  else {
    check((t.type === "daily" || t.type === "weekly") && typeof t.time === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t.time));
    if (t.type === "weekly") check(Array.isArray(t.on) && t.on.length && t.on.every(n => Number.isInteger(n) && n >= 1 && n <= 7));
  }
}

function localTime(task: Task, now: number) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: task.trigger.timezone, year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const { year, month, day, hour, minute } = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return { date: `${year}-${month}-${day}`, hour, minute };
}

function tasks(input: unknown): Task[] {
  check(Array.isArray(input) && input.length <= 100);
  const keys = new Set<string>();
  for (const task of input as Task[]) {
    validate(task);
    for (const key of [task.id, ...task.manualAliases ?? []]) {
      check(!keys.has(key));
      keys.add(key);
    }
    new Intl.DateTimeFormat("en-GB", { timeZone: task.trigger.timezone });
  }
  return input;
}

/** 匹配当前本地分钟. 夏令时回拨的重复分钟共用一个键, 不补跑错过的日期. */
export function dueTasks(input: unknown, now: number) {
  const due: { key: string; task: Task; date: string }[] = [];
  for (const task of tasks(input)) {
    if (task.paused) continue;
    const t = task.trigger;
    const { date, hour, minute } = localTime(task, now);
    const weekday = new Date(date + "T00:00:00Z").getUTCDay() || 7;
    const inWindow = (at: string) => now >= instant(at) && now - instant(at) < 60000;
    if (t.type === "once" ? inWindow(t.at) : t.time === `${hour}:${minute}` && (t.type === "daily" || t.on.includes(weekday))) {
      due.push({ key: `${task.id}.${t.type === "once" ? "once" : date}`, task, date });
    }
    if (task.manualAt && inWindow(task.manualAt)) {
      due.push({ key: `${task.id}.manual-${instant(task.manualAt)}`, task, date });
    }
  }
  return due;
}

type Due = ReturnType<typeof dueTasks>[number];

/** 每个阶段独占写入. 中断后即使记录不完整也不能据此重投. */
async function mark(dir: string, phase: string, sessionId?: string): Promise<void> {
  const handle = await open(join(dir, phase + ".json"), "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify({ at: new Date().toISOString(), sessionId }));
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** 复用 Gateway 生命周期轮询, 不持有第二个计时器, 也不等待模型完成. */
export class IndependentTasks {
  private readonly deps: Dependencies;
  private readonly runs: string;
  private stopped = false;
  private recovery?: Promise<void>;
  private warned = false;
  private readonly starting = new Set<Promise<void>>();

  constructor(deps: Dependencies) {
    this.deps = deps;
    this.runs = join(deps.directory, "independent-runs");
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled(this.starting);
  }

  private async guard(): Promise<void> {
    await this.deps.assertOwned();
    if (this.stopped) throw new Error("Gateway 已停止");
  }

  private warn(message: string): void {
    if (!this.stopped) void this.deps.alert(message).catch(() => undefined);
  }

  private async recover(): Promise<void> {
    const entries = await readdir(this.runs, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-z0-9_-]+\.(?:once|[\d-]+|manual-\d+|wx-[a-f0-9]{64})$/.test(entry.name)) continue;
      const dir = join(this.runs, entry.name);
      const files = await readdir(dir);
      if (files.some(f => ["settled.json", "uncertain.json", "interrupted.json"].includes(f))) continue;
      await this.guard();
      await mark(dir, "interrupted");
      this.warn(`独立任务 ${entry.name} 上次执行中断, 结果未确认, 未重投.`);
    }
  }

  private async config(): Promise<unknown> {
    const raw = await readFile(join(this.deps.directory, "independent-tasks.json"), "utf8").catch(error => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    return JSON.parse(raw);
  }

  private async ready(): Promise<void> {
    this.recovery ??= this.recover().catch(error => {
      this.recovery = undefined;
      throw error;
    });
    await this.recovery;
  }

  private async claim(item: Due): Promise<boolean> {
    await this.guard();
    await mkdir(this.runs, { recursive: true, mode: 0o700 });
    const dir = join(this.runs, item.key);
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    const start = this.launch(item, dir);
    this.starting.add(start);
    void start.finally(() => this.starting.delete(start));
    return true;
  }

  /** 只接受预配置的任务 ID 或完整短语, 不把微信原文拼进任务指令. */
  async inbound(text: string, route: string, messageId: string, receivedAt: string, now = Date.now()): Promise<string | undefined> {
    const command = text.trim();
    const explicit = /^\/task(?:\s|$)/iu.test(command);
    if (!explicit && (command.startsWith("/") || command.length > 128)) return;
    let matched = explicit;
    try {
      const list = tasks(await this.config());
      if (/^\/task\s+list$/iu.test(command)) {
        return list.map(t => `${t.id} - ${t.sessionName}${t.paused ? " (暂停)" : ""}`).join("\n") || "未配置独立任务.";
      }
      const id = /^\/task\s+run\s+([a-z0-9_-]+)$/iu.exec(command)?.[1];
      if (explicit && !id) return "用法: /task list 或 /task run <任务ID>";
      const task = list.find(t => explicit ? t.id === id : t.manualAliases?.includes(command));
      if (!task) return explicit ? "未找到该独立任务, 未执行." : undefined;
      matched = true;
      if (task.paused) return "任务已暂停, 未执行.";
      const date = localTime(task, now).date;
      const received = Date.parse(receivedAt);
      if (!route || !messageId || !Number.isFinite(received) || date !== localTime(task, received).date) {
        return "消息标识缺失或已跨日, 未执行. 请重新发起.";
      }
      await this.ready();
      const token = createHash("sha256").update(JSON.stringify([route, messageId])).digest("hex");
      const accepted = await this.claim({ task, date, key: `${task.id}.wx-${token}` });
      return accepted ? `已受理 ${task.id}, 将在新会话执行, 未改变定时计划.` : "该条消息已受理, 不重复执行.";
    } catch {
      if (matched) return "独立任务状态异常, 请核实配置及执行记录, 不自动重试.";
    }
  }

  /** 由串行 tick 调用. 配置整体校验通过后才允许启动, 不影响原生预唤醒. */
  async tick(now: number): Promise<void> {
    if (this.stopped) return;
    try {
      await this.ready();
      for (const item of dueTasks(await this.config(), now)) {
        if (this.starting.size >= 4 || this.stopped) break;
        await this.claim(item);
      }
      this.warned = false;
    } catch {
      if (!this.warned) this.warn("独立任务检查失败, 请核实配置、执行记录与 Gateway 所有权.");
      this.warned = true;
    }
  }

  private async launch({ key, task, date }: Due, dir: string): Promise<void> {
    let sessionId: string | undefined;
    const uncertain = async (error: unknown) => {
      await this.guard().then(() => mark(dir, "uncertain", sessionId)).catch(() => undefined);
      const detail = error instanceof TaskModelFailure ? error.message : "未确认完成";
      this.warn(`独立任务 ${key} ${detail}, 请核实执行记录, 未重投.`);
    };
    try {
      await mark(dir, "claimed");
      await this.guard();
      const { session } = await this.deps.create({ projectAlias: task.project, name: task.sessionName.replaceAll("{date}", date),
        activate: false, mode: "background", taskProfile: { model: task.model, thinking: task.thinking,
          ...(task.fallbackModels?.length ? { fallbackModels: task.fallbackModels } : {}) } });
      sessionId = session.sessionId;
      await this.guard();
      await mark(dir, "dispatching", sessionId);
      await this.guard();
      const id = sessionId;
      void this.deps.prompt(id, task.task.replaceAll("{date}", date).replaceAll("{trigger}", /\.(manual|wx)-/.test(key) ? "manual" : "scheduled")).then(async () => {
        await this.guard();
        await mark(dir, "settled", id);
      }).catch(uncertain);
    } catch (error) {
      await uncertain(error);
    }
  }
}
