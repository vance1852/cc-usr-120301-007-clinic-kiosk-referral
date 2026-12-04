/**
 * 只读投影：把只追加事件流归约为当前领域状态。
 *
 * 投影本身不做任何业务判断（守卫在应用服务层），只负责状态演化；
 * 因此换机器、换数据后重放同一事件流必然得到同一状态。
 */

export function createInitialState() {
  return {
    devices: new Map(),
    sessions: new Map(),
    observations: new Map(),
    referrals: new Map(),
    stationPointers: new Map(),
    messageLedger: new Map(), // messageId -> 首次受理事实
    envelopes: new Map(), // envelopeId -> 受理状态
  };
}

function requireDevice(state, deviceId) {
  const device = state.devices.get(deviceId);
  if (!device) throw new Error(`投影缺少设备：${deviceId}`);
  return device;
}

function requireSession(state, sessionId) {
  const session = state.sessions.get(sessionId);
  if (!session) throw new Error(`投影缺少会话：${sessionId}`);
  return session;
}

export function apply(state, event) {
  const { type, payload } = event;
  switch (type) {
    case "DeviceRegistered": {
      state.devices.set(payload.deviceId, {
        deviceId: payload.deviceId,
        kind: payload.kind,
        stationId: payload.stationId,
        epoch: payload.epoch,
        registeredAt: payload.registeredAt,
        retiredAt: null,
        probes: new Map(),
        activeConnection: null,
        connections: [],
        calibrations: [],
        cleanings: [],
        consumableLots: [],
      });
      break;
    }

    case "DeviceEpochRebound": {
      const device = requireDevice(state, payload.deviceId);
      device.epoch = payload.newEpoch;
      device.epochHistory = device.epochHistory ?? [];
      device.epochHistory.push({ epoch: payload.newEpoch, at: payload.at, reason: payload.reason });
      break;
    }

    case "DeviceRetired": {
      requireDevice(state, payload.deviceId).retiredAt = payload.at;
      break;
    }

    case "ProbeRegistered": {
      const device = requireDevice(state, payload.deviceId);
      device.probes.set(payload.probeId, {
        probeId: payload.probeId,
        metric: payload.metric,
        registeredAt: payload.at,
        status: "ready",
        currentCalibrationId: null,
        currentCleaningId: null,
        currentLotId: null,
      });
      break;
    }

    case "DeviceConnectionOpened": {
      const device = requireDevice(state, payload.deviceId);
      device.activeConnection = {
        connectionId: payload.connectionId,
        sessionId: payload.sessionId,
        probeId: payload.probeId,
        startedAt: payload.at,
      };
      device.connections.push({ ...device.activeConnection, endedAt: null, endReason: null });
      const session = requireSession(state, payload.sessionId);
      session.connectionIds.push(payload.connectionId);
      session.activeConnection = { connectionId: payload.connectionId, deviceId: payload.deviceId, startedAt: payload.at };
      break;
    }

    case "DeviceConnectionClosed": {
      const device = requireDevice(state, payload.deviceId);
      const record = device.connections.find((item) => item.connectionId === payload.connectionId);
      if (record) {
        record.endedAt = payload.at;
        record.endReason = payload.reason;
      }
      if (device.activeConnection?.connectionId === payload.connectionId) device.activeConnection = null;
      const session = state.sessions.get(record?.sessionId);
      if (session?.activeConnection?.connectionId === payload.connectionId) session.activeConnection = null;
      break;
    }

    case "CalibrationStarted": {
      const device = requireDevice(state, payload.deviceId);
      device.calibrations.push({
        calibrationId: payload.calibrationId,
        probeId: payload.probeId,
        validFrom: null,
        validUntil: null,
        recordedAt: payload.at,
        status: "pending",
        voidedAt: null,
        voidReason: null,
      });
      const probe = device.probes.get(payload.probeId);
      if (probe) {
        probe.status = "calibrating";
        probe.currentCalibrationId = payload.calibrationId;
      }
      break;
    }

    case "CalibrationRecorded": {
      const device = requireDevice(state, payload.deviceId);
      const calibration = device.calibrations.find((item) => item.calibrationId === payload.calibrationId);
      if (calibration) {
        calibration.validFrom = payload.validFrom;
        calibration.validUntil = payload.validUntil;
        calibration.recordedAt = payload.at;
        calibration.status = "active";
      }
      const probe = device.probes.get(payload.probeId);
      if (probe) {
        probe.status = "ready";
        probe.currentCalibrationId = payload.calibrationId;
      }
      break;
    }

    case "CalibrationVoided": {
      const device = requireDevice(state, payload.deviceId);
      const calibration = device.calibrations.find((item) => item.calibrationId === payload.calibrationId);
      if (calibration) {
        calibration.status = "void";
        calibration.voidedAt = payload.voidedAt;
        calibration.voidReason = payload.reason;
      }
      const probe = device.probes.get(payload.probeId);
      if (probe?.currentCalibrationId === payload.calibrationId) probe.currentCalibrationId = null;
      // 只定位引用该校准记录的观察，不波及同机其他居民的历史。
      for (const observation of state.observations.values()) {
        if (observation.deviceId === payload.deviceId && observation.calibrationId === payload.calibrationId) {
          observation.affectedByCalibrationVoid = {
            calibrationId: payload.calibrationId,
            voidedAt: payload.voidedAt,
          };
        }
      }
      break;
    }

    case "CleaningStarted": {
      const device = requireDevice(state, payload.deviceId);
      device.cleanings.push({
        cleaningId: payload.cleaningId,
        probeId: payload.probeId,
        startedAt: payload.at,
        completedAt: null,
        status: "in_progress",
      });
      const probe = device.probes.get(payload.probeId);
      if (probe) {
        probe.status = "cleaning";
        probe.currentCleaningId = payload.cleaningId;
      }
      break;
    }

    case "CleaningCompleted": {
      const device = requireDevice(state, payload.deviceId);
      const cleaning = device.cleanings.find((item) => item.cleaningId === payload.cleaningId);
      if (cleaning) {
        cleaning.status = "completed";
        cleaning.completedAt = payload.at;
      }
      const probe = device.probes.get(payload.probeId);
      if (probe?.currentCleaningId === payload.cleaningId) {
        probe.status = "ready";
        probe.currentCleaningId = null;
      }
      break;
    }

    case "ConsumableLotRegistered": {
      const device = requireDevice(state, payload.deviceId);
      device.consumableLots.push({
        consumableLotId: payload.consumableLotId,
        probeId: payload.probeId,
        lotNumber: payload.lotNumber,
        validFrom: payload.validFrom,
        validUntil: payload.validUntil,
        registeredAt: payload.at,
        recalledAt: null,
      });
      const probe = device.probes.get(payload.probeId);
      if (probe) probe.currentLotId = payload.consumableLotId;
      break;
    }

    case "ConsumableLotRecalled": {
      const device = requireDevice(state, payload.deviceId);
      const lot = device.consumableLots.find((item) => item.consumableLotId === payload.consumableLotId);
      if (lot) lot.recalledAt = payload.at;
      const probe = device.probes.get(payload.probeId);
      if (probe?.currentLotId === payload.consumableLotId) probe.currentLotId = null;
      break;
    }

    case "SessionOpened": {
      state.sessions.set(payload.sessionId, {
        sessionId: payload.sessionId,
        stationId: payload.stationId,
        mode: payload.mode,
        openedAt: payload.at,
        openedBy: payload.by,
        closedAt: null,
        closeReason: null,
        closedBy: null,
        identity: null,
        promotedAt: null,
        connectionIds: [],
        activeConnection: null,
        observationIds: [],
      });
      state.stationPointers.set(payload.stationId, { activeSessionId: payload.sessionId });
      break;
    }

    case "IdentityConfirmed": {
      const session = requireSession(state, payload.sessionId);
      session.identity = {
        residentId: payload.residentId,
        confirmedAt: payload.at,
        confirmedBy: payload.by,
        identityConfirmationId: payload.identityConfirmationId,
      };
      session.mode = "identified";
      // 身份补全把本会话已产生的匿名观察归属到该居民；
      // 但 archivedAt 仍为空，未经显式晋升不能进入实名健康档案。
      for (const observationId of session.observationIds) {
        const observation = state.observations.get(observationId);
        if (observation && observation.residentId === null) observation.residentId = payload.residentId;
      }
      break;
    }

    case "SessionClosed": {
      const session = requireSession(state, payload.sessionId);
      session.closedAt = payload.at;
      session.closedBy = payload.by;
      session.closeReason = payload.reason;
      session.activeConnection = null;
      const pointer = state.stationPointers.get(session.stationId);
      if (pointer?.activeSessionId === payload.sessionId) pointer.activeSessionId = null;
      break;
    }

    case "ObservationRecorded": {
      const session = requireSession(state, payload.sessionId);
      const observation = {
        observationId: payload.observationId,
        sessionId: payload.sessionId,
        residentId: session.identity?.residentId ?? null,
        deviceId: payload.deviceId,
        probeId: payload.probeId,
        deviceEpoch: payload.deviceEpoch ?? null,
        metric: payload.metric,
        value: payload.value,
        unit: payload.unit,
        observedAt: payload.observedAt,
        receivedAt: payload.receivedAt,
        calibrationId: payload.calibrationId,
        consumableLotId: payload.consumableLotId,
        contractVersion: payload.contractVersion,
        status: "valid",
        invalidReason: null,
        supersededBy: null,
        supersedes: payload.supersedes,
        supersedeReason: payload.supersedeReason,
        planId: payload.planId ?? null,
        archivedAt: null,
        affectedByCalibrationVoid: null,
      };
      state.observations.set(payload.observationId, observation);
      session.observationIds.push(payload.observationId);
      if (payload.supersedes) {
        const previous = state.observations.get(payload.supersedes);
        if (previous) {
          previous.status = "superseded";
          previous.supersededBy = payload.observationId;
        }
      }
      break;
    }

    case "ObservationMarkedInvalid": {
      const observation = state.observations.get(payload.observationId);
      if (observation) {
        observation.status = "invalid";
        observation.invalidReason = payload.reason;
      }
      break;
    }

    case "ObservationsArchived": {
      for (const observationId of payload.observationIds) {
        const observation = state.observations.get(observationId);
        if (observation) observation.archivedAt = payload.at;
      }
      const session = state.sessions.get(payload.sessionId);
      if (session) session.promotedAt = payload.at;
      break;
    }

    case "ReferralOpened": {
      state.referrals.set(payload.referralId, {
        referralId: payload.referralId,
        sessionId: payload.sessionId,
        residentId: payload.residentId,
        reason: payload.reason,
        openedAt: payload.at,
        openedBy: payload.by,
        status: "open",
        closedAt: null,
        closeReason: null,
        versions: [],
        reviews: [],
        retestPlans: [],
      });
      break;
    }

    case "ReferralVersionPublished": {
      const referral = state.referrals.get(payload.referralId);
      if (referral) {
        referral.versions.push({
          version: payload.version,
          scope: payload.scope,
          publishedAt: payload.at,
          publishedBy: payload.by,
          basis: payload.basis,
          snapshot: payload.snapshot,
        });
      }
      break;
    }

    case "ClinicianReviewed": {
      const referral = state.referrals.get(payload.referralId);
      if (referral) {
        referral.reviews.push({
          reviewId: payload.reviewId,
          clinicianId: payload.clinicianId,
          version: payload.version,
          requestedAt: payload.at,
          decision: payload.decision,
          note: payload.note,
          requestedActions: payload.requestedActions,
        });
      }
      break;
    }

    case "RetestPlanned": {
      const referral = state.referrals.get(payload.referralId);
      if (referral) {
        referral.retestPlans.push({
          planId: payload.planId,
          metric: payload.metric,
          reason: payload.reason,
          plannedAt: payload.at,
          plannedBy: payload.by,
          dueBy: payload.dueBy ?? null,
          status: "planned",
          observationId: null,
          fulfilledAt: null,
        });
      }
      break;
    }

    case "RetestPlanFulfilled": {
      const referral = state.referrals.get(payload.referralId);
      const plan = referral?.retestPlans.find((item) => item.planId === payload.planId);
      if (plan) {
        plan.status = "done";
        plan.observationId = payload.observationId;
        plan.fulfilledAt = payload.at;
      }
      break;
    }

    case "RetestPlanCancelled": {
      const referral = state.referrals.get(payload.referralId);
      const plan = referral?.retestPlans.find((item) => item.planId === payload.planId);
      if (plan) {
        plan.status = "cancelled";
        plan.cancelledAt = payload.at;
        plan.cancelReason = payload.reason;
      }
      break;
    }

    case "ReferralClosed": {
      const referral = state.referrals.get(payload.referralId);
      if (referral) {
        referral.status = "closed";
        referral.closedAt = payload.at;
        referral.closedBy = payload.by;
        referral.closeReason = payload.reason;
      }
      break;
    }

    case "DeviceMessageIngested": {
      state.envelopes.set(payload.envelopeId, {
        status: payload.status,
        reason: payload.reason ?? null,
        messageId: payload.messageId,
        at: payload.at,
      });
      if (payload.status === "accepted") {
        state.messageLedger.set(payload.messageId, {
          envelopeId: payload.envelopeId,
          deviceId: payload.deviceId,
          operation: payload.operation,
          observedAt: payload.observedAt,
          receivedAt: payload.receivedAt,
        });
      }
      break;
    }

    default:
      throw new Error(`投影未知事件类型：${type}`);
  }
  return state;
}

/** 订阅事件存储，返回实时更新的投影状态对象。 */
export function createProjection(store) {
  const state = createInitialState();
  store.subscribe((event) => apply(state, event));
  return state;
}
