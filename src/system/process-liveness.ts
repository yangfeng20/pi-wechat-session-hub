import { spawnSync } from "node:child_process";
import { join } from "node:path";

const TASKLIST_TIMEOUT_MS = 3000;
const TASKLIST_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const PROCESS_START_PROBE_TIMEOUT_MS = 4000;
const PROCESS_BIRTH_TOLERANCE_MS = 15_000;

/**
 * 读取操作系统报告的进程启动时间毫秒时间戳.
 *
 * @param pid 目标进程 ID.
 * @returns 进程启动时间; 查询失败或不支持时返回 undefined.
 */
export function probeProcessStartTimeMs(pid: number): number | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
    return undefined;
  }
  if (process.platform === "win32") {
    return probeWindowsProcessStartTimeMs(pid);
  }
  if (process.platform === "linux" || process.platform === "darwin") {
    return probePosixProcessStartTimeMs(pid);
  }
  return undefined;
}

/**
 * 从记录的进程启动标识解析启动时间.
 *
 * @param pid 记录的进程 ID.
 * @param processBirthId 形如 <pid>:<epochMs> 的启动标识.
 * @returns 启动时间毫秒时间戳; 格式不匹配时返回 undefined.
 */
export function parseProcessBirthTimestamp(pid: number, processBirthId: string): number | undefined {
  const separator = processBirthId.indexOf(":");
  if (separator <= 0) {
    return undefined;
  }
  const recordedPid = Number(processBirthId.slice(0, separator));
  const recordedStart = Number(processBirthId.slice(separator + 1));
  if (
    !Number.isSafeInteger(recordedPid) ||
    recordedPid !== pid ||
    !Number.isFinite(recordedStart) ||
    recordedStart <= 0
  ) {
    return undefined;
  }
  return recordedStart;
}

/**
 * 比较记录的启动标识与操作系统报告的启动时间, 仅确认“新进程复用了旧 PID”.
 *
 * 无法取得可比较的时间时返回 unknown, 由调用方按保守存活处理.
 *
 * @param pid 记录的进程 ID.
 * @param processBirthId 记录的启动标识.
 * @param observedStartMs 操作系统报告的进程启动时间.
 * @param toleranceMs 允许的启动标识误差毫秒数.
 * @returns mismatch 表示 PID 已被更晚启动的进程复用; match/unknown 表示不能判定为复用.
 */
export function classifyProcessIdentity(
  pid: number,
  processBirthId: string,
  observedStartMs: number | undefined,
  toleranceMs = PROCESS_BIRTH_TOLERANCE_MS,
): "match" | "mismatch" | "unknown" {
  const recordedStart = parseProcessBirthTimestamp(pid, processBirthId);
  if (recordedStart === undefined || observedStartMs === undefined || !Number.isFinite(observedStartMs)) {
    return "unknown";
  }
  if (observedStartMs > recordedStart + toleranceMs) {
    return "mismatch";
  }
  return "match";
}

/**
 * 判断 registry 记录的进程是否仍存活, 并识别 PID 被其他进程复用的情况.
 *
 * 该函数只做核验, 不会终止任何进程; 查询失败时保守视为存活.
 *
 * @param pid registry 记录的进程 ID.
 * @param processBirthId registry 记录的启动标识.
 * @param probe 可注入的进程启动时间探测函数.
 * @returns 记录仍可能对应原进程时返回 true; 明确退出或 PID 已复用时返回 false.
 */
export function isRecordedProcessAlive(
  pid: number,
  processBirthId: string,
  probe: (pid: number) => number | undefined = probeProcessStartTimeMs,
): boolean {
  if (!isProcessAlive(pid)) {
    return false;
  }
  const recordedStart = parseProcessBirthTimestamp(pid, processBirthId);
  if (recordedStart === undefined) {
    return true;
  }
  let observedStart: number | undefined;
  try {
    observedStart = probe(pid);
  } catch {
    return true;
  }
  return classifyProcessIdentity(pid, processBirthId, observedStart) !== "mismatch";
}

/**
 * 通过 PowerShell CIM 查询 Windows 进程创建时间.
 *
 * @param pid 目标进程 ID.
 * @returns 启动时间毫秒时间戳或 undefined.
 */
function probeWindowsProcessStartTimeMs(pid: number): number | undefined {
  const powershellPath = process.env.SystemRoot
    ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
  const command = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction SilentlyContinue; if ($null -ne $p -and $null -ne $p.CreationDate) { [DateTimeOffset]$p.CreationDate | ForEach-Object { $_.ToUnixTimeMilliseconds() } }`;
  const result = spawnSync(
    powershellPath,
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024,
      timeout: PROCESS_START_PROBE_TIMEOUT_MS,
      windowsHide: true,
    },
  );
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
    return undefined;
  }
  const parsed = Number(result.stdout.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * 通过 ps 查询 POSIX 进程已运行秒数并换算启动时间.
 *
 * @param pid 目标进程 ID.
 * @returns 启动时间毫秒时间戳或 undefined.
 */
function probePosixProcessStartTimeMs(pid: number): number | undefined {
  const result = spawnSync("ps", ["-o", "etimes=", "-p", String(pid)], {
    encoding: "utf8",
    maxBuffer: 64 * 1024,
    timeout: PROCESS_START_PROBE_TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
    return undefined;
  }
  const elapsedSeconds = Number(result.stdout.trim());
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 0) {
    return undefined;
  }
  return Date.now() - Math.floor(elapsedSeconds * 1000);
}

/**
 * 判断指定进程是否仍可能运行, 只有明确确认进程不存在时才返回 false.
 *
 * Windows 上 process.kill(pid, 0) 的 EPERM 可能对应已退出的 PID, 因此会用 tasklist 快照复核.
 *
 * @param pid 操作系统进程 ID.
 * @returns 进程存在或状态不明确时返回 true.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return true;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "ESRCH") {
      return false;
    }
    if (
      process.platform === "win32" &&
      isNodeError(error) &&
      (error.code === "EPERM" || error.code === "EACCES")
    ) {
      return isWindowsProcessAlive(pid);
    }
    return true;
  }
}

/**
 * 使用 Windows 进程快照复核 PID 是否存在.
 *
 * @param pid 操作系统进程 ID.
 * @returns tasklist 确认 PID 存在时返回 true; 查询失败或结果不完整时保守返回 true.
 */
function isWindowsProcessAlive(pid: number): boolean {
  const tasklistPath = process.env.SystemRoot
    ? join(process.env.SystemRoot, "System32", "tasklist.exe")
    : "tasklist.exe";
  const result = spawnSync(tasklistPath, ["/FO", "CSV", "/NH"], {
    encoding: "buffer",
    maxBuffer: TASKLIST_MAX_BUFFER_BYTES,
    timeout: TASKLIST_TIMEOUT_MS,
    windowsHide: true,
  });

  if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout)) {
    return true;
  }

  const processIds = parseTasklistProcessIds(result.stdout);
  return processIds.size === 0 || processIds.has(pid);
}

/**
 * 从 tasklist CSV 快照中提取进程 ID 列.
 *
 * @param output tasklist 标准输出字节.
 * @returns 成功解析出的进程 ID 集合.
 */
function parseTasklistProcessIds(output: Buffer): Set<number> {
  const processIds = new Set<number>();
  for (const line of output.toString("latin1").split(/\r?\n/)) {
    const match = /^"[^"]*","(\d+)"/.exec(line);
    if (match) {
      processIds.add(Number(match[1]));
    }
  }
  return processIds;
}

/**
 * 判断未知值是否为携带 Node 错误码的异常.
 *
 * @param error 待判断值.
 * @returns 值为带错误码的 Error 时返回 true.
 */
function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
