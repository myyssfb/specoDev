# rc.5 真实执行权限、证据与 Git 组合修复指导
> **路径占位符说明**：为保护主机隐私，本文档中的原绝对路径已替换为占位符——`<REPO_ROOT>` 仓库根、`<WORKSPACE>` 工作区根、`<WORKSPACE_PARENT>` 工作区上级目录、`<DSH_HOME>` DSH 安装目录、`<DSH_INSTALL>` DSH 包目录、`<USER_HOME>` 用户主目录、`<CONSOLE_NODE>` 控制台 Node 可执行文件。除路径字面量外，命令、输出、哈希与结论均保持原样。

2026-11-30，architect / t13。本文只给原工程师可实施的方案，不修改生产代码或测试，不新增返修/复验轮次，也不改变独立验收结论。三轮自动验证上限已达，是否继续实施由用户处理升级；现有任务与成果保留。

依据为 [t12 独立验收 R3](verification.md:1) 的 T12-F01～F05、当前源码和当前安装包。t12 记录的结果是 Node 148 项（131 pass / 1 fail / 16 skip）、实际 Electron 35 项（28 pass / 7 fail / 0 skip），两者 exit 1；这是 quality-reviewer 的测量，**本文没有重跑测试**。权限反例通过真实 NativeToolExecutor/pipeline 调用计数工具体，激活身份和时序为隔离 fixture；Git/PowerShell反例使用真实本地进程，远端仍是合成对象。不能把这些证据外推为活跃 profile、真实模型、真实 GitHub 或 GUI 已验证。

当前 GUI 是 **http://127.0.0.1:50674**；rc.1 / 57532 是历史。先完成插件，不开发 Android App；长期只到 PR，不自动合并或发布。本指导不授权安装/启用 profile、使用凭据、外部写操作或启动服务。

## 1. 当前安装版的可重查接口事实

加载并读取了安装版 dsh-doc 的 locate-docs、practices、tool-design、plugin-development 指引。运行环境只读输出确认 DSH_INSTALL_DIR 指向本机 ASAR 内 CLI、DSH_NODE_EXECUTABLE 指向桌面 Electron，DSH_PROFILE=desktop；[CLI manifest](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh/package.json:4>) 与 [Tools manifest](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/package.json:4>) 都是 **0.2.2-rc.5**。无 live Inspect 工具，因此以下是安装文档/源码事实，不冒称检查了活跃注册表。

| 事实 | 当前安装版证据 | 对修复的约束 |
| --- | --- | --- |
| Native执行上下文不是args | [pipeline.js:35](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js:35>)构造callId/name/arguments/agent/toolSet/signal；[477](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js:477>)执行tool.execute(exec.arguments,exec) | guard、命令匹配、路径检查一律取exec.arguments；缺字段拒绝 |
| guard同步且只能拒绝 | [ToolGuard定义:402](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/src/contracts.ts:402>)；[checkGuards:657](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/lib/index.js:657>)；[pipeline:402](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js:402>)在allow决策之后、dispatch之前检查 | 返回undefined才不干预，返回string或{reason,info}拒绝；不能返回Promise或{kind:'allow'}冒充guard结果 |
| restrict只约束继承工具 | [Tools:453](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/lib/index.js:453>)仅可在agent scope调用，未知名字报错；[477](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/lib/index.js:477>)保留own scoped注册 | schema allowlist之外仍需执行guard，覆盖同名scoped工具及后续新增工具 |
| 受支持的预留身份 | [SubagentActivationSpec:29](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-subagent/src/types.ts:29>)明示childId/name；[startActivation:3018](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-subagent/lib/index.js:3018>)只允许local backend使用childId | 使用真实childId，不塞未声明setup/persona/toolFilter；external backend不能声称同进程权限已安装 |
| 首步前初始化是实际等待边界 | [agent/created声明:278](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-agent/src/runtime-types.ts:278>)标明serial；[AgentRegistry.announce:698](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-agent/lib/index.js:698>)await ctx.serial；[loop factory:622](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-agent-loop/src/index.ts:622>)在maintenance中await setup/commit、enter、await announce，639行之后才ready并返回 | 监听必须在start前注册；监听throw令创建回滚。不能等startActivation返回才识别/保护child |
| setup的精确位置 | [CreateAgentOptions:101](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-agent/src/index.ts:101>)与[ResumeAgentOptions:134](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-agent/src/index.ts:134>)的顶层setup；[loop:719](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-agent-loop/src/index.ts:719>)只转发options.setup | README第43行setup概述不能理解为spec.agentOptions.setup；AgentOptions真实定义只有路由/maxTokens。Subagent manager[1943](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-subagent/lib/index.js:1943>)拥有自己的setup，不暴露插件回调 |
| 真实结果结构 | [pipeline:587](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js:587>)通过scopeTarget派发tools/result(exec,result)；[707](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js:707>)生成{isError:false,value,content,meta?}；[types:339](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/src/contracts.ts:339>)失败无value | 不可raw透传到内部capture；canonical value也不等于exit0 |
| JobView不含进程退出码 | [LocalJobRegistry:585](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-jobs-local/lib/index.js:585>)只有id/kind/label/owner/status/时间/output；[775](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-jobs-local/lib/index.js:775>)settled事件只有job/cause/awaited；[637](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-jobs-local/lib/index.js:637>)read一次性交付producer result | completed不能推出exit0，failed不能推出exit1，owner/label不能推出命令身份 |
| PowerShell有结构化结果 | [pwsh canonical:274](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tool-pwsh/lib/index.js:274>)定义foreground/cwd/exitCode/signal/timedOut/aborted/stdout/stderr；[465](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tool-pwsh/lib/index.js:465>)返回promoted/jobId；[678](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tool-pwsh/lib/index.js:678>)返回background/jobId | 前台读result.value；后台只登记pending，不能从成功返回jobId造通过 |
| shell.resolve使用workdir | [PwshLocalExecutor:173](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-pwsh-local/lib/index.js:173>)读取request.workdir；[197](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-pwsh-local/lib/index.js:197>)使用PowerShell -Command；[398](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-pwsh-local/lib/index.js:398>)result()给实际退出/取消/超时/输出 | cwd是Git adapter内部字段，进shell必须映射workdir；不能用Bash反斜线引用 |

当前[升级指南](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh/docs/upgrade-guide/v0.2.1-rc.2/subagent-activation-options/guide.md:12>)要求startActivation使用扁平spec。初始prompt类型为ContentBlock[]，signal为实际AbortSignal，cwd应显式为当前项目真实根；不能沿用fixture接受的字符串prompt/缺signal作为生产协议。

## 2. T12-F01：先建立身份，再允许任何首步；权限采用闭环allowlist

修改点集中在 [host roleGuard/startMember](../src/host/subagents.js:92)、[工具入口身份解析](../src/host/tools.js:113)、[账本路径资源锁](../src/core/ledger.js:1014)。不要只把args换成arguments、再加两个shell名字；那仍留下未知工具、critic、scoped工具和早期执行窗口。

### 2.1 生产首步前时序（推荐：local childId + serial agent/created）

1. 宿主adapter初始化时注册全局拒绝guard，以及unscoped `ctx.on('agent/created', async ({agent,source,signal}) => ...)`，两者只作用于本插件已登记/待创建的身份，不限制用户根Agent或其他插件成员。全局guard在成员身份已预留但child guard尚未就绪时拒绝所有调用。
2. 在任何await之前，生成不可预测childId并原子持久化reservation：projectId/memberId/taskId或captain协调代次/attemptId/runId/generation/expectedSessionId/rootSessionId/role/modelRoute/guardPolicyVersion。成员仍starting，实际sessionId尚未确认。内存pendingByChildId同步登记ready=false；不以全局“当前待启动成员”变量关联并发请求。
3. 调用真实`subagents.startActivation({provider,childId,name,label,parent,cwd,prompt,agentOptions,delivery,signal})`。childId是当前公开支持字段，provider必须是local、capabilities支持所需参数；首个reviewer用[spawn provider](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-subagent-spawn-in-process/lib/index.js:19>)，其inheritsParentContext=false，不能自动退到fork并继承实现聊天。
4. serial agent/created通过agent.id查询唯一reservation/持久成员，不信任角色label。检查Session真实parentSession/root、项目/代次/admission、cwd与model route；该event发生时registry已enter，因此可以核对`agents.get(agent.id)`的实际Agent。绑定精确Agent对象，拒绝同ID旧实例、过期runId或缺恢复授权。监听中不可等待whenIdle，也不可驱动Agent。
5. 在`agent.ctx`安装restrict、同步guard、必要只读persona、命令/证据监听；保存每个disposer到插件所有权，避免热卸载残留。用当前tools.view(agent).restrictableNames构造合法allow mask，检查工具schemas/实际definition与执行器；required工具缺失则抛GUARD_INSTALL_FAILED。只有所有安装及校验完成，才将该精确binding标为ready。不存在“没找到binding就允许”的本插件分支。
6. await的调用链有确切证据：loop factory的maintenance中 await registry.announce；registry await ctx.serial(agent/created)；subagent manager先await materialize，取得Agent handle后才[提交初始prompt](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-subagent/src/manager.ts:382>)。故该监听的拒绝会阻止首prompt执行；不能只在subagent/start这种observe事件里补guard。
7. startActivation返回后只核对childId/messageId与既有binding，并保存该activation的result/dispose；不把“返回后绑定”当安全边界。回执可能晚于已开始的执行，身份/权限必须已就绪。
8. 失败/取消：关闭reservation admission，撤销写权，等待精确activation/创建回滚完成，再释放本插件成员资源；回收不明保留tombstone拒绝及recovery_pending。不得先删除binding/guard，让尚在回滚的child恢复全权限。
9. 冷恢复/clear/compact：同一serial hook依据已持久session映射重装，不能依赖易失pending表。新进程仍resume_required，只有真实用户继续且旧活动已确认结束才准入；没有policy/role/attempt完整记录即抛错。已经live但缺guard的managed Agent先deny并暂停/回收，不能补装后追认首步安全。

**未选路线及明确限制：** 直接`agents.create({sessionId,setup,...})`支持真正unpublished setup，但会绕开当前Subagent activation/catalog体系，不能作为零成本替代；本修复不要求换生命周期。`agentOptions.setup`、spec.setup、spec.persona、spec.toolFilter在当前公开类型均不是可依赖入口。若backend不支持childId，则它不能走本推荐路径，返回HOST_UNSUPPORTED；不默认靠parent+label弱关联。将来若选parent+唯一label路径，必须同步预留parent实例+随机label+attempt的一对一条目，拒绝重复/并发歧义，在serial created读取本child自身descriptor并验证parent，异常保留拒绝tombstone、恢复依持久session，任一步无法唯一映射就拒绝创建；该候选本轮未经实现/验证。

### 2.2 guard签名和每次执行的准入

```ts
// 当前已安装Tools API；不是新增宿主API
(execution: Readonly<ToolExecution>) =>
  string | { reason: string, info?: { name: string, code: string, reason?: string } } | undefined

// 唯一参数来源
const input = execution.arguments
// 身份来自execution.agent；不要接受input.role/sessionId/approved等冒认
```

每次guard按顺序核对：managed身份与精确Agent→binding.ready→project running及run/generation→当前attempt归属/未撤销→角色工具集合→工具schema/definition归属→参数合法→读写路径/资源或冻结命令。缺字段、未知role/工具、无法解析路径、账本不可读一律同步拒绝，返回安全code；captain协调代次独立校验，不能因它没有普通工程task而跳过全部身份门禁。同步guard需要的async配置/真实路径缓存须在serial初始化中准备，动态路径可用同步校验；不把Promise当已作出准入。

工具入口使用实际exec.agent解析Actor，并核对同一个ready binding/ledger attempt。当前[工具入口](../src/host/tools.js:115)优先读invocation.sessionId/context.sessionId的兼容分支不应成为生产授权来源；没有exec.agent的模型调用拒绝，真实owner HTTP走自己的Connection入口。

### 2.3 角色闭环工具集合

| 角色 | 默认可见且可执行 | 特殊受控能力 | 一律不默认开放 |
| --- | --- | --- | --- |
| captain | 项目内read/grep/glob、autodev_snapshot/plan/task/dispatch/guidance；review入口仅request Critic/查看，不代reviewer裁决 | dispatch/pr.prepare调用control所拥有的已授权操作，不给captain任意命令 | write/edit/apply_patch、pwsh/bash/terminal、插件/配置管理、通用委派、凭据、外部回复/合并/发布、任意未知工具 |
| engineer | 项目内读取、当前attempt的restate/result/handoff/guidance；复述后write/edit/apply_patch，仅规范化scope文件 | 已登记的验证/构建commandId对应执行器，输出资源另有责任锁 | 任意shell字符串、通用子代理、plugin/config/credentials、未知写工具、自验独立pass |
| reviewer | 项目内只读代码/需求/证据、自身review/handoff/result | 已登记必要验收命令，生成产物仅到明确允许目录；不能修改实现源码 | write/edit/patch、任意shell/terminal、委派/管理/凭据、未知工具、代工程师返修 |
| critic | 项目内只读代码/diff/草稿/证据、自身critic/handoff/result | 已登记的补证命令；默认一轮及回应 | 与reviewer相同，不能因当前实现漏分critic而获得写权限 |

这些集合还要与control.action角色权限相交，允许autodev_task不代表允许它的全部action。读取范围不包含profile、私有凭据目录或插件dataDir原始秘密；额外参考文档需单独登记read roots。

**执行器闭环：** 本修复推荐在managed child scope选择当前已安装公开`NativeToolExecutor`，配合scoped restrict+guard，使成员模型不获得run_code transport；不改变用户根会话执行器。实际支持scoped executor选择的依据为[Tools setExecutor:598](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/lib/index.js:598>)和[Native apply:27](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tool-executor-native/lib/index.js:27>)。选择前先核对当前scope的执行器：已经是可信Native则复用；继承的PTC可以在child scope提供Native；同scope已经有executor时setExecutor会拒绝重复注册，不能强行覆盖，此时需要已验证的独立Native成员preset或明确unsupported。不能把run_code写进restrict deny，它是保留transport且该API明确拒绝。若保留PTC，则必须验证outer transport及每个end-capability都被围栏，不能仅在roleGuard判断一次run_code；scoped/新增未知工具仍deny。任意自定义executor可能不经过共享pipeline，不属于已支持范围，应报unsupported，不能把tools.guard存在性等同所有执行器已安全。

### 2.4 文件scope与命令权限不是同一种检查

- write/edit真实参数为`exec.arguments.file_path`；必须有非空字符串，不能candidate缺失就放行。apply_patch真实字段为`arguments.input`（[宿主工具:1383](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tool-fs/lib/index.js:1383>)），使用公开parsePatch；[PatchOperation](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-fs-patch/src/types.ts:18>)是有序数组，逐项检查path及update.moveTo，rename两端/delete/add都需责任锁。任一越界则整个patch在工具体前拒绝，不先写合法一半。
- 路径以真实Session workingDirectory解析，而非process.cwd；默认设置为项目真实根，若该Session目录变化要重新核对。拒绝NUL、Windows drive-relative `C:foo`、设备/ADS路径、无法支持的UNC/长路径形式；绝对路径只能在已授权root内。
- 现有目标realpath；新文件从最近已存在父目录realpath后追加尚未存在段，防目录junction/symlink逃逸。Windows统一分隔符及大小写比较；用path.relative判断根内，不能用不带边界的startsWith。root本身不是一个可随意写入的scope；scope为明确文件集合，按规范化file resource key校验当前attempt持有锁。
- [ledger当前fallback](../src/core/ledger.js:1019)在目标不存在时仅resolve，漏新文件父目录junction；guard与ledger应共用一套canonicalizer，不能各自字符串includes。hardlink已有别名无法给出唯一写入责任时拒绝/明确限制，不能声称realpath能识别hardlink。
- guard与实际文件工具执行均保留宿主sandbox/权限策略，不提升模式。可信本地插件/同用户其他进程可在检查与写入间改文件系统，单次realpath不构成OS安全隔离；项目范围的TOCTOU需在受控写入口再校验、持有本插件责任锁。未知工具或通用shell不能解析出可靠写路径，直接拒绝，不能扫描字符串中有没有“outside”。
- 工程师/验收需真正能运行必要命令。建议新增专用`autodev_verify({projectId,taskId,attemptId,commandId})`，只按冻结verifyCommands执行固定executable/args/cwd及已授权输出资源，不收任意command。若保留native pwsh，只有其完整arguments与服务生成的已冻结command、workdir、timeout、background/权限字段一致才允许；不能因名字是pwsh或“像测试命令”就放行。构建脚本自身是代码，输入脚本digest、允许生成路径和sandbox必须与契约一起固定，不能用命令allowlist假装它没有文件副作用。

**该步应有断言（实施/复验后由原负责人举证）：** t12三个Native权限反例工具体计数均0且isError=true；合法scope写在复述后实际成功、复述前/缺path/过期attempt拒绝；绝对/相对/大小写/目录junction新文件/patch move越界均未写；captain/reviewer/critic对shell、scoped未知工具和委派/管理能力均拒绝，用户根Agent不受影响；两个并行start身份不串线；权限安装抛错时首模型请求/工具体均0；冷恢复首步前同样装好。不能以“从此所有工程师操作都禁止”代替合法正向路径。

## 3. T12-F02/F03：把真实执行转换成内部receipt，不猜退出结果

修改点：[host.subscribe](../src/host/subagents.js:440)、[index事件直传capture](../src/index.js:203)、[evidence normalizeCapture](../src/host/evidence.js:120)、[验收command匹配](../src/core/acceptance.js:149)。WeakSet只能证明receipt出自工厂，不能证明工厂输入是真的；现在generic completed也被工厂登记成trusted，必须先修映射。

### 3.1 同步/前台的精确映射

在guard已通过、工具体尚未运行的`tools/execute` around-dispatch监听中记录一个私有ExecutionCapture，key使用exec.token并记录sessionId+callId/rootCallId；await next()，不替换结果/参数，finally保留取消事实。真实[events.ts:29](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/src/events.ts:29>)只允许wrapper替换signal，不得改exec.arguments；最终裁定观察tools/result，不用post-execute去伪造执行成功。

ExecutionCapture至少保存：projectId/taskId/attemptId/runId/generation/sessionId、snapshotId、commandId或null、原tool definition/adapter标识、canonical参数摘要、实际resolved cwd、startedAt、preContentIdentity和取消signal。以上身份由ready binding/ledger取，commandId由冻结命令精确匹配，snapshot固定在执行前；禁止结束时取getLatestSnapshot补归属。

tools/result接收的是`(exec,result)`，处理为：

1. 通过token和精确Agent找到之前Capture，核对未换attempt；没有capture只能记安全诊断/unknown候选，不能填默认project/时间/exit0。
2. `result.isError===true`：没有value；保留安全error code。guard/UNKNOWN_TOOL/ABORTED_BEFORE_DISPATCH是not_run，真实取消/超时依据实际handle/typed error归类；没有进程退出证明则exitCode=null。不能把tool throw强改为exit1。
3. `result.isError===false`：读取`result.value`，按实际受信tool producer的输出schema选择适配器。pwsh/bash的foreground值有`exitCode,signal,timedOut,aborted,cwd,stdout,stderr,sandbox`；非0命令仍可能isError=false，因此必须看实际整数退出码。`sandbox.denied/runnerFailed`、signal、aborted、timedOut先于exit0判断。
4. foreground实际退出0且无取消/超时/拒绝，结束时间由宿主观察/handle结算记录，前后内容身份符合验证契约，才可passed；非0为failed；退出码未知为unknown。退出码允许实际进程的整数语义，不用现有非负validator把合法负数异常吞没。outcome分类不得用渲染文本“没有exit marker”反推0。
5. 将完整身份+命令+时间+归一化outcome/exitCode+实际产物digest传captureToolReceipt，而不是原样传exec/result；tools/result的raw exec没有projectId等内部字段。hostEventSeq只有对应已提交session事件可查才填，程序化调用没有log时留null，不能造seq0。
6. 输出artifact只从实际保留文本/受控spill文件复制到专用evidence目录并计算SHA256；先核实源路径、大小、归属并脱敏，不信任工具/模型随口填的sha256。输出被截断且缺完整产物时明确说明不能完成哪些必要验收。
7. 结果观测者的异常被宿主contained，不会使原工具调用变红；因此当前catch静默忽略必须改为安全的EVIDENCE_CAPTURE_FAILED诊断/阻塞记录，禁止把“工具成功”渲染为“验收证据已收齐”。

对自定义原生工具，只有已登记且schema已核实的进程producer输出能由适配器转成退出证据；任意工具返回`{passed:true}`或`{exitCode:0}`不自动成为必要验证。纯执行事实可以commandId=null，但不能满足要求固定commandId的命令验收；必要command criterion必须有明确commandIds。t12的native fixture_verify用真实子进程验证字段通路，不能为了该测试把所有JSON值含exitCode的工具都认作可信进程。实际正向复验应同时覆盖已安装pwsh/生产专用命令工具与冻结命令的关联，不手工emit/capture补齐。

### 3.2 前后snapshot绑定与非零/异步分类

| 实际结果 | 内部状态 | 不能做的事 |
| --- | --- | --- |
| typed foreground，exit0且未取消/拒绝，验证输入未漂移 | passed；固定原snapshot与commandId | 结束后取最新snapshot，或把null命令当任意必要命令 |
| typed foreground，exit7，无取消/超时 | failed，exitCode=7 | 因isError=false而认通过 |
| 超时/取消/信号/runner拒绝 | not_run或明确未完成；真实exitCode可记录但不能passed | 从Windows的bare exit1一概推业务断言失败 |
| background/promoted，仅jobId | unknown/pending，exitCode=null，持久job关联 | 以工具成功返回句子或jobId认passed |
| generic job completed、无已登记进程proof | unknown/无命令receipt，exitCode=null | 由completed→0、failed→1，或把jobId写进commandId |
| 工具执行中源码/脚本/验收输入变化 | VERSION_MISMATCH、相关证据失效 | 借执行后新snapshot消除漂移 |

同需求多成员会改代码，验收snapshot阶段需关相关写admission并等待已接纳写入结算，固定内容后执行自检/独立验收；可并行的只读命令共享同snapshot。测试产物允许写入明确outputRoots，不能把任意源码改动都从digest排除。重启后证据恢复须核对持久provenance/产物digest/命令/版本再重建受信索引；不能直接把全部SQLite行加入WeakSet，也不能把易失trustedIds为空当历史全部通过。

### 3.3 Job结算的真实字段及安全采集

- 删除当前host的status→exit0/1映射。JobView的owner只是session string；label是producer自由文本；两者都不是命令proof。[pwsh processOutcome:34](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tool-pwsh/lib/index.js:34>)明示**非零退出也completed**，真实退出码仅在detail中作为producer说明，不是通用结构化字段。
- 已有公开`job/registered` / `job/settled` Session数据包含jobId/owner/kind/label/toolCall.callId/rootCallId/时间（[types:23](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-jobs/src/types.ts:23>)），后者还有cause/producerReported。用它们与先前ExecutionCapture关联；jobId独立保存，commandId保持冻结命令ID。不要只凭“同session的最新任务”归属迟到job。
- registry事件`{type:'settled',job,cause,awaited}`不含producer结果；`jobs.read(id,owner)`会消费模型输出cursor，producer result仅交付一次，并且[JobOutcome.result](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-jobs/src/types.ts:68>)是可选string，不是保证存在的进程对象。不要在旁路observer调用read偷走用户/模型结果，也不能把任意result string或detail解析成权威退出。
- 推荐生产支持路径：专用autodev_verify在受控host命令执行时持有真实ShellExecution，注册自己的job并保留`execution.result()` promise和取消/结束处理；registry只发布进度和唤醒，权威exit/signal/timedOut/aborted来自同一实际handle。无论模型读不读job_output，都在资源结算后自动记录一次receipt，按attempt+callId+jobId去重。job producer done只在handle释放/receipt处理后报告，退出非0的真实proof仍failed，不从generic status推测。
- 对宿主原生pwsh background/promoted，若只有公开JobView而未保留handle或其他受信process proof，则诚实unknown；可通过已验证的producer适配安装补齐，但不能把“events.subscribe存在”即声称异步证据supported。首版可把必要验收走上述专用执行路径，保留普通job为活动事实；不是删除必要异步验收要求。

**该步应有断言：** 保留t12原生pipeline命令确实执行的反例，使用实际isError/value结构自动得到完整身份receipt；失败进程与exit7不通过；generic completed例不产生任何passed/exit0；未结算job只有pending；已受控异步成功/非零/超时/取消/结果缺失各有实际handle证据，模型读cursor不受旁路影响；执行中换attempt/改源码，旧结果不绑定新snapshot。capture失败有可见安全诊断，必要验收与PR仍阻断。

## 4. T12-F04：受控Git用当前shell语法、workdir与真实结果

修改点：[runGit fallback](../src/host/subagents.js:561)、[workspace转发](../src/github/workspace.js:137)。workspace把cwd=null给host可由host补项目根，但进入ShellExecRequest必须叫workdir；signal也要进入resolve request，不能在后面遗漏。

### 4.1 具体实现顺序

1. runGit不是模型任意命令工具。先验证project/root/operation/capability，操作种类区分只读、workspace_write、github_push；实际会话/沙箱权限依据不能由input自填。白名单应核对完整subcommand和flags，而非仅拒绝首参数-c；git可通过hooks/filter/ext-diff等运行代码，未受项目范围认可的可执行配置不得被“安全Git”包装自动放行。不得转用未受相同策略控制的child_process/ctx.subprocess绕过宿主。
2. 对注入的原生argv executor，保持`{executable:'git',args,cwd,signal,operationId}`并核实它实际应用权限/回收。对当前Windows PowerShell fallback，使用独立PowerShell编码器与call operator。示例是**拟修改代码**，不是本轮执行命令：

```js
function psLiteral(value) {
  if (typeof value !== 'string' || /[\u0000\r\n]/u.test(value)) throw new Error('invalid Git argument')
  return "'" + value.replaceAll("'", "''") + "'"
}
const command = '& ' + [verifiedGitExecutable, ...args].map(psLiteral).join(' ') + '\nexit $LASTEXITCODE'
const spec = shell.resolve({
  command,
  workdir: canonicalProjectRoot,
  signal,
  timeoutMs: 120000,
  onExpiry: 'kill',
  sandboxPolicy: verifiedProjectPolicy,
})
const execution = await shell.execute(spec)
const actual = await execution.result()
```

3. 上例单引号和双写apostrophe只解决PowerShell语法/插值，不能当跨版本Windows native argv字节完全等价证明。必须用安装版选出的PowerShell实测参数roundtrip；命令/路径含双引号、尾反斜杠或空arg时若旧版native参数传递不能保真，返回GIT_ARGV_UNSUPPORTED，改用已验证且应用相同权限的argv端口，不能静默删改用户路径。commit message优先用`git commit -F -`加ShellExecRequest.stdin，避免把自由正文塞命令；不使用JSON.stringify作shell转义。
4. 当前实际shell实现以PowerShell为准；Bash另有其引用规则，不能对未知shell套用同一quote。不得以命令注入试验接触真实repo；验证仅临时repo和无密钥参数。
5. 核对spec.workdir确为项目realpath，Git `rev-parse --show-toplevel`确为同根；用户当前cwd与默认Temp都不能覆盖项目目录。执行结果读取actual.exitCode及actual.stdout.text/stderr.text；取消/超时/拒绝不能仅投影成普通exit1后丢失事实。缺退出码是GIT_EXECUTOR_INVALID或unknown，不能补0。
6. 受控commit/push前后保存精确operation/版本；本地commit成功push结果不明应保留commit并只读核对，不能reset/clean或重复外部写。凭据来源仍由宿主安全提供，文档/异常/命令/URL不含凭据。

**该步应有断言：** t12实际PowerShell resolver/argv的只读`git --version` exit0、spec.workdir=指定临时项目根；路径含空格/中文/apostrophe仍在正确repo；参数中的美元符、反引号、括号和分号作为数据不执行；不支持的native argv明确失败；真实本地status/branch/commit组合、受控本地bare remote推送可验证且无关staged/unstaged/untracked字节不变。不把仅换fake runGit后绿灯当默认shell适配成功。

## 5. T12-F05：base/branch/验收/commit的身份关系必须可证明

当前[inspect digest](../src/github/workspace.js:303)混合head/base/index状态与内容；[initializeBase](../src/github/workspace.js:333)把README等允许文件变为base commit；[commitAndPush](../src/github/workspace.js:440)仍比较初始化前snapshot.treeDigest，因head/base/文件状态改变而VERSION_MISMATCH。去除branch字段只解决了同head切分支，不能解决unborn→base。

### 5.1 正常新需求流程：准备在冻结/验收之前

建议在control提供公开受控`workspace.prepare`阶段（用现有action信封/revision/requestId/Actor，不增加权限）：payload为`{requirementId}`，baseRef/allowedBaseFiles/target取项目配置，返回准备operationId和真实workspace状态。它是拟新增插件action，不是现有DSH API；需要同步更新core/contracts动作schema、control角色/capability准入及host/tools的autodev_dispatch动作集合，HTTP复用同control。由已预授权captain调用或在需求启动时服务自动调用；不能要求工程师手动调用private adapter。该阶段只做必要本地base/安全任务分支；私库与远端push仍按独立capability和持久operation处理。

状态顺序：

`目标/契约 → workspace准备 → base-ready/任务分支 → 工程实现 → 关相关写admission → 冻结snapshot → 实际自检/独立验收/Critic → 受控commit内容核对 → push → PR`

- unborn初始化只包含明确允许的base文件，与需求改动分离；准备失败保留事实和用户原文件，不stage其他内容，不偷偷覆盖已有分支。已有HEAD但缺baseRef不是unborn，不走“初始化”伪造成功。
- pr.prepare只消费已审snapshot；若还需改变base，不得更新旧snapshot后继续声称旧review有效。返回可恢复的准备/复验需要，并让流程走正确阶段；**不能以永远拒绝无commit项目作为修复**，公开流程必须能自动到真实冻结与独立验收再成功交付。
- base/branch准备operation先落账，实际Git后结算；崩溃后核实当前HEAD/base/文件事实，不因换requestId重复准备。related写锁由需求/交付operation持有，不与其他成员并发改同工作区元数据。

### 5.2 兼容已审unborn快照：只允许有证据的内容保持映射

现有t12正向组合保留；是否调整其完整公开阶段由quality-reviewer判断，工程师不能把预期成功改成“安全拒绝”自称关闭。若需直接支持已有base-less独立审查结果，采用下面严格映射，不能只删除head/base检查：

1. 快照分为不可变`reviewContentId`（受审manifest的规范内容身份）与`workingStateDigest`（head/base/branch/index/dirty/remote等工作区状态）。旧snapshot保留，新增prepared/delivery snapshot及有向transition，不覆盖原treeDigest/review/evidence。
2. manifest在冻结时列出明确受审输入的path/kind/字节digest/mode或symlink target和删除tombstone，包含必要tracked/dirty/staged/untracked/验证脚本，记录大小/读取限制。后续重新读取**同一manifest集合**，不能按“现在Git changed paths”重建范围让已入base的README从哈希里消失。未支持Git filters/line-ending/hook变化不能假定内容等价。
3. 唯一允许的late base映射条件：原head/base均null；base初始化已在授权范围；baseFiles在旧manifest中且字节未变、与需求文件不交叉；新root commit精确只含允许base文件，其tree/blob与冻结内容一致，需求文件保持原字节；没有其他新提交、丢弃、外来内容或隐藏staged污染。无法满足就重走实际自检/独立验收。
4. branch-only映射条件：oldHead==newHead、oldBase==newBase、reviewContentId相等，仅分支引用改变。新base初始化则是不同transition kind，不能套用branch例外。
5. 由真实受控Git operation生成私有`WorkspaceTransitionReceipt`：`{operationId,fromSnapshotId,toSnapshotId,kind,oldHead,newHead,oldBase,newBase,reviewContentId,baseFiles,observedTree,observedAt}`；持久manifest和实际Git树证明附在operation。Actor/model不能自行提交该receipt；一个boolean contentPreserved不构成证明。
6. acceptance仅允许经此验证的transition把reviewed内容资格关联到delivery snapshot，保留原reviewId/evidenceIds和原审身份。commitAndPush接收reviewSnapshotId及已验证deliverySnapshotId/transitionId，先复核映射；不再无条件拿旧workingStateDigest比服务自己产生的新状态，也不接受直接从当前inspect刷新digest。
7. 受控commit后核对实际commit tree/blobs与受审内容、精确parent/base、路径范围及相关工作区字节；hook/filter/新文件改变内容则停止，不push、不POST，重新验证。仅允许commit元数据变化不改变review内容身份。persist expectedHead=new commit后，push及POST/GET对账严格匹配该SHA；同ref不同SHA仍拒绝。

对现有数据schema没有manifest、无法重建旧reviewContentId时，不猜测补证，走准备后重新冻结/验收。新旧快照关系必须可导出审计；单个PR operation不能覆盖并发另一需求的snapshot。

**该步应有断言：** 保留t12真实production workspace/control的unborn正向组合及VERSION_MISMATCH保护含义；真实允许README base→任务分支→固定manifest→实际命令/独立review→commit→本地bare remote push→合成PR成功；未经manifest证明的旧snapshot拒绝。late映射若支持，实际root commit只含允许base文件且需求字节未变才成功；审后改任一相关字节、变HEAD/base、加入外来staged文件、hook/filter改变commit树均不能沿映射通过；expectedHead在POST和GET同样严格。不能只把prepareBranch/commitAndPush换stub、清空blockers或放宽版本断言。

## 6. 原工程师可实施的小步清单与交付证据

以下只是实施顺序，**不是新建repair或reverification任务的授权**。自动验证上限已到；需用户处理升级后再由队长决定是否派发。t12正式findings及其测试归quality-reviewer；本文不替他改断言或裁决。

| 步骤 | 建议源码修改点 | 独立可核对的退出条件 |
| --- | --- | --- |
| S1真实上下文/闭环权限 | host/subagents的roleGuard；host/tools身份；共享路径canonicalizer及ledger资源锁 | Native参数源统一arguments；缺binding/参数不能放行；四角色所有未知/命令/管理路径deny，合法读写正向保留 |
| S2首步/恢复初始化 | startMember预留childId；serial agent/created；activation/disposer持久/运行绑定 | 并发不串身份、首步前装好、安装失败无请求/工具执行、冷恢复同围栏；保存实际SDK顺序证据 |
| S3前台证据 | host.subscribe的tools/execute与tools/result映射；index仅接归一化内部事件；evidence完整性校验 | 真实Native+已安装命令工具结果自动入账，exit0/非0/取消/缺proof各有不同结论，含固定snapshot/commandId及产物digest |
| S4异步证据 | 删除job status推exit；持久job/call/command关联；受控命令producer保留handle | generic例永不passed；真实受控job成功/非0/取消/超时可证，读取cursor不被旁路消费 |
| S5受控Git | host.runGit编码/权限/workdir/signal/结果；workspace转发与子命令校验 | 安装版PowerShell实际本地命令语法与目录正确，参数作为数据，未知退出/取消不造成功 |
| S6快照/准备流程 | core/contracts+control及host/tools新增准备action；workspace content与working state分离/transition；acceptance/ledger持久关联 | 真实无commit公开流程可以交付；旧review不能覆盖新内容；base/branch/commit映射可重查，PR只认持久expectedHead |

不承诺在当前会话重启DSH、安装活跃profile或请求模型。后续复验应复用现有真实Native/LocalJobRegistry/PowerShell/production Git组合反例；新增断言补足边界，不能以更多fake ports替换失败路径。真实GUI、真实模型与授权GitHub仍单列未验证，外部403保留本地成果并按原契约安全恢复。本文完成只表示修复指导可审阅，不表示五类缺陷已经修复或插件可放行。
