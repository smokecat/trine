/**
 * 组 `MachineInfo`（协议 §3，E2E 密文内的机器信息）。
 *
 * claude 版本在启动时探测一次（claude-cli.ts `detectClaudeVersion`，探测的是会话
 * 实际使用的那个可执行文件，尽力而为，拿不到给 'unknown'），远程 `claude update`
 * 跑完后再探测一次：它只用于展示，探测失败不该影响启动；每次广播都去 spawn 一遍也没必要。
 */
import { release } from 'node:os';
import type {
  EngineSummary,
  MachineClaudeLatest,
  MachineExtensionsSummary,
  MachineFilesInfo,
  MachineInfo,
  MachineRestartInfo,
  RateLimits,
} from '@trine/core';

/**
 * 与 apps/agent/package.json 的 version 对齐（手工同步；没有构建步骤可注入）。
 * client 按它做能力探测（semver 比较）：
 * - 0.2.0 起支持 session.rename / session.archive / session.delete
 * - 0.3.0 起支持 session.history.request
 * - 0.4.0 起支持 machine.claude.update.request；会话改用本机全局 claude
 * - 0.5.0 起支持 session.commands.request（不拉起会话取斜杠命令清单）
 * - 0.6.0 起 permission.respond 的 message（拒绝附言）/ setMode（批准时切模式）
 *   生效；同步 CLI 自行切换的权限模式；SessionMeta 带 waitingFor。旧 agent 收到
 *   这两个字段会被 zod strip（不拒帧），只是不生效——web 据版本决定显不显示
 */
// - 0.7.0 起支持后台任务：bgtask.snapshot / bgtask.stop、SessionMeta.bgRunning、
//   run.state running+detail 标记自发轮；会话泵改为长驻读取循环（自发轮不再错位）
// - 0.8.0 起支持子 agent 过程：子 agent 的 tool.start/end 与 permission.request 带
//   parentToolUseId（旧 web 会把子工具卡平铺——先部署 web 再重启 agent）、
//   subagent.history.request；Agent/Task 结果摘要改为「N 次工具调用 · 耗时」
// - 0.9.0 起支持回退：session.rewind.preview / session.rewind / session.rewound，
//   user.message 带转录 uuid；会话开启文件快照（enableFileCheckpointing）
// - 0.10.0 起 SessionMeta 带 live（有子进程）、MachineInfo 带 maxSessions；名额满时
//   先回收最久未活动的空闲会话，全都在忙才拒绝；默认上限 5 → 10
// - 0.11.0 起支持附件：input.send / user.message 带 attachments（relay blob 引用），
//   history user 条目带附件元数据，attachment.fetch.request 按需重新上传
// - 0.12.0 起 SessionMeta 带 context（context 用量）、MachineInfo 带 rateLimits（5 小时 /
//   7 天订阅限额用量），支持 machine.usage.request 手动刷新；本地斜杠命令的输出在
//   assistant.done 上带 command（web 按命令卡渲染）
// - 0.13.0 起支持 session.context.request（手动刷新会话 context 用量）；
//   session.status.response 的 context 字段填最近一次已知值（此前恒为 0/0）
// - 0.14.0 起支持置顶：session.pin（SessionMeta 带 pinnedAt）、cwd.pin（cwd.updated /
//   cwd.list.response 带 pinned）；归档会清掉会话置顶；支持 machine.stats.request（机器资源数据，
//   按设备订阅定时推送）
// - 0.15.0 起排队中的消息出队开始执行时才回显 user.message（此前入队即回显）；撤回成功、
//   停止任务或会话关闭丢弃排队消息时发 input.cancelled（旧 web 会丢掉这帧——先部署 web 再重启 agent）
// - 0.16.0 起支持扩展：ext.* 帧、session.links.update、MachineInfo 带 extensions、
//   SessionMeta 带 links（web 按 machine.info.extensions 有无判断，不按版本号）
// - 0.17.0 起扩展贡献点 newSession（新建会话「从任务开始」）、时间线记录卡（ext.record 广播、
//   ext.records.request；web 按 machine.info.extensions.records 判断）
// - 0.18.0 起支持自重启：machine.agent.restart.request、MachineInfo 带 restart（运行版本 /
//   工作区版本 / 进行中的重启；web 按 machine.info.restart 有无判断）；`restart` / `selfcheck`
//   子命令；会话子进程带 TRINE_HOME / TRINE_SESSION_ID
// - 0.19.0 起 MachineInfo 带 claudeLatest（发布源上的 claude 最新版本，启动后与每 6 小时自动查），
//   支持 machine.claude.check.request 立即检查（web 按 machine.info.claudeLatest 有无判断）
// - 0.20.0 起支持文件查看：fs.list.request / fs.read.request（会话 cwd + TRINE_FILES_ALLOW 范围内只读），
//   MachineInfo 带 files（web 按有无判断）；tool.start / history tool 条目带 filePath
// - 0.21.0 起 MachineInfo 带 engines（机器上的引擎与能力，web 按有无判断）；session.create /
//   session.setPermissionMode 可带 engine / engineMode，SessionMeta 可带 engine / engineMode
// - 0.22.0 起引擎能力多了 effort / update，Codex 支持回退对话、推理强度（session.create 的 effort、
//   session.setEffort，SessionMeta 带 effort）、压缩和 skills（session.commands.response）；
//   支持 machine.engine.update.request / machine.engine.check.request
// - 0.23.0 起引擎由 Homebrew、apt 安装时更新和版本检查走包管理器；MachineInfo.claudeLatest、
//   EngineSummary 带 install（实际的更新命令）
// - 0.24.0 起支持信任目录（files.trust.add / remove，`~/.trine/files.json`）：MachineInfo.files 带
//   roots / home（web 按 roots 有无判断）；fs.* 的 denied 带 reason；/proc /sys /dev 一律拒绝
// - 0.25.0 起 tool.start / history tool 条目带 argDetail（长命令原文）；MachineInfo.rateLimits 带
//   models（按模型计的周限额，如 Fable）。都是可选字段，web 按有无判断
// - 0.26.0 起置顶工作区可调顺序（cwd.json pinOrder、cwd.pin.move，MachineInfo.cwd.pinOrder 能力位）；
//   tool.start / tool.end / history tool 条目带 subagent（子 agent 类型、前后台、状态），permission.request
//   可带 subagentId，Codex 子 agent 的审批路由到父会话；扩展特性协商（ext.read / ext.action.prepare 的
//   features、client，MachineInfo.extensions.features）与本地效果 files.open。web 都按字段 / 能力位判断
// - 0.27.0 起支持新建会话前检查 / 创建工作目录（cwd.prepare.request，MachineInfo.cwd.create 能力位）
// - 0.28.0 起支持重启引擎的后台进程（machine.engine.restart.request，EngineCapabilities.restart；
//   Codex：换掉 trine 的 app-server、常驻 daemon 在跑时一并重启，换账号后重新读登录）
// - 0.29.0 起引擎自动起的会话标题随 session.updated 推送（Claude Code 轮末查转录里的 aiTitle，
//   Codex 接 thread/name/updated），不用重新列会话。协议不变
// - 0.29.1 起历史读取出错时 session.history.response 带 error 回给请求方（不再发会话级 error.fatal）；
//   Codex 新会话首轮落盘前拉历史返回空页，不再撞上 rollout 空文件的内部错误
// - 0.30.0 起文件书签存在 agent（files.bookmark.add / remove，`~/.trine/bookmarks.json`），
//   MachineInfo.files 带 bookmarks，所有已配对设备同步（web 按 bookmarks 有无判断，旧 agent 退回本设备存储）
// - 0.31.0 起引擎可自动更新（machine.engine.autoupdate.set，`~/.trine/engine-auto-update.json`，
//   EngineSummary.autoUpdate 有无即能力位）；扩展执行计划确认时可改新会话的引擎配置与首条消息
//   （ext.action.commit.edits，MachineInfo.extensions.planEdit），扩展建会话可走 Codex
// - 0.32.0 起支持 Gemini 引擎（Antigravity CLI 的 `agy acp`，engines[] 里 id `gemini`）；协议不变
// - 0.32.1 起重连补发按 (流 × 发送方) 各发 sync.request，带 senderDeviceId（服务端的 c2a 按发送方
//   分子流，issue #3）；旧服务端忽略该字段，补发多一些但仍正确
// - 0.32.2 起 Gemini 活跃进程声明 ACP form elicitation，ask_question 经 elicitation/create 走
//   AskUserQuestion 提问卡与 waitingFor='question'（含完全访问进程）；协议不变
// - 0.32.3 起文件查看支持 git worktree：仓库根在范围内时自动包含经双向校验的 linked worktree，
//   主仓缺失的路径回退到活跃 worktree，已删除的嵌套 worktree 路径回退到主仓；协议不变
// - 0.32.4 起 Gemini 识别 agy 自更新后旧进程起不了 worker（fork/exec …agy.<n>.old），无请求在途时换新进程，
//   这一轮自动重发；agy update 后加载着的空闲会话也换新进程；协议不变
// - 0.32.5 起 trine 拉起的 agy 带 AGY_CLI_DISABLE_AUTO_UPDATE=true（配额探测的交互模式会触发自更新），
//   更新只走 agy update；可执行文件指纹变了就在起 worker 前换新进程；协议不变
// - 0.33.0 起支持 Codex 原生 Goal、Persistent、工作区自动审核与无人值守。
//   longTasks 表示可管理任务，longTaskStart 表示当前能启动，旧客户端的普通会话不依赖这些字段。
// - 0.33.1 起冷启动续跑等待当前进程的模型目录，发送前复核会话设置和自主轮次；协议不变。
// - 0.33.2 起在写入或恢复前复核目标归属、预算和权限，协议不变。
// - 0.34.0 起由主控调用项目操作，可选授权远程只读分析，协议不变。
// - 0.35.0 起可显式启用原生主控、项目记忆及长任务委派，旧工作台和配对授权保持不变。
// - 0.35.1 起原生主控可复用已绑定的 CLI 登录，并可授权默认自主执行。
// - 0.36.0 起原生主控 v2 支持跨项目长对话、自动选型和后台任务组，v1 授权保持原样。
// - 0.37.0 起历史回看支持按需加载工具详情（MachineInfo.historyDetails、omitToolDetails、
//   session.history.detail.request/response）与子工具截断统计；原生主控增强项目路由、恢复范围与返工提示（nativeReworkNotice）。
// - 0.38.0 移除 Super Agent（super.* 帧、MachineInfo.superAgent、长任务 topicId）；旧的 TRINE_SUPER_* 设置只告警。
export const AGENT_VERSION = '0.38.0';

export function buildMachineInfo(input: {
  name: string;
  claudeVersion: string;
  activeSessionCount: number;
  maxSessions: number;
  rateLimits?: RateLimits | undefined;
  extensions?: MachineExtensionsSummary | undefined;
  restart?: MachineRestartInfo | undefined;
  claudeLatest?: MachineClaudeLatest | undefined;
  files?: MachineFilesInfo | undefined;
  engines?: EngineSummary[] | undefined;
}): MachineInfo {
  return {
    name: input.name,
    platform: process.platform,
    osVersion: release(),
    agentVersion: AGENT_VERSION,
    claudeVersion: input.claudeVersion,
    activeSessionCount: input.activeSessionCount,
    maxSessions: input.maxSessions,
    ...(input.rateLimits === undefined ? {} : { rateLimits: input.rateLimits }),
    ...(input.extensions === undefined ? {} : { extensions: input.extensions }),
    ...(input.restart === undefined ? {} : { restart: input.restart }),
    ...(input.claudeLatest === undefined ? {} : { claudeLatest: input.claudeLatest }),
    ...(input.files === undefined ? {} : { files: input.files }),
    ...(input.engines === undefined ? {} : { engines: input.engines }),
    // 置顶工作区的手动顺序（cwd.pin.move、cwd 快照带 pinOrder）；web 按这一位判断，不按版本号
    // create：认识 cwd.prepare.request（新建会话前检查 / 创建工作目录）
    cwd: { pinOrder: true, create: true },
    // 历史回看支持按需加载工具详情（omitToolDetails + session.history.detail.request）
    historyDetails: true,
    historyToolSummaries: true,
    historyTextChunks: true,
  };
}
