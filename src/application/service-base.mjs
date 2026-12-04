import { DomainError, requireCondition } from "../domain/errors.mjs";

/**
 * 应用服务公共基座：
 * 所有写操作都以「校验当前投影 -> 追加领域事件」的方式工作，
 * 事件经存储驱动投影更新，保证命令与重放走同一条演化路径。
 */
export class ServiceBase {
  constructor({ store, state, clock, ids }) {
    this.store = store;
    this.state = state;
    this.clock = clock;
    this.ids = ids;
  }

  now() {
    return this.clock.now();
  }

  emit(type, payload, { idempotencyKey = null, correlationId = null } = {}) {
    const event = {
      eventId: this.ids("evt"),
      type,
      at: this.now(),
      idempotencyKey,
      correlationId,
      payload,
    };
    return this.store.append(event);
  }

  getDevice(deviceId) {
    const device = this.state.devices.get(deviceId);
    requireCondition(Boolean(device), "DEVICE_NOT_FOUND", `未知设备：${deviceId}`, { deviceId });
    return device;
  }

  getProbe(deviceId, probeId) {
    const device = this.getDevice(deviceId);
    const probe = device.probes.get(probeId);
    requireCondition(Boolean(probe), "PROBE_NOT_FOUND", `设备 ${deviceId} 上没有探头：${probeId}`, {
      deviceId,
      probeId,
    });
    return { device, probe };
  }

  getSession(sessionId) {
    const session = this.state.sessions.get(sessionId);
    requireCondition(Boolean(session), "SESSION_NOT_FOUND", `未知测量会话：${sessionId}`, { sessionId });
    return session;
  }

  getOpenSession(sessionId) {
    const session = this.getSession(sessionId);
    requireCondition(session.closedAt === null, "SESSION_CLOSED", `会话已结束：${sessionId}`, { sessionId });
    return session;
  }

  getReferral(referralId) {
    const referral = this.state.referrals.get(referralId);
    requireCondition(Boolean(referral), "REFERRAL_NOT_FOUND", `未知转诊：${referralId}`, { referralId });
    return referral;
  }

  getOpenReferral(referralId) {
    const referral = this.getReferral(referralId);
    requireCondition(referral.status === "open", "REFERRAL_CLOSED", `转诊已关闭：${referralId}`, { referralId });
    return referral;
  }

  assertNoIdempotencyConflict(idempotencyKey) {
    if (!idempotencyKey) return;
    const duplicate = this.store.events().find((event) => event.idempotencyKey === idempotencyKey);
    if (duplicate) {
      throw new DomainError("IDEMPOTENCY_REPLAY", `幂等键已处理：${idempotencyKey}`, {
        idempotencyKey,
        eventId: duplicate.eventId,
      });
    }
  }
}
