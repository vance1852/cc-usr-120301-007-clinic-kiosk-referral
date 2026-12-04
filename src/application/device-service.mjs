import { requireCondition } from "../domain/errors.mjs";
import { ServiceBase } from "./service-base.mjs";

/**
 * 一体机消息入口：消费 docs/message-contract.md 定义的消息封装。
 *
 * 契约纪律：
 * - envelopeId 标识一次接收封装，重复封装直接识别；
 * - messageId 标识原始设备消息，传输重试（相同 messageId 重复到达）幂等受理，
 *   不生成第二份设备事实；相同 messageId 但内容冲突时拒绝并记录原因；
 * - observedAt（设备观察时间）与 receivedAt（入口接收时间）分别保留；
 * - deviceEpoch 必须与设备当前代际一致，跨代际序号不能直接沿用；
 * - contractVersion 只是消息声明，受理不代表业务执行该契约版本。
 */
export class DeviceService extends ServiceBase {
  ingest(message) {
    const { envelopeId, messageId, deviceId, deviceEpoch, operation, observedAt, receivedAt, payload } = message;
    requireCondition(envelopeId && messageId && deviceId && operation, "MESSAGE_MALFORMED", "消息标识字段不完整");

    if (this.state.envelopes.has(envelopeId)) {
      return { status: "duplicate_envelope", envelopeId };
    }
    if (!Date.parse(observedAt) || !Date.parse(receivedAt)) {
      return this.#reject(message, "invalid_timestamp");
    }

    const device = this.state.devices.get(deviceId);
    if (!device) return this.#reject(message, "device_unknown");
    if (device.retiredAt !== null) return this.#reject(message, "device_retired");
    if (deviceEpoch !== undefined && deviceEpoch !== device.epoch) {
      return this.#reject(message, "epoch_mismatch");
    }

    const known = this.state.messageLedger.get(messageId);
    if (known) {
      const conflict =
        known.deviceId !== deviceId ||
        known.operation !== operation ||
        known.observedAt !== observedAt;
      if (conflict) return this.#reject(message, "message_id_conflict");
      return this.#accept(message, "retry");
    }

    return this.#accept(message, "accepted");
  }

  #accept(message, status) {
    this.emit("DeviceMessageIngested", {
      envelopeId: message.envelopeId,
      messageId: message.messageId,
      deviceId: message.deviceId,
      operation: message.operation,
      observedAt: message.observedAt,
      receivedAt: message.receivedAt,
      contractVersion: message.payload?.contractVersion ?? null,
      status,
      reason: null,
      at: this.now(),
    });
    return { status, envelopeId: message.envelopeId, messageId: message.messageId };
  }

  #reject(message, reason) {
    this.emit("DeviceMessageIngested", {
      envelopeId: message.envelopeId,
      messageId: message.messageId,
      deviceId: message.deviceId,
      operation: message.operation,
      observedAt: message.observedAt,
      receivedAt: message.receivedAt,
      contractVersion: message.payload?.contractVersion ?? null,
      status: "rejected",
      reason,
      at: this.now(),
    });
    return { status: "rejected", reason, envelopeId: message.envelopeId };
  }
}
