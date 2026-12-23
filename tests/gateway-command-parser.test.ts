import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { gatewayHelp, HELP_TOPICS, HELP_USAGE } from "../src/gateway/command-help.ts";
import {
  GatewayCommandParseError,
  parseGatewayCommand,
} from "../src/gateway/command-parser.ts";

test("微信帮助兼容无参数入口, 未知主题和多余参数不作为工作指令", () => {
  assert.deepEqual(parseGatewayCommand("/help"), { kind: "help" });
  assert.deepEqual(parseGatewayCommand("/HELP TASK"), { kind: "help", topic: "task" });
  for (const invalid of ["/help missing", "/help task run", "/help constructor", "/help __proto__"]) {
    assert.throws(() => parseGatewayCommand(invalid),
      error => error instanceof GatewayCommandParseError && error.message.includes(HELP_USAGE));
  }
  assert.throws(() => parseGatewayCommand("/status extra"), /\/task list.*\/task run.*\/renew.*\/help/);
});

test("帮助主题在命令解析、微信总览、首页和速查表中保持一致", () => {
  const overview = gatewayHelp();
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const guide = readFileSync(new URL("../docs/guide/commands.md", import.meta.url), "utf8");
  assert.ok(guide.includes(HELP_USAGE));
  for (const topic of Object.keys(HELP_TOPICS)) {
    const input = "/help " + topic;
    assert.deepEqual(parseGatewayCommand(input), { kind: "help", topic });
    for (const source of [overview, readme, guide]) assert.ok(source.includes(input), input);
  }
  const examples = [
    "/new --name 文档检查", "/sessions --state saved", "/resume 12", "/last 12",
    "/stop 12", "/abort 12", "/projects", "/task list", "/task run weekly-check",
    "/router on", "/router model status", "/watch --all", "/status", "/renew", "/retry msg --confirm",
  ];
  for (const command of examples) {
    const name = command.match(/^\S+(?: (?:list|run|model))?/)![0];
    assert.notEqual(parseGatewayCommand(command).kind, "prompt");
    assert.ok(overview.includes(name) && guide.includes(name), name);
  }
});

test("解析新建后台 session, 支持带空格的 session name", () => {
  assert.deepEqual(
    parseGatewayCommand('/new --project demo --name "调查应用错误"'),
    {
      kind: "new",
      projectAlias: "demo",
      name: "调查应用错误",
    },
  );
  assert.deepEqual(parseGatewayCommand("/new --mode ui"), {
    kind: "new",
    mode: "ui",
  });
  assert.deepEqual(parseGatewayCommand("/new --mode background"), {
    kind: "new",
    mode: "background",
  });
});

test("解析会话列表筛选、恢复和显式重试确认", () => {
  assert.deepEqual(
    parseGatewayCommand("/sessions"),
    {
      kind: "sessions",
      state: "active",
    },
  );
  assert.deepEqual(
    parseGatewayCommand("/sessions --project demo --state saved"),
    {
      kind: "sessions",
      projectAlias: "demo",
      state: "saved",
    },
  );
  assert.throws(() => parseGatewayCommand("/sessions --page 2"), GatewayCommandParseError);
  assert.deepEqual(
    parseGatewayCommand('/resume "调查应用错误"'),
    {
      kind: "resume",
      selector: "调查应用错误",
    },
  );
  assert.deepEqual(
    parseGatewayCommand("/retry wx-message-1 --confirm"),
    {
      kind: "retry",
      messageId: "wx-message-1",
      confirmed: true,
    },
  );
});

test("解析 /watch 总览参数", () => {
  assert.deepEqual(parseGatewayCommand("/watch"), { kind: "watch", all: false });
  assert.deepEqual(parseGatewayCommand("/watch --all"), { kind: "watch", all: true });
  assert.throws(() => parseGatewayCommand("/watch --project demo"), GatewayCommandParseError);
});

test("解析 /watch 总览参数", () => {
  assert.deepEqual(parseGatewayCommand("/watch"), { kind: "watch", all: false });
  assert.deepEqual(parseGatewayCommand("/watch --all"), { kind: "watch", all: true });
  assert.throws(() => parseGatewayCommand("/watch --project demo"), GatewayCommandParseError);
});

test("解析 /last 只读查询参数", () => {
  assert.deepEqual(parseGatewayCommand("/last"), { kind: "last" });
  assert.deepEqual(parseGatewayCommand("/last 3"), { kind: "last", selector: "3" });
  assert.deepEqual(
    parseGatewayCommand('/last "调查应用错误"'),
    { kind: "last", selector: "调查应用错误" },
  );
  assert.throws(() => parseGatewayCommand("/last 1 2"), GatewayCommandParseError);
});

test("普通文本作为 prompt, 未知 slash command fail-closed", () => {
  assert.deepEqual(parseGatewayCommand("继续排查这个问题"), {
    kind: "prompt",
    text: "继续排查这个问题",
  });
  assert.throws(() => parseGatewayCommand("/unknown command"), GatewayCommandParseError);
  assert.throws(() => parseGatewayCommand("/new --mode terminal"), GatewayCommandParseError);
  assert.throws(() => parseGatewayCommand("/resume 1 --mode ui"), GatewayCommandParseError);
});

test("/projects parser 保留原始引号供项目命令解析器使用", () => {
  assert.deepEqual(
    parseGatewayCommand('/projects add demo --name "示例项目" --path "D:\\Projects\\demo"'),
    {
      kind: "projects",
      arguments: 'add demo --name "示例项目" --path "D:\\Projects\\demo"',
    },
  );
});

test("/renew 无参数直接续命, 带参数时报错", () => {
  assert.deepEqual(parseGatewayCommand("/renew"), { kind: "renew" });
  assert.throws(() => parseGatewayCommand("/renew extra"), GatewayCommandParseError);
});

test("解析智能路由模式命令", () => {
  assert.deepEqual(parseGatewayCommand("/router on"), { kind: "router", action: "on" });
  assert.deepEqual(parseGatewayCommand("/router off"), { kind: "router", action: "off" });
  assert.deepEqual(parseGatewayCommand("/router status"), { kind: "router", action: "status" });
  assert.throws(() => parseGatewayCommand("/router maybe"), GatewayCommandParseError);
});

test("解析 /router model 子命令并保留完整 provider/id", () => {
  assert.deepEqual(parseGatewayCommand("/router model list"), { kind: "routerModel", action: "list" });
  assert.deepEqual(parseGatewayCommand("/router model status"), { kind: "routerModel", action: "status" });
  assert.deepEqual(parseGatewayCommand("/router model default"), { kind: "routerModel", action: "default" });
  assert.deepEqual(parseGatewayCommand("/router model previous"), { kind: "routerModel", action: "previous" });
  assert.deepEqual(parseGatewayCommand("/router model 2"), { kind: "routerModel", action: "index", index: 2 });
  assert.deepEqual(parseGatewayCommand("/router model openrouter/deepseek-chat"), {
    kind: "routerModel",
    action: "select",
    query: "openrouter/deepseek-chat",
  });
  assert.throws(() => parseGatewayCommand("/router model 能换成混元吗"), GatewayCommandParseError);
});

test("解析 /abort 与 /stop --force 生命周期命令", () => {
  assert.deepEqual(parseGatewayCommand("/abort"), { kind: "abort" });
  assert.deepEqual(parseGatewayCommand("/abort 3"), { kind: "abort", selector: "3" });
  assert.deepEqual(parseGatewayCommand('/abort "短链排查"'), { kind: "abort", selector: "短链排查" });
  assert.deepEqual(parseGatewayCommand("/stop"), { kind: "stop" });
  assert.deepEqual(parseGatewayCommand("/stop 3"), { kind: "stop", selector: "3" });
  assert.deepEqual(parseGatewayCommand("/stop 3 --force"), { kind: "stop", selector: "3", force: true });
  assert.deepEqual(parseGatewayCommand("/stop --force"), { kind: "stop", force: true });
  assert.throws(() => parseGatewayCommand("/abort 1 2"), GatewayCommandParseError);
  assert.throws(() => parseGatewayCommand("/stop --force --force"), GatewayCommandParseError);
  assert.throws(() => parseGatewayCommand("/stop --unknown"), GatewayCommandParseError);
});
