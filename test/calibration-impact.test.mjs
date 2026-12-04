import test from "node:test";
import assert from "node:assert/strict";
import { buildApp, measure } from "./helpers.mjs";

test("校准失效精确定位受影响观察与未完成转诊，同机其他居民历史不受波及", () => {
  const { app, deviceId, probes } = buildApp();
  // 居民 A 完成血压测量并发起转诊。
  const sessionA = app.sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-a",
  }).sessionId;
  const obsA = measure(app, {
    sessionId: sessionA,
    deviceId,
    probeId: probes.blood_pressure,
    metric: "blood_pressure",
    value: { systolic: 170, diastolic: 105 },
    observedAt: "2026-12-04T08:05:00.000Z",
  });
  const referralA = app.referrals.openReferral({ sessionId: sessionA, reason: "critical", by: "worker-1" });
  app.referrals.publishVersion({ referralId: referralA, scope: "emergency", by: "worker-1" });
  app.sessions.closeSession({ sessionId: sessionA, by: "worker-1", reason: "done" });

  // 居民 B 用同一台机器的体脂探头测量，引用的是另一条校准记录。
  const sessionB = app.sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-b",
  }).sessionId;
  const obsB = measure(app, {
    sessionId: sessionB,
    deviceId,
    probeId: probes.body_fat,
    metric: "body_fat",
    value: { fatPct: 21 },
    observedAt: "2026-12-04T08:20:00.000Z",
  });
  app.sessions.closeSession({ sessionId: sessionB, by: "worker-1", reason: "done" });

  const bpCalibrationId = app.state.observations.get(obsA).calibrationId;
  app.staff.voidCalibration({
    deviceId,
    probeId: probes.blood_pressure,
    calibrationId: bpCalibrationId,
    reason: "calibration_drift_detected",
  });

  const impact = app.readModel.calibrationImpact(deviceId, bpCalibrationId);
  assert.deepEqual(impact.affectedObservationIds, [obsA]);
  assert.deepEqual(impact.affectedResidentIds, ["resident-a"]);
  assert.deepEqual(impact.affectedOpenReferralIds, [referralA]);
  assert.deepEqual(impact.unaffectedResidentsOnDevice, ["resident-b"]);

  // 受影响观察仍可读取，证据里带失效标注；居民 B 的观察依然有效。
  const evidenceA = app.readModel.observationEvidence(obsA);
  assert.equal(evidenceA.deviceBasis.calibration.status, "void");
  assert.ok(evidenceA.calibrationVoid);
  assert.equal(app.readModel.observationEvidence(obsB).deviceBasis.calibration.status, "active");

  // 当前资料快照把受影响项归入等待重测，转诊保持开放而不是冻结全部历史。
  const detail = app.readModel.referralDetail(referralA);
  assert.equal(detail.status, "open");
  assert.equal(
    detail.currentSnapshot.missing.find((item) => item.metric === "blood_pressure").reason,
    "awaiting_retest",
  );
  const actions = app.readModel.referralNextActions(referralA);
  assert.ok(actions.actions.some((item) => item.action === "complete_missing_metrics"));
});

test("已关闭转诊出现在影响面的居民维度但不在未完成转诊列表", () => {
  const { app, deviceId, probes } = buildApp();
  const sessionId = app.sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-c",
  }).sessionId;
  const obs = measure(app, {
    sessionId,
    deviceId,
    probeId: probes.ecg,
    metric: "ecg",
    value: { rhythm: "sinus" },
  });
  const referralId = app.referrals.openReferral({ sessionId, reason: "screen", by: "worker-1" });
  app.referrals.publishVersion({ referralId, scope: "full", by: "worker-1" });
  app.referrals.closeReferral({ referralId, reason: "resolved", by: "worker-1", acceptIncomplete: true });
  const calibrationId = app.state.observations.get(obs).calibrationId;
  app.staff.voidCalibration({
    deviceId,
    probeId: probes.ecg,
    calibrationId,
    reason: "drift",
  });
  const impact = app.readModel.calibrationImpact(deviceId, calibrationId);
  assert.deepEqual(impact.affectedOpenReferralIds, []);
  assert.deepEqual(impact.affectedResidentIds, ["resident-c"]);
});
