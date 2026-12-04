import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApplication, FixedClock, loadScenario } from "../src/index.mjs";

const scenarioUrl = new URL("../fixtures/scenario.json", import.meta.url);

function ingestFixture(app) {
  const scenario = loadScenario(scenarioUrl);
  // 先登记场景中的三台设备（保留各自代际），再逐条受理消息。
  for (const device of scenario.devices) {
    app.staff.registerDevice({
      deviceId: device.deviceId,
      kind: device.kind,
      stationId: "scenario-station",
      epoch: device.epoch,
      registeredAt: device.registeredAt,
    });
  }
  return scenario.messages.map((message) => app.devices.ingest(message));
}

test("场景消息按契约受理，重复 messageId 幂等、冲突被拒绝", () => {
  const app = createApplication({
    clock: new FixedClock("2026-12-02T11:00:00.000Z"),
    deterministicIds: true,
  });
  const results = ingestFixture(app);
  const statuses = results.map((item) => item.status);

  // env-007 与 env-003 同 messageId（msg-003）但设备/操作不同 -> 冲突拒绝。
  const conflict = results.find((item) => item.envelopeId === "env-007");
  assert.equal(conflict.status, "rejected");
  assert.equal(conflict.reason, "message_id_conflict");
  // 其余消息首次受理，没有重复封装。
  assert.ok(statuses.filter((status) => status === "accepted").length === 7);

  const ledger = app.readModel.messageLedger();
  // 8 个封装、7 条唯一设备事实。
  assert.equal(ledger.envelopes.length, 8);
  assert.equal(ledger.uniqueMessages.length, 7);

  // 同一封装再次投递直接识别。
  const scenario = loadScenario(scenarioUrl);
  const again = app.devices.ingest(scenario.messages[0]);
  assert.equal(again.status, "duplicate_envelope");
});

test("持久化到 JSONL 后，新应用重放可完整还原状态", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiosk-journal-"));
  const journalFile = path.join(dir, "events.jsonl");
  const clock = new FixedClock("2026-12-04T08:00:00.000Z");

  const first = createApplication({ journalFile, clock, deterministicIds: true });
  first.staff.registerDevice({ deviceId: "kiosk-x", kind: "integrated_kiosk", stationId: "s1", epoch: "e1" });
  first.staff.registerProbe({ deviceId: "kiosk-x", probeId: "p1", metric: "blood_pressure" });
  const cal = first.staff.startCalibration({ deviceId: "kiosk-x", probeId: "p1" });
  first.staff.completeCalibration({ deviceId: "kiosk-x", probeId: "p1", calibrationId: cal });
  first.staff.registerConsumableLot({
    deviceId: "kiosk-x",
    probeId: "p1",
    consumableLotId: "lot-1",
    lotNumber: "B1",
  });
  const { sessionId } = first.sessions.openIdentifiedSession({
    stationId: "s1",
    by: "w1",
    residentId: "r1",
  });
  const { connectionId } = first.sessions.openConnection({ sessionId, deviceId: "kiosk-x", probeId: "p1" });
  first.sessions.recordObservation({
    sessionId,
    deviceId: "kiosk-x",
    probeId: "p1",
    value: { systolic: 120, diastolic: 80 },
  });
  first.sessions.closeConnection({ sessionId, deviceId: "kiosk-x", connectionId, reason: "done" });
  const eventCount = first.events().length;
  assert.ok(fs.existsSync(journalFile));

  // 换一台机器：只给日志文件，重建应用。
  const second = createApplication({ journalFile, deterministicIds: true });
  assert.equal(second.events().length, eventCount);
  const observationId = first.state.observations.keys().next().value;
  const evidence = second.readModel.observationEvidence(observationId);
  assert.ok(evidence);
  assert.equal(evidence.person.residentId, "r1");
  assert.equal(evidence.deviceBasis.deviceId, "kiosk-x");
  assert.equal(evidence.deviceBasis.calibration.calibrationId, cal);
  assert.equal(second.readModel.sessionDetail(sessionId).completeness.measured, 1);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("重放后转诊版本、医生版本绑定与校准影响面均可还原", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiosk-replay-"));
  const journalFile = path.join(dir, "events.jsonl");
  const clock = new FixedClock("2026-12-04T08:00:00.000Z");
  const first = createApplication({ journalFile, clock, deterministicIds: true });

  first.staff.registerDevice({ deviceId: "k", kind: "kiosk", stationId: "s", epoch: "e" });
  first.staff.registerProbe({ deviceId: "k", probeId: "p", metric: "blood_pressure" });
  const cal = first.staff.startCalibration({ deviceId: "k", probeId: "p" });
  first.staff.completeCalibration({ deviceId: "k", probeId: "p", calibrationId: cal });
  first.staff.registerConsumableLot({ deviceId: "k", probeId: "p", consumableLotId: "l", lotNumber: "L" });
  const { sessionId } = first.sessions.openIdentifiedSession({ stationId: "s", by: "w", residentId: "r" });
  first.sessions.openConnection({ sessionId, deviceId: "k", probeId: "p" });
  const { observationId } = first.sessions.recordObservation({
    sessionId,
    deviceId: "k",
    probeId: "p",
    value: 1,
  });
  const referralId = first.referrals.openReferral({ sessionId, reason: "x", by: "w" });
  first.referrals.publishVersion({ referralId, scope: "full", by: "w" });
  first.clinicians.review({ referralId, clinicianId: "c", version: 1, decision: "accept" });
  first.staff.voidCalibration({ deviceId: "k", probeId: "p", calibrationId: cal, reason: "drift" });

  const restored = createApplication({ journalFile, deterministicIds: true });
  const detail = restored.readModel.referralDetail(referralId);
  assert.equal(detail.versions.length, 1);
  assert.equal(detail.clinicianViewingVersion.version, 1);
  assert.equal(detail.reviews[0].version, 1);
  const impact = restored.readModel.calibrationImpact("k", cal);
  assert.deepEqual(impact.affectedObservationIds, [observationId]);
  assert.deepEqual(impact.affectedOpenReferralIds, [referralId]);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("事件日志序号断裂时重建直接报错，不静默吞掉历史", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiosk-corrupt-"));
  const journalFile = path.join(dir, "events.jsonl");
  const first = createApplication({ journalFile, deterministicIds: true });
  first.staff.registerDevice({ deviceId: "k", kind: "kiosk", stationId: "s", epoch: "e" });
  first.staff.registerDevice({ deviceId: "k2", kind: "kiosk", stationId: "s", epoch: "e2" });
  first.staff.registerDevice({ deviceId: "k3", kind: "kiosk", stationId: "s", epoch: "e3" });
  // 删掉第二行（sequence=2 的事件），保留 seq=1 与 seq=3 制造断裂。
  const lines = fs.readFileSync(journalFile, "utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 3);
  fs.writeFileSync(journalFile, [lines[0], lines[2]].join("\n") + "\n");
  assert.throws(() => createApplication({ journalFile }), /序号断裂/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("命令幂等键重复时被拒绝，不产生第二份事实", () => {
  const app = createApplication({ clock: new FixedClock("2026-12-04T08:00:00.000Z"), deterministicIds: true });
  app.staff.registerDevice({ deviceId: "k", kind: "kiosk", stationId: "s", epoch: "e" });
  app.staff.registerProbe({ deviceId: "k", probeId: "p", metric: "blood_pressure" });
  const cal = app.staff.startCalibration({ deviceId: "k", probeId: "p" });
  app.staff.completeCalibration({ deviceId: "k", probeId: "p", calibrationId: cal });
  app.staff.registerConsumableLot({ deviceId: "k", probeId: "p", consumableLotId: "l", lotNumber: "L" });
  const { sessionId } = app.sessions.openIdentifiedSession({ stationId: "s", by: "w", residentId: "r" });
  app.sessions.openConnection({ sessionId, deviceId: "k", probeId: "p" });
  const input = {
    sessionId,
    deviceId: "k",
    probeId: "p",
    value: 1,
    idempotencyKey: "client-msg-1",
  };
  app.sessions.recordObservation(input);
  assert.throws(() => app.sessions.recordObservation(input), (error) =>
    error.code === "IDEMPOTENCY_REPLAY",
  );
  assert.equal(app.state.observations.size, 1);
});
