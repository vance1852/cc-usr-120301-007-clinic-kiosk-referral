import { createApplication, FixedClock } from "./index.mjs";

/**
 * 端到端演示（全部为本地合成数据）：
 * 1. 设备台账与校准/清洁/耗材
 * 2. 高峰会话边界与匿名初筛晋升
 * 3. 单项重测保留替代链，不覆盖整次就诊
 * 4. 紧急先发 + 完整资料 + 医生按版本复核
 * 5. 校准失效的精确影响面
 * 6. 换机器后只靠事件日志重放还原
 */
const clock = new FixedClock("2026-12-04T08:00:00.000Z");
const app = createApplication({ clock, deterministicIds: true });
const { staff, sessions, referrals, clinicians, devices, readModel } = app;

const line = (title) => console.log(`\n=== ${title} ===`);

// 1. 一台一体机、四个探头，各自校准并登记耗材批次。
const deviceId = "kiosk-A";
staff.registerDevice({ deviceId, kind: "integrated_kiosk", stationId: "station-1", epoch: "epoch-1" });
const probes = {
  blood_pressure: "probe-bp",
  body_fat: "probe-bf",
  ecg: "probe-ecg",
  oxygen_saturation: "probe-spo2",
};
for (const [metric, probeId] of Object.entries(probes)) {
  staff.registerProbe({ deviceId, probeId, metric });
  const calibrationId = staff.startCalibration({ deviceId, probeId });
  staff.completeCalibration({ deviceId, probeId, calibrationId });
  staff.registerConsumableLot({
    deviceId,
    probeId,
    consumableLotId: `lot-${metric}`,
    lotNumber: `BATCH-${metric}`,
  });
}
line("1. 设备就绪");
console.log("设备：", deviceId, "探头：", Object.keys(probes).join(", "));

// 2. 高峰场景：第一位居民未正常退出，必须强制结束才能接待下一位。
const rushed = sessions.openAnonymousSession({ stationId: "station-1", by: "worker-1" });
let rejected = null;
try {
  sessions.openIdentifiedSession({ stationId: "station-1", by: "worker-1", residentId: "resident-2" });
} catch (error) {
  rejected = error.code;
}
console.log(`\n高峰串台保护：未结束会话时新开被拒（${rejected}），执行强制结束`);
sessions.forceEndSession({ sessionId: rushed, by: "worker-1", reason: "resident_left_without_exit" });

// 3. 匿名初筛：先测血压，身份补全前不能进实名档案。
clock.set("2026-12-04T08:10:00.000Z");
const anonymousSession = sessions.openAnonymousSession({ stationId: "station-1", by: "worker-1" });
const { connectionId: c1 } = sessions.openConnection({
  sessionId: anonymousSession,
  deviceId,
  probeId: probes.blood_pressure,
});
const { observationId: screeningBp } = sessions.recordObservation({
  sessionId: anonymousSession,
  deviceId,
  probeId: probes.blood_pressure,
  value: { systolic: 158, diastolic: 98 },
  observedAt: clock.now(),
  contractVersion: "v2",
});
sessions.closeConnection({ sessionId: anonymousSession, deviceId, connectionId: c1, reason: "done" });
try {
  sessions.archiveToHealthRecord({ sessionId: anonymousSession, by: "worker-1" });
} catch (error) {
  console.log(`匿名晋升闸门：${error.code}（身份补全前拒绝进入实名档案）`);
}
sessions.confirmIdentity({ sessionId: anonymousSession, residentId: "resident-7", by: "worker-1" });
sessions.archiveToHealthRecord({ sessionId: anonymousSession, by: "worker-1" });
console.log("补全身份后晋升，实名档案：", readModel.healthRecord("resident-7").archivedObservations.length, "条");
sessions.closeSession({ sessionId: anonymousSession, by: "worker-1", reason: "screening_complete" });

// 4. 同一位居民的正式测量会话，完成四项；其中心电受干扰需要重测。
const sessionId = sessions.openIdentifiedSession({
  stationId: "station-1",
  by: "worker-1",
  residentId: "resident-7",
}).sessionId;
const values = {
  blood_pressure: { systolic: 162, diastolic: 101 },
  body_fat: { fatPct: 29.4 },
  ecg: { rhythm: "artifact" },
  oxygen_saturation: 92,
};
const panel = {};
for (const [metric, value] of Object.entries(values)) {
  const { connectionId } = sessions.openConnection({ sessionId, deviceId, probeId: probes[metric] });
  const { observationId } = sessions.recordObservation({
    sessionId,
    deviceId,
    probeId: probes[metric],
    value,
    observedAt: clock.now(),
    contractVersion: "v2",
  });
  sessions.closeConnection({ sessionId, deviceId, connectionId, reason: "done" });
  panel[metric] = observationId;
}
sessions.markInvalid({ observationId: panel.ecg, reason: "motion_artifact", by: "worker-1" });

// 5. 发起转诊：先发送紧急部分资料，再发完整资料（心电缺项=无效）。
const referralId = referrals.openReferral({ sessionId, reason: "bp_critical", by: "worker-1" });
const emergency = referrals.publishVersion({ referralId, scope: "emergency", by: "worker-1" });
const fullV1 = referrals.publishVersion({ referralId, scope: "full", by: "worker-1" });
line("5. 资料成套");
console.log("紧急版纳入：", emergency.snapshot.items.map((item) => item.metric).join(", "));
console.log(
  "完整版缺项：",
  fullV1.snapshot.missing.map((item) => `${item.metric}=${item.reason}`).join(", "),
);
console.log("可比时间窗：", JSON.stringify(fullV1.snapshot.window));

// 6. 医生针对 v1 要求复测血压；工作人员重测并发布 v2，旧版本对应关系不变。
const review = clinicians.review({
  referralId,
  clinicianId: "clinician-1",
  version: 1,
  decision: "request_retest",
  note: "血压休息后复测",
  requestedMetrics: ["blood_pressure"],
});
const planId = review.requestedActions[0].planId;
sessions.closeSession({ sessionId, by: "worker-1", reason: "awaiting_retest" });

clock.set("2026-12-04T08:45:00.000Z");
const retestSession = sessions.openIdentifiedSession({
  stationId: "station-1",
  by: "worker-1",
  residentId: "resident-7",
}).sessionId;
const { connectionId: c2 } = sessions.openConnection({
  sessionId: retestSession,
  deviceId,
  probeId: probes.blood_pressure,
});
const { observationId: retestBp } = sessions.recordObservation({
  sessionId: retestSession,
  deviceId,
  probeId: probes.blood_pressure,
  value: { systolic: 139, diastolic: 87 },
  observedAt: clock.now(),
  supersedes: panel.blood_pressure,
  supersedeReason: "clinician_requested_rest_retest",
  planId,
  contractVersion: "v2",
});
sessions.closeConnection({ sessionId: retestSession, deviceId, connectionId: c2, reason: "done" });
referrals.fulfillRetestPlan({ referralId, planId, observationId: retestBp });
const fullV2 = referrals.publishVersion({ referralId, scope: "full", by: "worker-1" });
line("6. 重测与版本纪律");
console.log("被替代观察状态：", app.state.observations.get(panel.blood_pressure).status, "->", retestBp);
console.log("替代链：", JSON.stringify(readModel.observationEvidence(retestBp).retestChain));
console.log("医生复核仍绑定版本：", readModel.referralDetail(referralId).clinicianViewingVersion);
console.log("当前最新完整版本：v" + fullV2.version, "纳入", fullV2.snapshot.items.length, "项");

// 另一位居民随后使用同一台机器测量体脂，引用的是体脂探头自己的校准。
sessions.closeSession({ sessionId: retestSession, by: "worker-1", reason: "retest_done" });
const otherSession = sessions.openIdentifiedSession({
  stationId: "station-1",
  by: "worker-1",
  residentId: "resident-8",
}).sessionId;
const { connectionId: c3 } = sessions.openConnection({
  sessionId: otherSession,
  deviceId,
  probeId: probes.body_fat,
});
clock.set("2026-12-04T09:05:00.000Z");
const { observationId: otherBf } = sessions.recordObservation({
  sessionId: otherSession,
  deviceId,
  probeId: probes.body_fat,
  value: { fatPct: 24.1 },
  observedAt: clock.now(),
});
sessions.closeConnection({ sessionId: otherSession, deviceId, connectionId: c3, reason: "done" });
sessions.closeSession({ sessionId: otherSession, by: "worker-1", reason: "done" });

// 7. 消息入口：模拟传输重试与代际不符。
line("7. 一体机消息入口");
const base = {
  deviceId,
  deviceEpoch: "epoch-1",
  reportedBy: "actor-1",
  observedAt: clock.now(),
  receivedAt: clock.now(),
  payload: { contractVersion: "v2" },
};
console.log("首次：", devices.ingest({ ...base, envelopeId: "env-1", messageId: "msg-1", operation: "measurement" }));
console.log("重试：", devices.ingest({ ...base, envelopeId: "env-2", messageId: "msg-1", operation: "measurement" }));
staff.rebindDevice({ deviceId, newEpoch: "epoch-2", reason: "meter_reset" });
console.log(
  "旧代际：",
  devices.ingest({ ...base, deviceEpoch: "epoch-1", envelopeId: "env-3", messageId: "msg-2", operation: "measurement" }),
);

// 8. 校准失效：只定位引用该记录的观察与未完成转诊；居民 8 用的是体脂探头，不受波及。
line("8. 校准失效影响面");
const calibrationId = app.state.observations.get(panel.ecg).calibrationId;
staff.voidCalibration({
  deviceId,
  probeId: probes.ecg,
  calibrationId,
  reason: "calibration_drift",
});
const impact = readModel.calibrationImpact(deviceId, calibrationId);
console.log("受影响观察：", impact.affectedObservationIds);
console.log("受影响居民：", impact.affectedResidentIds);
console.log("未完成转诊：", impact.affectedOpenReferralIds);
console.log("同机不受波及居民：", impact.unaffectedResidentsOnDevice);

// 9. 下一步动作与可重放性。
line("9. 下一步动作");
console.log(JSON.stringify(readModel.referralNextActions(referralId).actions, null, 2));
console.log("事件总数（换机器后重放这些事实即可还原）：", app.events().length);
