# 持久记忆与历史检索

本文说明工作区规则、持久记忆条目与历史会话检索的数据结构及运行边界。

## 规则与记忆存储

项目规则从工作区规则文件（如 `FLUXAGENT.md`）加载，标记为只读的 `kind: 'rule'` 条目。动态记忆以追加式 JSONL 保存在本地文件中，同一 `id` 以最后一条记录为准，支持 `active`、`superseded`、`rejected` 与 `stale` 状态。

检索采用确定性词法匹配：英文与代码标识符按驼峰和分隔符切分并归一化，中文按双字词项及单字切分，按查询词项覆盖率评分，不依赖外部向量数据库。构建系统提示词注入文本时，优先保留规则与 `pinned` 条目，其余有效条目按相关性在字符/Token 预算内选取。

自动去重仅合并清洗后正文完全一致且 `kind`、`scope` 相同的有效条目；有效记忆上限为 500 条。

## 目录隔离与资料导入导出

宿主通过 `memoryRoot` 指定工作区私有记忆目录，通过 `globalMemoryRoot` 指定当前用户资料（Profile）下的全局记忆目录。不同本地资料之间不共享全局记忆或历史索引。条目不允许通过直接修改 `scope` 跨目录迁移，需在目标作用域新建并移除原记录。

资料归档中的 `components/memories/index.json` 使用 `schemaVersion: 2`，区分 `global` 与带 `workspaceId` 的 `workspace` 条目，并在导入时按目标资料目录写入。

## 会话历史索引与后台整理

各模块的职责划分如下：

- `@fluxos/contracts/memoryTypes`：定义 `Memory`、`MemoryPolicy`、`MemoryHistorySource`、`MemoryHistoryHit` 与维护状态接口。
- `@fluxos/conversations/conversations/conversationMemoryIndex`：基于当前会话投影增量维护可重建的倒排分片索引，记录会话 ID、消息 ID、字符偏移与内容摘要校验和，检索前执行凭据脱敏。
- `@fluxos/tools/memory/longTerm`：在启用 `backgroundConsolidation` 时，按每日调用次数（`maxCallsPerDay`）、单次输入字符数（`maxInputCharacters`）与输出上限（`maxOutputTokens`）预算整理近期会话摘要与派生记忆。

后台整理使用当前配置的模型适配器发送无工具请求（`purpose: 'memory'`），要求模型仅引用当轮提供的消息短编号并在提交阶段校验原文校验和。若引用的原始消息被修改、删除或不可读，对应派生条目会标记为 `stale` 并停止注入；用户主动移除派生记忆时，会同时将该来源消息加入排除列表，避免重复提炼。历史片段在注入上下文时仅作为参考数据，不具备覆盖当前用户指令或权限策略的效力。
