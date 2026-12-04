# 工具结果、效果回执与恢复建议

本文说明 `@fluxos/contracts`、`@fluxos/tools` 与 `@fluxos/agent-runtime` 中工具执行结果、变更回执与错误恢复契约的边界。

## 文件版本与编辑回执

`read_file` 在完整读取 UTF-8 文件（不超过 256 KiB）时返回内容哈希 `sourceVersion`。调用 `edit_file` 或 `multi_edit` 时传入 `source_version` 可在目标文件已被外部修改时拒绝覆盖写入。`apply_patch` 支持通过 `source_versions` 传入各待修改、删除或移动源文件的预期版本，并在单文件锁内再次核对版本；新增文件和移动目标路径必须尚不存在。已确认写入或删除的路径在 `PatchReceipt` 中记录 `beforeVersion` 与 `afterVersion`。对于统一使用 CRLF 的文件，精确片段替换可匹配 LF 输入并保持原有行尾格式。

## 执行状态与原始输出分离

`ToolResult.output` 仅保存工具原始输出文本；输出是否以 `Error:` 等字样开头不参与成功或失败判定。运行期派发失败必须显式设置 `isError: true` 并附带结构化 `errorKind`（`validation`、`permission`、`environment`、`execution`、`timeout`、`abort`）。

`toolResultExecutionStatus` 为实时执行、统计、历史回放和模型消息提供统一状态计算：

- 若存在 `interruption` 或 `errorKind === 'abort'`，状态为 `cancelled`。
- 若 `isError === true`，状态为 `failed`。
- `patch` 与 `tasks` 回执依据 `data.status === 'completed'` 判定 `completed` 或 `failed`。
- `command` 结果依据 `process` 状态与 `expectedExitCodes` 判定：`running` 保持运行态，`aborted` 为 `cancelled`，`exited` 且退出码包含在 `expectedExitCodes`（默认 `[0]`）中为 `completed`，其余退出码、信号终止或超时均为 `failed`。

## 副作用等级与重试提示

失败或中断的工具结果可附带 `ToolRecovery`：

| `effects` | 含义 |
| --- | --- |
| `none` | 本次调用在产生修改前已拒绝或取消，或工具仅声明只读操作 |
| `committed` | 已确认目标变更写入完成（不承诺后续未被其他操作再次修改） |
| `partial` | 批量操作中部分变更已提交，其余未完成 |
| `unknown` | 调用已进入执行阶段但未获得明确结果确认，重试前需先检查现场 |

`retry` 字段（`after_correction`、`after_permission`、`after_environment`、`after_inspection`、`explicit_request`）仅作为给模型与宿主的恢复条件说明，不触发自动重放。`apply_patch` 回执分别列出 `committed`、`pending` 与 `unknown` 文件集合及失败阶段，不做隐式回滚。

## 任务变更回执

`create_tasks`、`update_task` 及依赖更新返回 `data.kind = 'tasks'`（`TaskMutationReceipt`），包含实际生效的 `TaskNode` 快照、`completed | partial | failed` 状态以及按输入索引记录的失败项。会话恢复时直接还原已确认的任务快照，不会重新执行历史输入参数。

## 持久化与模型序列化

`copyToolResultDetails` 深拷贝 `recovery`、`data`、`errorKind`、`interruption`、`retrieval`、`changeSummary`、`outputSource`、`operation` 与 `attachments`，保证实时事件、持久化日志与回放投影读取一致的结构化字段。

发往 OpenAI Chat Completions、OpenAI Responses 与 Anthropic Messages 的工具结果消息共享统一的文本/JSON 结构，包含执行状态、错误类别、恢复建议与原始输出；图像附件按各协议原生多模态块编码。若历史记录缺少配对的工具结果，序列化层仅注入结果缺失与效果未知的占位说明，不伪造执行成功。
