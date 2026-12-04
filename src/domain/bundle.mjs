import { requireCondition } from "./errors.mjs";

/**
 * 转诊资料成套计算：纯函数，输入投影状态，输出某居民某时刻的资料视图。
 * 快照在版本发布时固化，后续补测不会改写已发布版本。
 */

/** 一次成套常规包含的指标项（顺序即医生看到的展示顺序）。 */
export const BUNDLE_METRICS = ["blood_pressure", "body_fat", "ecg", "oxygen_saturation"];

function sessionResident(state, sessionId) {
  return state.sessions.get(sessionId)?.identity?.residentId ?? null;
}

/**
 * 返回某居民当前每个指标的有效观察链（含已失效/被替代项，供影响面分析）。
 */
export function residentObservations(state, residentId) {
  const result = [];
  for (const observation of state.observations.values()) {
    if (observation.residentId === residentId) result.push(observation);
  }
  return result.sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
}

/**
 * 计算某居民当前各指标的候选观察（最新且未被替代、未失效）。
 * 校准失效的观察仍作为候选返回，由快照阶段依据校准状态决定纳入还是列为缺项，
 * 这样医生能看到「这项测过但依据已失效，等待重测」而不是被误当成从未测量。
 */
function currentCandidates(state, residentId) {
  const candidates = new Map();
  for (const observation of residentObservations(state, residentId)) {
    if (observation.supersededBy !== null) continue;
    if (observation.status === "invalid") continue;
    const existing = candidates.get(observation.metric);
    if (!existing || Date.parse(observation.observedAt) > Date.parse(existing.observedAt)) {
      candidates.set(observation.metric, observation);
    }
  }
  return candidates;
}

function calibrationStatusAt(state, observation) {
  const device = state.devices.get(observation.deviceId);
  const calibration = device?.calibrations.find((item) => item.calibrationId === observation.calibrationId);
  if (!calibration) return { calibrationOk: false, reason: "calibration_missing" };
  if (calibration.status === "void") return { calibrationOk: false, reason: "calibration_void" };
  return { calibrationOk: true, reason: null };
}

function planForMetric(referral, metric) {
  return referral.retestPlans
    .filter((plan) => plan.metric === metric && plan.status === "planned")
    .sort((a, b) => Date.parse(b.plannedAt) - Date.parse(a.plannedAt))[0];
}

/**
 * 计算一份资料快照。
 * @returns {{scope, items, missing, window, completeness}}
 */
export function buildBundleSnapshot(state, referral, { scope = "full", now } = {}) {
  const candidates = currentCandidates(state, referral.residentId);
  const measuredTimes = [];
  const items = [];
  const missing = [];

  for (const metric of BUNDLE_METRICS) {
    const observation = candidates.get(metric);
    const openPlan = planForMetric(referral, metric);
    if (!observation) {
      // 缺项三分类：未测 / 无效 / 等待重测。
      let reason = "not_measured";
      const anyObservation = residentObservations(state, referral.residentId).find((item) => item.metric === metric);
      if (openPlan) reason = "awaiting_retest";
      else if (anyObservation && anyObservation.status === "invalid") reason = "invalid";
      else if (anyObservation && anyObservation.affectedByCalibrationVoid) reason = "awaiting_retest";
      missing.push({ metric, reason, planId: openPlan?.planId ?? null });
      continue;
    }

    const { calibrationOk, reason: calibrationReason } = calibrationStatusAt(state, observation);
    if (!calibrationOk) {
      // 校准依据失效：任何版本都不纳入该项，列为等待重测，而不是冻结整条转诊。
      missing.push({
        metric,
        reason: "awaiting_retest",
        planId: openPlan?.planId ?? null,
        calibrationReason,
      });
      continue;
    }

    measuredTimes.push(Date.parse(observation.observedAt));
    items.push(snapshotItem(state, observation, { calibrationOk, calibrationReason: null, openPlan }));
  }

  const window = compareWindow(measuredTimes, now);
  const completeness = {
    expected: BUNDLE_METRICS.length,
    included: items.length,
    missing: missing.length,
    ratio: items.length / BUNDLE_METRICS.length,
  };
  return { scope, items, missing, window, completeness };
}

function snapshotItem(state, observation, { calibrationOk, calibrationReason, openPlan }) {
  const session = state.sessions.get(observation.sessionId);
  return {
    metric: observation.metric,
    observationId: observation.observationId,
    sessionId: observation.sessionId,
    deviceId: observation.deviceId,
    probeId: observation.probeId,
    value: observation.value,
    unit: observation.unit,
    observedAt: observation.observedAt,
    receivedAt: observation.receivedAt,
    calibrationId: observation.calibrationId,
    calibrationOk,
    calibrationReason,
    consumableLotId: observation.consumableLotId,
    contractVersion: observation.contractVersion,
    supersedes: observation.supersedes,
    supersedeReason: observation.supersedeReason,
    planId: observation.planId ?? openPlan?.planId ?? null,
    sessionMode: session?.mode ?? null,
    withinCompareWindow: true, // 由 compareWindow 二次标注
  };
}

/**
 * 可比时间范围：以纳入项的最早/最晚观察时间给出跨度，
 * 并标注每项是否落在最大可接受跨度（默认 30 分钟）内，供医生判断可比性。
 */
export function compareWindow(measuredTimes, now, maxSpanMs = 30 * 60 * 1000) {
  if (measuredTimes.length === 0) {
    return { earliestAt: null, latestAt: null, spanMs: null, maxSpanMs, comparable: false, generatedAt: now };
  }
  const earliest = Math.min(...measuredTimes);
  const latest = Math.max(...measuredTimes);
  const spanMs = latest - earliest;
  return {
    earliestAt: new Date(earliest).toISOString(),
    latestAt: new Date(latest).toISOString(),
    spanMs,
    maxSpanMs,
    comparable: spanMs <= maxSpanMs,
    generatedAt: now,
  };
}

export function assertBundlePublishable(snapshot, scope) {
  if (scope === "emergency") {
    requireCondition(snapshot.items.length > 0, "EMPTY_BUNDLE", "紧急资料至少需要一项可发送观察");
    return;
  }
  requireCondition(snapshot.items.length > 0, "EMPTY_BUNDLE", "资料没有任何可纳入的观察，不能成版");
}
