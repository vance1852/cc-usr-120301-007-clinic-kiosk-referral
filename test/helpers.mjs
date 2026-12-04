import { createApplication, FixedClock } from "../src/index.mjs";

/**
 * 测试辅助：装配一台带四个探头的一体机，完成校准并登记耗材，
 * 返回可直接驱动会话的应用对象。
 */
export function buildApp(startAt = "2026-12-04T08:00:00.000Z") {
  const clock = new FixedClock(startAt);
  const app = createApplication({ clock, deterministicIds: true });
  const { staff } = app;
  const stationId = "station-1";
  const deviceId = "kiosk-1";

  staff.registerDevice({ deviceId, kind: "integrated_kiosk", stationId, epoch: "epoch-1" });
  const probes = {};
  for (const [probeId, metric] of [
    ["probe-bp", "blood_pressure"],
    ["probe-bf", "body_fat"],
    ["probe-ecg", "ecg"],
    ["probe-spo2", "oxygen_saturation"],
  ]) {
    staff.registerProbe({ deviceId, probeId, metric });
    const calibrationId = staff.startCalibration({ deviceId, probeId });
    staff.completeCalibration({ deviceId, probeId, calibrationId, validFrom: clock.now() });
    staff.registerConsumableLot({
      deviceId,
      probeId,
      consumableLotId: `lot-${metric}`,
      lotNumber: `BATCH-${metric}`,
      validFrom: clock.now(),
    });
    probes[metric] = probeId;
  }
  return { app, clock, stationId, deviceId, probes };
}

/** 走完一个探头的连接-观察-断开，返回观察 id。 */
export function measure(app, { sessionId, deviceId, probeId, metric, value, observedAt }) {
  const { sessions } = app;
  const { connectionId } = sessions.openConnection({ sessionId, deviceId, probeId });
  if (observedAt) app.clock.set(observedAt);
  const { observationId } = sessions.recordObservation({
    sessionId,
    deviceId,
    probeId,
    value,
    unit: metric === "oxygen_saturation" ? "%" : "mmHg",
    observedAt: observedAt ?? app.clock.now(),
    contractVersion: "v2",
  });
  sessions.closeConnection({ sessionId, deviceId, connectionId, reason: "done" });
  return observationId;
}
