/** Pi 已报告该轮中断, 不代表之前的操作已回滚. */
export class WorkerTurnAbortedError extends Error {
  constructor() {
    super("本轮任务已中断, 已执行的操作不会自动撤销.");
    this.name = "WorkerTurnAbortedError";
  }
}
