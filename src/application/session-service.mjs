import { DomainError, requireCondition } from "../domain/errors.mjs";
import { ServiceBase } from "./service-base.mjs";

/**
 * 居民会话入口：身份确认、测量会话、设备连接三条开始/结束边界，
 * 以及观察落库、重测替代、匿名结果晋升。
 *
 * 高峰期保护：同一站点同时只允许一个活动会话，上一位居民未正常退出时，
 * 必须先显式关闭（含原因）才能开始下一次测量，避免观察串到别人的结果里。
 */
export class SessionService extends ServiceBase {
  openAnonymousSession({ stationId, by }) {
    this.#assertStationFree(stationId);
    const sessionId = this.ids("sess");
    this.emit("SessionOpened", {
      sessionId,
      stationId,
      mode: "anonymous",
      by,
      at: this.now(),
    });
    return sessionId;
  }

  openIdentifiedSession({ stationId, by, residentId }) {
    this.#assertStationFree(stationId);
    const sessionId = this.ids("sess");
    const identityConfirmationId = this.ids("idc");
    this.emit("SessionOpened", {
      sessionId,
      stationId,
      mode: "identified",
      by,
      at: this.now(),
    });
    this.emit("IdentityConfirmed", {
      sessionId,
      residentId,
      by,
      identityConfirmationId,
      at: this.now(),
    });
    return { sessionId, identityConfirmationId };
  }

  /** 匿名初筛在现场补全身份；补全前的观察仍保留，但不能进入实名健康档案。 */
  confirmIdentity({ sessionId, residentId, by }) {
    const session = this.getOpenSession(sessionId);
    requireCondition(session.mode === "anonymous", "SESSION_NOT_ANONYMOUS", "会话已实名，无需补全身份", {
      sessionId,
    });
    const identityConfirmationId = this.ids("idc");
    this.emit("IdentityConfirmed", {
      sessionId,
      residentId,
      by,
      identityConfirmationId,
      at: this.now(),
    });
    return identityConfirmationId;
  }

  closeSession({ sessionId, by, reason }) {
    const session = this.getOpenSession(sessionId);
    if (session.activeConnection) {
      throw new DomainError(
        "CONNECTION_STILL_OPEN",
        "设备连接尚未结束，应先结束连接再关闭会话",
        { sessionId, connectionId: session.activeConnection.connectionId },
      );
    }
    this.emit("SessionClosed", { sessionId, by, reason, at: this.now() });
  }

  /** 未正常退出的兜底：显式记录原因，释放站点和设备，不静默丢弃会话。 */
  forceEndSession({ sessionId, by, reason }) {
    const session = this.getOpenSession(sessionId);
    if (session.activeConnection) {
      const device = this.state.devices.get(session.activeConnection.deviceId);
      const connectionId = session.activeConnection.connectionId;
      this.emit("DeviceConnectionClosed", {
        deviceId: device?.deviceId,
        connectionId,
        reason: `force_end:${reason}`,
        at: this.now(),
      });
    }
    this.emit("SessionClosed", { sessionId, by, reason: `force_end:${reason}`, at: this.now() });
  }

  openConnection({ sessionId, deviceId, probeId }) {
    const session = this.getOpenSession(sessionId);
    const { device, probe } = this.getProbe(deviceId, probeId);
    requireCondition(device.retiredAt === null, "DEVICE_RETIRED", "设备已停用，不能建立连接", { deviceId });
    requireCondition(device.activeConnection === null, "DEVICE_ALREADY_CONNECTED", "设备已有活动连接", {
      deviceId,
      connectionId: device.activeConnection?.connectionId,
    });
    requireCondition(session.activeConnection === null, "SESSION_ALREADY_CONNECTED", "会话已占用一个设备连接", {
      sessionId,
    });
    // 设备代际是消息产生时的代际依据；这里记录连接时刻代际，便于后续比对。
    const connectionId = this.ids("conn");
    this.emit("DeviceConnectionOpened", {
      connectionId,
      sessionId,
      deviceId,
      probeId,
      deviceEpoch: device.epoch,
      at: this.now(),
    });
    return { connectionId, deviceEpoch: device.epoch };
  }

  closeConnection({ sessionId, deviceId, connectionId, reason }) {
    this.getOpenSession(sessionId);
    const device = this.getDevice(deviceId);
    const record = device.connections.find((item) => item.connectionId === connectionId);
    requireCondition(Boolean(record), "CONNECTION_NOT_FOUND", `未知设备连接：${connectionId}`, { connectionId });
    requireCondition(record.endedAt === null, "CONNECTION_CLOSED", "连接已经结束", { connectionId });
    this.emit("DeviceConnectionClosed", { deviceId, connectionId, reason, at: this.now() });
  }

  /**
   * 落库一条观察。校准/清洁/耗材按「观察时间点」解析，
   * 而不是按同机完成情况继承；探头处于消毒或校准时直接拒绝。
   */
  recordObservation(input) {
    const {
      sessionId,
      deviceId,
      probeId,
      value,
      unit = null,
      observedAt,
      receivedAt,
      contractVersion = null,
      supersedes = null,
      supersedeReason = null,
      planId = null,
      idempotencyKey = null,
    } = input;
    this.assertNoIdempotencyConflict(idempotencyKey);
    const session = this.getOpenSession(sessionId);
    const { device, probe } = this.getProbe(deviceId, probeId);
    const at = observedAt ?? this.now();
    const arrivedAt = receivedAt ?? this.now();
    requireCondition(Date.parse(arrivedAt) >= Date.parse(at), "TIME_ORDER_INVALID", "接收时间不能早于观察时间", {
      observedAt: at,
      receivedAt: arrivedAt,
    });
    requireCondition(session.activeConnection !== null, "NO_CONNECTION", "会话没有活动设备连接，不能记录观察", {
      sessionId,
    });
    requireCondition(
      device.activeConnection?.connectionId === session.activeConnection.connectionId,
      "DEVICE_CONNECTION_MISMATCH",
      "该设备未与当前会话建立活动连接",
      { deviceId, sessionId },
    );
    requireCondition(
      device.activeConnection?.probeId === probeId,
      "PROBE_CONNECTION_MISMATCH",
      "观察探头与当前连接占用的探头不一致",
      { connectedProbeId: device.activeConnection?.probeId, requestedProbeId: probeId },
    );
    requireCondition(probe.status === "ready", "PROBE_NOT_READY", `探头当前不可测量：${probe.status}`, {
      probeId,
      status: probe.status,
    });

    const calibration = this.#effectiveCalibration(device, probeId, at);
    requireCondition(Boolean(calibration), "NO_VALID_CALIBRATION", "观察时间点没有生效的校准记录", {
      deviceId,
      probeId,
      observedAt: at,
    });
    const cleaning = this.#activeCleaning(device, probeId, at);
    requireCondition(cleaning === undefined, "PROBE_IN_CLEANING_WINDOW", "观察落在消毒时间窗内，探头不可用", {
      cleaningId: cleaning?.cleaningId,
    });
    const lot = this.#effectiveLot(device, probeId, at);
    requireCondition(Boolean(lot), "NO_VALID_CONSUMABLE", "观察时间点没有有效耗材批次", {
      deviceId,
      probeId,
      observedAt: at,
    });

    let previous = null;
    if (supersedes) {
      previous = this.state.observations.get(supersedes);
      requireCondition(Boolean(previous), "OBSERVATION_NOT_FOUND", `被替代的观察不存在：${supersedes}`, {
        supersedes,
      });
      requireCondition(Boolean(supersedeReason), "SUPERSEDE_REASON_REQUIRED", "重测必须记录替代原因", {
        supersedes,
      });
      this.#assertSameResident(previous, session);
      requireCondition(previous.metric === probe.metric, "METRIC_MISMATCH", "重测指标必须与被替代观察一致", {
        previousMetric: previous.metric,
        retestMetric: probe.metric,
      });
    }

    const observationId = this.ids("obs");
    this.emit(
      "ObservationRecorded",
      {
        observationId,
        sessionId,
        deviceId,
        probeId,
        deviceEpoch: device.epoch,
        metric: probe.metric,
        value,
        unit,
        observedAt: at,
        receivedAt: arrivedAt,
        calibrationId: calibration.calibrationId,
        consumableLotId: lot.consumableLotId,
        contractVersion,
        supersedes,
        supersedeReason,
        planId,
      },
      { idempotencyKey, correlationId: planId },
    );
    return { observationId, evidence: { calibrationId: calibration.calibrationId, consumableLotId: lot.consumableLotId } };
  }

  /** 标记无效（区别于未测）：保留观察事实与无效原因。 */
  markInvalid({ observationId, reason, by }) {
    const observation = this.state.observations.get(observationId);
    requireCondition(Boolean(observation), "OBSERVATION_NOT_FOUND", `未知观察：${observationId}`, { observationId });
    requireCondition(observation.status !== "invalid", "OBSERVATION_INVALID", "观察已标记无效", { observationId });
    this.emit("ObservationMarkedInvalid", { observationId, reason, by, at: this.now() });
  }

  /**
   * 把会话观察晋升进实名健康档案。
   * 匿名初筛结果在身份补全前一律拒绝晋升。
   */
  archiveToHealthRecord({ sessionId, by }) {
    const session = this.getSession(sessionId);
    requireCondition(Boolean(session.identity), "IDENTITY_INCOMPLETE", "身份未补全，匿名结果不能进入实名档案", {
      sessionId,
    });
    const candidates = session.observationIds
      .map((id) => this.state.observations.get(id))
      .filter((observation) => observation && observation.archivedAt === null);
    requireCondition(candidates.length > 0, "NOTHING_TO_ARCHIVE", "会话没有可晋升的观察", { sessionId });
    this.emit("ObservationsArchived", {
      sessionId,
      residentId: session.identity.residentId,
      observationIds: candidates.map((observation) => observation.observationId),
      by,
      at: this.now(),
    });
  }

  #assertStationFree(stationId) {
    const pointer = this.state.stationPointers.get(stationId);
    requireCondition(
      !pointer || pointer.activeSessionId === null,
      "STATION_BUSY",
      "站点存在未结束的居民会话，需先关闭或强制结束",
      { stationId, activeSessionId: pointer?.activeSessionId },
    );
  }

  #assertSameResident(previousObservation, currentSession) {
    const previousSession = this.state.sessions.get(previousObservation.sessionId);
    const previousResident = previousSession?.identity?.residentId ?? null;
    const currentResident = currentSession.identity?.residentId ?? null;
    requireCondition(
      previousResident !== null && previousResident === currentResident,
      "RESIDENT_MISMATCH",
      "重测只能替代同一居民的观察",
      { previousResident, currentResident },
    );
  }

  #effectiveCalibration(device, probeId, at) {
    const time = Date.parse(at);
    return device.calibrations.find(
      (item) =>
        item.probeId === probeId &&
        item.status === "active" &&
        item.validFrom !== null &&
        Date.parse(item.validFrom) <= time &&
        (item.validUntil === null || Date.parse(item.validUntil) > time),
    );
  }

  #activeCleaning(device, probeId, at) {
    const time = Date.parse(at);
    // 只有观察点落在「已开始且未完成」的消毒区间内才阻断；
    // 已完成消毒是过去事实，未来消毒尚未开始，都不影响当前观察。
    return device.cleanings.find(
      (item) =>
        item.probeId === probeId &&
        item.status === "in_progress" &&
        Date.parse(item.startedAt) <= time,
    );
  }

  #effectiveLot(device, probeId, at) {
    const time = Date.parse(at);
    return device.consumableLots.find(
      (item) =>
        item.probeId === probeId &&
        item.recalledAt === null &&
        Date.parse(item.validFrom) <= time &&
        (item.validUntil === null || Date.parse(item.validUntil) > time),
    );
  }
}
