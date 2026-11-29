# 工具结果、效果收据与恢复建议

更新日期：2026-11-24。内核是 FluxOs，桌面代理是 FluxAgent。

## 编码工具的版本与验证

普通行读取在捕获完整 UTF-8 文件（最多 256 KiB）后返回 `file.sourceVersion`。它与语义导航位置使用同一个内容 SHA-256。将它交给 `edit_file` 或 `multi_edit` 的 `source_version` 可以拒绝基于旧版本的写入。`apply_patch` 接受 `source_versions` 数组，使用时需要提供每个更新、删除或移动源的版本。预检通过后，现有文件锁内再次校验原始版本。新增路径和移动目标必须尚未存在。补丁最多读取单文件 8 MiB、整批 32 MiB 的源文本。已确认的补丁效果携带对应的内容版本。较大文件仍有流式读取与精确片段匹配。字节分页的版本用于同一 byte range。

精确编辑复用检查时读取的原始内容与实际提交的新内容生成改动回执。编号读取可以直接供编辑使用。对统一 CRLF 的文件，接受从行读取复制的 LF 片段并保留原有行尾。回执记录 beforeVersion、afterVersion 与已有差异信息。

`discover_tests` 从指定包目录向上读取 `package.json`、常规 Vitest 配置路径与本地 Vitest 入口。标准测试脚本可给出运行目录和参数，复杂脚本需要检查。请求 `run_command` 的 `verification="vitest"` 时，运行项目本地 Vitest 并通过 `--reporter=json` 写到 stdout。调用沿用现有审批和取消。验证回执区分通过、失败、零执行、结果无法确认和中断，并保留测试文件、断言计数及有上限的失败信息。`verification_paths` 记录指定源码、测试和配置在运行前后的观察版本。

前台 `run_command` 能为单一、静态的 pytest 调用自动生成回执，例如 `python3 -m pytest -q tests/test_labels.py`，也支持 `pytest`、`uv run pytest` 和 `poetry run pytest`。自动捕获沿用普通 Shell 调用。用 `verification="pytest"` 和 `verification_paths` 绑定实际验证的文件版本，环境覆盖通过 `env` 传入。管道、追加命令和查询选项按原样执行。`discover_tests` 从配置文件发现候选入口，解释器与依赖需要按项目确认。

宿主在同一 pytest 进程内注册独立的报告插件，使用 pytest 自带的 JUnit 记录器。命令行、项目配置和 `PYTEST_ADDOPTS` 中的项目报告路径和格式继续由 pytest 处理。宿主私有报告采用 xunit1，结束后做有界读取并清理临时文件。记录器被禁用或没能生成完整数据时，回执标记为未确认或中断。通过回执同时依赖完整报告和进程退出状态。回执分别记录实际用例结果与收集错误，行号对应测试定义。命令日志保留原始输出，回执通过 `logSource` 回链。 [pytest JUnit 记录器](https://docs.pytest.org/en/stable/_modules/_pytest/junitxml.html)

验证回执随命令结果保存在当前会话事件，压缩交接保留最近一次结构化验证。若回执含 `logSource`，可在同一会话用 `read_tool_result` 取回保留的命令日志。从偏移 0 读取时，`verificationCheck` 将历史结果和当前观察分开，报告已观察输入匹配、过期或无法确认。匹配的范围等于原来记录的文件集合。日志是 JSONL，分页用 UTF-8 字节偏移。工具权限和当前工作区重新校验，日志读取沿用运行时的轮转与保留窗口。

## 状态与原始内容分开

`ToolResult.output` 是原始工具内容；`Error:`、`Unknown tool:`、中文失败信息都不能决定调用状态。运行时派发中的普通字符串仅表示成功内容；失败必须返回带 `isError` 的结构。`ToolDispatchResult.isError` 必填。

`errorKind` 表示 validation / permission / environment / execution / timeout / abort。已知的准入、参数、运行环境和取消分支直接赋值；无法进一步确认的执行异常归为 execution。宿主能够确认的底层类别通过 `Result.errorKind` 传递，不能靠正文里的 permission、timeout 等词升级类别。

`toolResultExecutionStatus` 是运行、统计、回放和模型消息的共同状态函数。命令的 `isError` 表示调用/捕获结果；进程的 exit code、signal、running、timed_out、aborted 及 expectedExitCodes 独立保存。例如捕获到 exit 7 可以 `isError=false`，但执行状态仍为 failed。后台启动/轮询调用可以已返回，其进程仍 running。

## 效果和重试条件

失败或取消的生产结果携带 `recovery`：

| effects | 含义 |
| --- | --- |
| none | 已知本次调用未提交相关修改，或声明的操作只有读取 |
| committed | 已确认操作提交；不是持久化完成或当前内容未再改变的保证 |
| partial | 已确认部分操作提交，其余尚未完成 |
| unknown | 已派发操作但未获得效果确认，必须检查 |

`retry` 是条件，不是自动重放许可：after_correction、after_permission、after_environment、after_inspection、explicit_request。只要存在已提交、部分提交或未知效果，就要求先检查；仍需满足当前权限和用户的停止/继续意图。读取到某个进程退出不能证明该命令没有文件或外部副作用。

生命周期在准入前保留 none；派发后根据工具声明保守记录未知效果；提交后取消保留既有收据、附件与变更摘要。文件写/删继续使用底层 mutation 回执。patch 保留完整 committed/pending/unknown 路径和失败阶段，不回滚、不猜原子性。

## 任务变更收据与恢复

create_tasks、update_task 和依赖变更返回 `data.kind=tasks`：实际确认的任务节点、completed/partial/failed、逐输入索引的 create/dependency 失败原因。

批量创建不是事务。创建成功但依赖失败为 partial；已创建节点必须保留。回放汇集每个节点最后一份实际收据，不重新执行输入，不用数组位置给后续节点补造 ID，不创建失败项，也不补加失败依赖。

当前 canonical 投影把工具结果挂在 assistant 回合，实时执行会产生独立 tool_result 回合。恢复统一按 toolCallId 归并这两种当前生产形式。已结算数据必须显式提供 isError；没有结果的 pending/running 调用不能被猜成成功。不存在按错误前缀的旧格式回退或迁移。

## 持久化、模型与界面

`copyToolResultDetails` 深拷贝 recovery、data、errorKind、interruption、retrieval、changeSummary、attachments。canonical append/reopen、运行时重建和展示消费同一份事实。

模型工具消息使用 JSON 载荷，含 status、isError、errorKind、recovery 和原始 output；命令附进程事实与 expectedExitCodes，patch/tasks 附收据状态和完整计数。完整收据保留在持久化数据里，模型摘要不重复塞入无限长节点/路径列表。Chat、Responses 与 Messages 共用此表达；Messages 另写原生 is_error。图片继续通过原生视觉块传递。

协议配对修复遇到缺失结果，只能说明结果不可用、效果未知，不能假造成功或用户取消。重试提示放在 `recovery.guidance`，不改原始工具输出，也不为说明新增用户回合。

桌面展示部分任务修改与问题计数、条件型恢复说明。附件预览在共用结果层生成，失败、部分提交、取消也保留证据。电脑隐私投影继续删除敏感正文/图片，但保留只含枚举值的恢复与中断信息。

## 验证入口与边界

- 内核：`toolResultContract.test.ts`、`taskToolDispatcher.test.ts`、`runtime/toolCallLifecycle.test.ts`、`runtime/agentSessionRehydrator.test.ts`、命令/patch/隐私回归。
- 产品：`scripts/integration/toolResultContractReplay.test.ts` 从真实 Engine 生产者执行，经 canonical append/reopen、展示和 Engine 恢复，捕获三个协议的实际序列化请求。仅使用临时文件、固定本地进程和 MCP fixture，不访问模型服务。
- 产品 DOM：`scripts/tool-result-contract-dom-smoke.mjs` 在真实 Electron DOM 加载源码 bundle，检查错误文本、图片、部分提交、取消和恢复说明。这不是安装包或前台交互验收。
- 以上测试的实际结果以运行日志为准，不以本文存在作为验收通过。
