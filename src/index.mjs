/**
 * 社区健康一体机测量与转诊管理 —— 公共入口。
 *
 * 四个可复用应用入口：
 * - staff：站点人员（设备、探头、校准、清洁、耗材批次）
 * - sessions：居民会话（身份确认、测量会话、设备连接、观察、重测、匿名晋升）
 * - devices：一体机消息（契约消息幂等受理、代际/重复校验）
 * - clinicians / referrals：医生复核与转诊办理（资料版本、复核要求、补测闭环）
 * - readModel：查询模型（依据、成套程度、医生版本、影响面、下一步动作）
 */
export { createApplication, FixedClock, SystemClock } from "./infra/app.mjs";
export { DomainError, isDomainError } from "./domain/errors.mjs";
export { BUNDLE_METRICS, buildBundleSnapshot } from "./domain/bundle.mjs";
export { checkScenario, loadScenario } from "./scenario-validator.mjs";
