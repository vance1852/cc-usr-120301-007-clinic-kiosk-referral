# 社区健康一体机测量与转诊管理

离线运行的 Node.js 项目，管理社区健康站一体机的设备状态、居民测量会话、测量资料成套和线上医生复核转诊。不连接真实医疗机构或外部服务，全部数据为本地合成数据，无第三方运行依赖。

## 要解决的现场问题

- 高峰期上一位居民未正常退出就开始下一次测量 → 站点单活动会话边界，未退出必须显式关闭或强制结束并记录原因。
- 探头进入消毒/校准后结果仍被打包 → 观察按**观察时间点**绑定当时生效的校准、清洁状态和耗材批次；消毒/校准进行中直接拒绝出数，绝不因「同一台机器完成」就继承给别的居民。
- 重做单项覆盖整次就诊 → 重测是带 `supersedes` 与替代原因的新观察，旧观察保留为 `superseded`，同次就诊其他项不受影响。
- 匿名初筛误入实名档案 → 匿名观察在身份补全并显式晋升前 `archivedAt` 为空，健康档案查询只返回已晋升观察。
- 紧急联系与常规补齐冲突 → 转诊资料分 `emergency` / `full` 两个版本系列，紧急版可先发部分资料，缺项区分**未测 / 无效 / 等待重测**，并给出可比时间窗。
- 医生动作与资料版本错位 → 医生复核绑定具体发布版本，版本快照不可变；补测发布新版本，旧版本与复核要求的对应关系保持不变。
- 校准失效误伤全量历史 → 失效只定位引用该校准记录的观察与未完成转诊，同机其他居民历史不冻结、不改写。

## 架构

事件溯源 + 只读投影（CQRS-lite）：

- `src/infra/event-store.mjs`：只追加事件流；`src/infra/jsonl-journal.mjs` 提供 JSONL 持久化。换一台一体机、换一批居民数据后，重放日志即还原全部事实。
- `src/domain/projection.mjs`：把事件归约为设备、会话、观察、转诊的当前状态，不做业务判断。
- `src/application/*-service.mjs`：写模型，先校验投影状态再追加事件。
- `src/domain/bundle.mjs`：资料成套的纯函数（缺项分类、可比时间窗、版本快照）。
- `src/domain/read-model.mjs`：查询模型，回答人员/设备依据、成套程度、医生在看的版本、校准影响面和下一步动作。

## 四个可复用入口

| 入口 | 服务 | 职责 |
| --- | --- | --- |
| 站点人员 | `app.staff` | 设备/探头台账、校准、清洁、耗材批次、设备停用与代际变更 |
| 居民会话 | `app.sessions` | 匿名/实名会话、身份确认与补全、设备连接、观察、重测、档案晋升 |
| 一体机消息 | `app.devices` | 按 `docs/message-contract.md` 幂等受理消息，处理重复 `messageId`、封装重复与代际不符 |
| 医生复核 / 转诊 | `app.clinicians`、`app.referrals` | 转诊开关、资料版本发布、按版本复核、重测计划闭环 |

查询统一走 `app.readModel`。

### 最小用法

```js
import { createApplication } from "./src/index.mjs";

const app = createApplication({ deterministicIds: true });
app.staff.registerDevice({ deviceId: "kiosk-1", kind: "integrated_kiosk", stationId: "s1", epoch: "e1" });
app.staff.registerProbe({ deviceId: "kiosk-1", probeId: "p1", metric: "blood_pressure" });
const cal = app.staff.startCalibration({ deviceId: "kiosk-1", probeId: "p1" });
app.staff.completeCalibration({ deviceId: "kiosk-1", probeId: "p1", calibrationId: cal });
app.staff.registerConsumableLot({ deviceId: "kiosk-1", probeId: "p1", consumableLotId: "lot-1", lotNumber: "B1" });

const { sessionId } = app.sessions.openIdentifiedSession({
  stationId: "s1", by: "worker-1", residentId: "resident-1",
});
const { connectionId } = app.sessions.openConnection({ sessionId, deviceId: "kiosk-1", probeId: "p1" });
const { observationId } = app.sessions.recordObservation({
  sessionId, deviceId: "kiosk-1", probeId: "p1", value: { systolic: 120, diastolic: 80 },
});
```

### 持久化与换机器重放

```js
const app = createApplication({ journalFile: "/path/to/events.jsonl" });
// 之后在任何机器上用同一日志文件重建，状态完全一致：
const restored = createApplication({ journalFile: "/path/to/events.jsonl" });
```

## 关键领域规则

- **三条开始/结束边界**：身份确认、测量会话、设备连接各自独立开闭；连接未结束不能关会话，会话未结束不能在同站点开新会话。
- **时间点依据**：观察固化 `calibrationId`、`consumableLotId`、设备代际与契约版本；校准/耗材按 `observedAt` 落在生效区间解析，不做同机继承。
- **重测链**：`supersedes`（替代哪次）+ `supersedeReason`（为什么）+ 可选 `planId`（对应哪条医生/站点重测计划），且只能替代同一居民、同一指标的观察。
- **缺项三分类**：`not_measured`（从未测）、`invalid`（测过但标记无效）、`awaiting_retest`（有重测计划或校准依据失效）。
- **版本不可变**：发布时把快照（纳入项、缺项、时间窗、成套率）固化进事件；医生复核记录 `version`，后续补测只产生新版本。
- **影响面查询**：`readModel.calibrationImpact(deviceId, calibrationId)` 返回受影响观察、居民、未完成转诊，以及同机不受波及的居民。

业务规则冲突统一抛出 `DomainError`（带 `code` 与 `details`），入口可据此返回结构化拒绝。

## 运行

```bash
npm test          # node:test 全部用例（含契约、边界、重测、版本、影响面、持久化重放）
npm run check     # 仅校验 fixtures/scenario.json 的消息契约结构
npm run demo      # 端到端演示完整业务流
```

## 目录

```
src/
  domain/        投影、资料成套、查询模型、领域错误
  application/   staff / session / referral / clinician / device 五个应用服务
  infra/         事件存储、JSONL 日志、时钟、标识、应用装配
  demo.mjs       端到端演示
test/            六个测试文件与共享辅助
fixtures/        离线合成消息场景（输入资料，结构校验保持不变）
docs/            设备消息契约
```
