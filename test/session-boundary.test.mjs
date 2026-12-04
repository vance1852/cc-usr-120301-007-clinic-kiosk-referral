import test from "node:test";
import assert from "node:assert/strict";
import { buildApp, measure } from "./helpers.mjs";

test("站点同时只允许一个活动会话，强制结束后才能开始下一位居民", () => {
  const { app } = buildApp();
  const { sessions } = app;
  const first = sessions.openAnonymousSession({ stationId: "station-1", by: "worker-1" });
  assert.throws(
    () => sessions.openAnonymousSession({ stationId: "station-1", by: "worker-1" }),
    (error) => error.code === "STATION_BUSY",
  );

  sessions.forceEndSession({ sessionId: first, by: "worker-1", reason: "resident_left_without_exit" });
  const second = sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-2",
  }).sessionId;
  assert.ok(second);
  const closed = app.state.sessions.get(first);
  assert.match(closed.closeReason, /force_end/);
});

test("连接未结束时不能关闭会话，强制结束会同时释放设备", () => {
  const { app, deviceId, probes } = buildApp();
  const { sessions } = app;
  const sessionId = sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-1",
  }).sessionId;
  const { connectionId } = sessions.openConnection({ sessionId, deviceId, probeId: probes.blood_pressure });
  assert.throws(() => sessions.closeSession({ sessionId, by: "w", reason: "done" }), (error) =>
    error.code === "CONNECTION_STILL_OPEN",
  );
  sessions.forceEndSession({ sessionId, by: "worker-1", reason: "device_hang" });
  assert.equal(app.state.devices.get(deviceId).activeConnection, null);
  assert.equal(app.readModel.stationNextActions("station-1").activeSessionId, null);
  assert.ok(connectionId); // 连接 id 已生成且被强制关闭事件引用
});

test("匿名观察在身份补全前不能进入实名档案，补全并晋升后才可查", () => {
  const { app, deviceId, probes } = buildApp();
  const { sessions } = app;
  const sessionId = sessions.openAnonymousSession({ stationId: "station-1", by: "worker-1" });
  const observationId = measure(app, {
    sessionId,
    deviceId,
    probeId: probes.blood_pressure,
    metric: "blood_pressure",
    value: { systolic: 150, diastolic: 95 },
  });

  assert.throws(
    () => sessions.archiveToHealthRecord({ sessionId, by: "worker-1" }),
    (error) => error.code === "IDENTITY_INCOMPLETE",
  );
  assert.throws(
    () => app.referrals.openReferral({ sessionId, reason: "abnormal", by: "worker-1" }),
    (error) => error.code === "IDENTITY_INCOMPLETE",
  );

  sessions.confirmIdentity({ sessionId, residentId: "resident-7", by: "worker-1" });
  sessions.archiveToHealthRecord({ sessionId, by: "worker-1" });
  const record = app.readModel.healthRecord("resident-7");
  assert.deepEqual(
    record.archivedObservations.map((item) => item.observationId),
    [observationId],
  );
  assert.equal(record.unarchivedCount, 0);
});

test("没有活动设备连接时记录观察被拒绝", () => {
  const { app } = buildApp();
  const sessionId = app.sessions.openIdentifiedSession({
    stationId: "station-1",
    by: "worker-1",
    residentId: "resident-1",
  }).sessionId;
  assert.throws(
    () =>
      app.sessions.recordObservation({
        sessionId,
        deviceId: "kiosk-1",
        probeId: "probe-bp",
        value: 1,
      }),
    (error) => error.code === "NO_CONNECTION",
  );
});

test("观察时间晚于接收时间被拒绝", () => {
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
        probeId: probes.blood_pressure,
        value: 1,
        observedAt: "2026-12-04T10:00:00.000Z",
        receivedAt: "2026-12-04T09:00:00.000Z",
      }),
    (error) => error.code === "TIME_ORDER_INVALID",
  );
});
