import test from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "./helpers.mjs";

test("消毒中的探头拒绝记录观察，消毒完成后恢复", () => {
  const { app, deviceId, probes } = buildApp();
  const { staff, sessions } = app;
  const sessionId = sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-1",
  }).sessionId;

  const cleaningId = staff.startCleaning({ deviceId, probeId: probes.blood_pressure });
  sessions.openConnection({ sessionId, deviceId, probeId: probes.blood_pressure });
  assert.throws(
    () =>
      sessions.recordObservation({
        sessionId,
        deviceId,
        probeId: probes.blood_pressure,
        value: { systolic: 120, diastolic: 80 },
      }),
    (error) => error.code === "PROBE_NOT_READY",
  );
  staff.completeCleaning({ deviceId, probeId: probes.blood_pressure, cleaningId });
  const { observationId } = sessions.recordObservation({
    sessionId,
    deviceId,
    probeId: probes.blood_pressure,
    value: { systolic: 120, diastolic: 80 },
  });
  const evidence = app.readModel.observationEvidence(observationId);
  assert.equal(evidence.deviceBasis.calibration.status, "active");
  assert.equal(evidence.deviceBasis.consumableLot.lotNumber, "BATCH-blood_pressure");
});

test("校准进行中的探头拒绝记录观察", () => {
  const { app, deviceId, probes } = buildApp();
  const { staff, sessions } = app;
  const sessionId = sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-1",
  }).sessionId;

  staff.startCalibration({ deviceId, probeId: probes.ecg });
  sessions.openConnection({ sessionId, deviceId, probeId: probes.ecg });
  assert.throws(
    () => sessions.recordObservation({ sessionId, deviceId, probeId: probes.ecg, value: { rhythm: "sinus" } }),
    (error) => error.code === "PROBE_NOT_READY",
  );
});

test("观察时间点没有生效校准时拒绝（校准不按同机继承）", () => {
  const { app, clock, deviceId, probes } = buildApp("2026-12-04T08:00:00.000Z");
  const { staff, sessions } = app;
  // 给血氧探头登记一个 09:00 才生效的校准；先把初始校准失效。
  staff.voidCalibration({
    deviceId,
    probeId: probes.oxygen_saturation,
    calibrationId: app.state.devices.get(deviceId).calibrations[3].calibrationId,
    reason: "drift",
  });
  const futureCal = staff.startCalibration({ deviceId, probeId: probes.oxygen_saturation });
  clock.set("2026-12-04T09:00:00.000Z");
  staff.completeCalibration({
    deviceId,
    probeId: probes.oxygen_saturation,
    calibrationId: futureCal,
    validFrom: "2026-12-04T09:00:00.000Z",
  });

  const sessionId = sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-1",
  }).sessionId;
  sessions.openConnection({ sessionId, deviceId, probeId: probes.oxygen_saturation });
  clock.set("2026-12-04T08:30:00.000Z");
  assert.throws(
    () =>
      sessions.recordObservation({
        sessionId,
        deviceId,
        probeId: probes.oxygen_saturation,
        value: 97,
        observedAt: "2026-12-04T08:30:00.000Z",
      }),
    (error) => error.code === "NO_VALID_CALIBRATION",
  );
  clock.set("2026-12-04T09:10:00.000Z");
  const { observationId } = sessions.recordObservation({
    sessionId,
    deviceId,
    probeId: probes.oxygen_saturation,
    value: 98,
    observedAt: "2026-12-04T09:10:00.000Z",
  });
  assert.ok(observationId);
});

test("耗材批次过期后该时间点的观察被拒绝", () => {
  const { app, clock, deviceId, probes } = buildApp();
  const { staff, sessions } = app;
  staff.recallConsumableLot({
    deviceId,
    probeId: probes.body_fat,
    consumableLotId: "lot-body_fat",
    reason: "recall",
  });
  const sessionId = sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-1",
  }).sessionId;
  sessions.openConnection({ sessionId, deviceId, probeId: probes.body_fat });
  assert.throws(
    () => sessions.recordObservation({ sessionId, deviceId, probeId: probes.body_fat, value: { fatPct: 22 } }),
    (error) => error.code === "NO_VALID_CONSUMABLE",
  );
});

test("观察探头与连接占用探头不一致时拒绝", () => {
  const { app, deviceId, probes } = buildApp();
  const sessionId = app.sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-1",
  }).sessionId;
  app.sessions.openConnection({ sessionId, deviceId, probeId: probes.blood_pressure });
  assert.throws(
    () =>
      app.sessions.recordObservation({
        sessionId,
        deviceId,
        probeId: probes.ecg,
        value: { rhythm: "sinus" },
      }),
    (error) => error.code === "PROBE_CONNECTION_MISMATCH",
  );
});

test("设备代际变更后旧代际消息被入口拒绝", () => {
  const { app, deviceId } = buildApp();
  app.staff.rebindDevice({ deviceId, newEpoch: "epoch-2", reason: "rebind" });
  const result = app.devices.ingest({
    envelopeId: "env-x1",
    messageId: "msg-x1",
    deviceId,
    deviceEpoch: "epoch-1",
    reportedBy: "actor-1",
    operation: "measurement",
    observedAt: app.clock.now(),
    receivedAt: app.clock.now(),
    payload: { contractVersion: "v2" },
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.reason, "epoch_mismatch");
});

test("停用设备的消息被入口拒绝", () => {
  const { app, deviceId } = buildApp();
  app.staff.retireDevice({ deviceId, reason: "end_of_life" });
  const result = app.devices.ingest({
    envelopeId: "env-x2",
    messageId: "msg-x2",
    deviceId,
    deviceEpoch: "epoch-1",
    reportedBy: "actor-1",
    operation: "measurement",
    observedAt: app.clock.now(),
    receivedAt: app.clock.now(),
    payload: { contractVersion: "v2" },
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.reason, "device_retired");
});
