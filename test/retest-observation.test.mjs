import test from "node:test";
import assert from "node:assert/strict";
import { buildApp, measure } from "./helpers.mjs";

function fullPanel(app, sessionId, at) {
  const ids = {};
  app.clock.set(at);
  ids.bp = measure(app, {
    sessionId,
    deviceId: "kiosk-1",
    probeId: "probe-bp",
    metric: "blood_pressure",
    value: { systolic: 150, diastolic: 95 },
    observedAt: at,
  });
  ids.bf = measure(app, {
    sessionId,
    deviceId: "kiosk-1",
    probeId: "probe-bf",
    metric: "body_fat",
    value: { fatPct: 28 },
    observedAt: at,
  });
  ids.ecg = measure(app, {
    sessionId,
    deviceId: "kiosk-1",
    probeId: "probe-ecg",
    metric: "ecg",
    value: { rhythm: "artifact" },
    observedAt: at,
  });
  ids.spo2 = measure(app, {
    sessionId,
    deviceId: "kiosk-1",
    probeId: "probe-spo2",
    metric: "oxygen_saturation",
    value: 91,
    observedAt: at,
  });
  return ids;
}

test("单项重测只替代目标观察，同次就诊其他结果保留", () => {
  const { app } = buildApp();
  const { sessions } = app;
  const sessionId = sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-1",
  }).sessionId;
  const first = fullPanel(app, sessionId, "2026-12-04T08:10:00.000Z");

  // 工作人员只重做心电一项，记录替代哪次观察和原因。
  app.clock.set("2026-12-04T08:25:00.000Z");
  sessions.openConnection({ sessionId, deviceId: "kiosk-1", probeId: "probe-ecg" });
  // 缺少替代原因时被拒绝（重测必须保留替代原因）。
  assert.throws(
    () =>
      sessions.recordObservation({
        sessionId,
        deviceId: "kiosk-1",
        probeId: "probe-ecg",
        value: { rhythm: "sinus" },
        observedAt: "2026-12-04T08:25:00.000Z",
        supersedes: first.ecg,
      }),
    (error) => error.code === "SUPERSEDE_REASON_REQUIRED",
  );
  // 不带替代关系的独立复测：作为一条新观察落库，不影响旧观察。
  const retest = sessions.recordObservation({
    sessionId,
    deviceId: "kiosk-1",
    probeId: "probe-ecg",
    value: { rhythm: "sinus" },
    observedAt: "2026-12-04T08:25:00.000Z",
  }).observationId;
  const conn = app.state.devices.get("kiosk-1").activeConnection;
  sessions.closeConnection({
    sessionId,
    deviceId: "kiosk-1",
    connectionId: conn.connectionId,
    reason: "done",
  });

  // 真正带替代关系的重测在新会话进行，但必须是同一居民。
  sessions.closeSession({ sessionId, by: "worker-1", reason: "panel_done" });
  app.clock.set("2026-12-04T08:40:00.000Z");
  const secondSession = sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-1",
  }).sessionId;
  const { connectionId } = sessions.openConnection({
    sessionId: secondSession,
    deviceId: "kiosk-1",
    probeId: "probe-ecg",
  });
  const { observationId: retestId } = sessions.recordObservation({
    sessionId: secondSession,
    deviceId: "kiosk-1",
    probeId: "probe-ecg",
    value: { rhythm: "sinus" },
    observedAt: "2026-12-04T08:40:00.000Z",
    supersedes: first.ecg,
    supersedeReason: "motion_artifact_on_first_ecg",
  });
  sessions.closeConnection({
    sessionId: secondSession,
    deviceId: "kiosk-1",
    connectionId,
    reason: "done",
  });

  const oldEcg = app.state.observations.get(first.ecg);
  assert.equal(oldEcg.status, "superseded");
  assert.equal(oldEcg.supersededBy, retestId);
  const newEvidence = app.readModel.observationEvidence(retestId);
  assert.equal(newEvidence.retestChain.supersedes, first.ecg);
  assert.equal(newEvidence.retestChain.supersedeReason, "motion_artifact_on_first_ecg");

  // 同次就诊的其他三项原样保留、仍有效。
  for (const id of [first.bp, first.bf, first.spo2]) {
    assert.equal(app.state.observations.get(id).status, "valid");
  }
  // 早期那次未挂替代关系的重测仍作为独立观察存在（未被整次覆盖）。
  assert.ok(app.state.observations.has(retest));
});

test("不能重测替代其他居民的观察", () => {
  const { app } = buildApp();
  const s1 = app.sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "w",
    residentId: "resident-a",
  }).sessionId;
  const obsA = measure(app, {
    sessionId: s1,
    deviceId: "kiosk-1",
    probeId: "probe-bp",
    metric: "blood_pressure",
    value: 1,
  });
  app.sessions.closeSession({ sessionId: s1, by: "w", reason: "done" });
  const s2 = app.sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "w",
    residentId: "resident-b",
  }).sessionId;
  app.sessions.openConnection({ sessionId: s2, deviceId: "kiosk-1", probeId: "probe-bp" });
  assert.throws(
    () =>
      app.sessions.recordObservation({
        sessionId: s2,
        deviceId: "kiosk-1",
        probeId: "probe-bp",
        value: 2,
        supersedes: obsA,
        supersedeReason: "x",
      }),
    (error) => error.code === "RESIDENT_MISMATCH",
  );
});

test("无效观察保留事实并区分于未测", () => {
  const { app } = buildApp();
  const sessionId = app.sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "w",
    residentId: "resident-1",
  }).sessionId;
  const obs = measure(app, {
    sessionId,
    deviceId: "kiosk-1",
    probeId: "probe-spo2",
    metric: "oxygen_saturation",
    value: 0,
  });
  app.sessions.markInvalid({ observationId: obs, reason: "probe_disconnected", by: "worker-1" });
  const detail = app.readModel.sessionDetail(sessionId);
  assert.equal(detail.observations.find((item) => item.observationId === obs).status, "invalid");
});
