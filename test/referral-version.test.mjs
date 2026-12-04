import test from "node:test";
import assert from "node:assert/strict";
import { buildApp, measure } from "./helpers.mjs";

function openReferralWith(app, residentId, metrics) {
  const sessionId = app.sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId,
  }).sessionId;
  for (const [probeId, metric, value] of metrics) {
    measure(app, {
      sessionId,
      deviceId: "kiosk-1",
      probeId,
      metric,
      value,
      observedAt: "2026-12-04T08:10:00.000Z",
    });
  }
  const referralId = app.referrals.openReferral({ sessionId, reason: "bp_critical", by: "worker-1" });
  return { sessionId, referralId };
}

test("紧急版只含部分资料，完整版保留缺项并区分未测/无效/等待重测", () => {
  const { app } = buildApp();
  const { referralId } = openReferralWith(app, "resident-1", [
    ["probe-bp", "blood_pressure", { systolic: 180, diastolic: 110 }],
    ["probe-spo2", "oxygen_saturation", 92],
  ]);

  const emergency = app.referrals.publishVersion({ referralId, scope: "emergency", by: "worker-1" });
  assert.equal(emergency.version, 1);
  assert.deepEqual(
    emergency.snapshot.items.map((item) => item.metric).sort(),
    ["blood_pressure", "oxygen_saturation"],
  );

  const full = app.referrals.publishVersion({ referralId, scope: "full", by: "worker-1" });
  const missingReasons = Object.fromEntries(full.snapshot.missing.map((item) => [item.metric, item.reason]));
  assert.equal(missingReasons.body_fat, "not_measured");
  assert.equal(missingReasons.ecg, "not_measured");
  assert.ok(full.snapshot.window.comparable);
});

test("无效项在资料中归类为 invalid，登记重测计划后归类为 awaiting_retest", () => {
  const { app } = buildApp();
  const sessionId = app.sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-1",
  }).sessionId;
  const badEcg = measure(app, {
    sessionId,
    deviceId: "kiosk-1",
    probeId: "probe-ecg",
    metric: "ecg",
    value: { rhythm: "noise" },
  });
  app.sessions.markInvalid({ observationId: badEcg, reason: "lead_off", by: "worker-1" });
  const referralId = app.referrals.openReferral({ sessionId, reason: "abnormal", by: "worker-1" });

  let snapshot = app.readModel.referralDetail(referralId).currentSnapshot;
  assert.equal(snapshot.missing.find((item) => item.metric === "ecg").reason, "invalid");

  app.referrals.planRetest({ referralId, metric: "ecg", reason: "lead_off", by: "worker-1" });
  snapshot = app.readModel.referralDetail(referralId).currentSnapshot;
  assert.equal(snapshot.missing.find((item) => item.metric === "ecg").reason, "awaiting_retest");
});

test("医生复核绑定具体版本，后续补测发布新版不破坏旧版对应关系", () => {
  const { app } = buildApp();
  const { sessionId, referralId } = openReferralWith(app, "resident-1", [
    ["probe-bp", "blood_pressure", { systolic: 160, diastolic: 100 }],
    ["probe-bf", "body_fat", { fatPct: 30 }],
    ["probe-spo2", "oxygen_saturation", 93],
  ]);
  const v1 = app.referrals.publishVersion({ referralId, scope: "full", by: "worker-1" });
  assert.equal(v1.version, 1);

  const review = app.clinicians.review({
    referralId,
    clinicianId: "clinician-1",
    version: 1,
    decision: "request_retest",
    note: "血压复测",
    requestedMetrics: ["blood_pressure"],
  });
  const planId = review.requestedActions[0].planId;

  // 医生只能针对已发布的完整版本复核。
  assert.throws(
    () =>
      app.clinicians.review({
        referralId,
        clinicianId: "clinician-1",
        version: 9,
        decision: "accept",
      }),
    (error) => error.code === "VERSION_NOT_FOUND",
  );

  // 执行重测并回填计划，再发布第二版。
  app.sessions.closeSession({ sessionId, by: "worker-1", reason: "awaiting_retest" });
  app.clock.set("2026-12-04T09:00:00.000Z");
  const retestSession = app.sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-1",
  }).sessionId;
  const { connectionId } = app.sessions.openConnection({
    sessionId: retestSession,
    deviceId: "kiosk-1",
    probeId: "probe-bp",
  });
  const { observationId } = app.sessions.recordObservation({
    sessionId: retestSession,
    deviceId: "kiosk-1",
    probeId: "probe-bp",
    value: { systolic: 138, diastolic: 88 },
    observedAt: "2026-12-04T09:00:00.000Z",
    planId,
  });
  app.sessions.closeConnection({
    sessionId: retestSession,
    deviceId: "kiosk-1",
    connectionId,
    reason: "done",
  });
  app.referrals.fulfillRetestPlan({ referralId, planId, observationId });
  const v2 = app.referrals.publishVersion({ referralId, scope: "full", by: "worker-1" });
  assert.equal(v2.version, 2);

  const detail = app.readModel.referralDetail(referralId);
  // 旧版本快照保持原样，复核仍指向 v1。
  const storedV1 = detail.versions.find((item) => item.version === 1);
  assert.equal(storedV1.includedMetrics.length, 3);
  assert.equal(detail.reviews[0].version, 1);
  assert.equal(detail.clinicianViewingVersion.version, 1);
  // 新版本包含重测观察，且重测链可回溯。
  const bpItem = v2.snapshot.items.find((item) => item.metric === "blood_pressure");
  assert.equal(bpItem.observationId, observationId);
  const plan = detail.retestPlans.find((item) => item.planId === planId);
  assert.equal(plan.status, "done");
  assert.equal(plan.observationId, observationId);
});

test("有待办重测时不能关闭转诊", () => {
  const { app } = buildApp();
  const { referralId } = openReferralWith(app, "resident-1", [
    ["probe-bp", "blood_pressure", { systolic: 120, diastolic: 80 }],
  ]);
  app.referrals.publishVersion({ referralId, scope: "full", by: "worker-1" });
  app.referrals.planRetest({ referralId, metric: "ecg", reason: "missing", by: "worker-1" });
  assert.throws(
    () => app.referrals.closeReferral({ referralId, reason: "done", by: "worker-1" }),
    (error) => error.code === "PENDING_RETESTS",
  );
});

test("资料有缺项时关闭需显式接受不完整，完整资料可直接关闭", () => {
  const { app } = buildApp();
  const { referralId } = openReferralWith(app, "resident-1", [
    ["probe-bp", "blood_pressure", { systolic: 120, diastolic: 80 }],
  ]);
  app.referrals.publishVersion({ referralId, scope: "full", by: "worker-1" });
  assert.throws(
    () => app.referrals.closeReferral({ referralId, reason: "done", by: "worker-1" }),
    (error) => error.code === "INCOMPLETE_BUNDLE",
  );
  app.referrals.closeReferral({
    referralId,
    reason: "resident_declined_further_tests",
    by: "worker-1",
    acceptIncomplete: true,
  });
  assert.equal(app.state.referrals.get(referralId).status, "closed");
});

test("四项齐全且无待办的完整资料可直接关闭", () => {
  const { app } = buildApp();
  const sessionId = app.sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-9",
  }).sessionId;
  for (const [probeId, metric, value] of [
    ["probe-bp", "blood_pressure", 1],
    ["probe-bf", "body_fat", 2],
    ["probe-ecg", "ecg", 3],
    ["probe-spo2", "oxygen_saturation", 4],
  ]) {
    measure(app, { sessionId, deviceId: "kiosk-1", probeId, metric, value });
  }
  const referralId = app.referrals.openReferral({ sessionId, reason: "screen", by: "worker-1" });
  app.referrals.publishVersion({ referralId, scope: "full", by: "worker-1" });
  app.referrals.closeReferral({ referralId, reason: "all_clear", by: "worker-1" });
  assert.equal(app.state.referrals.get(referralId).status, "closed");
});
