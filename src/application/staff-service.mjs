import { requireCondition } from "../domain/errors.mjs";
import { ServiceBase } from "./service-base.mjs";

/**
 * 站点人员入口：设备台账、探头、校准/清洁/耗材的现场管理。
 *
 * 关键边界：校准、清洁、耗材批次是设备侧事实，只按观察时间点与观察关联，
 * 不会因为「同一台机器完成」就默认归属于某位居民。
 */
export class StaffService extends ServiceBase {
  registerDevice({ deviceId, kind, stationId, epoch, registeredAt }) {
    requireCondition(!this.state.devices.has(deviceId), "DEVICE_EXISTS", `设备标识已存在：${deviceId}`, {
      deviceId,
    });
    this.emit("DeviceRegistered", {
      deviceId,
      kind,
      stationId,
      epoch,
      registeredAt: registeredAt ?? this.now(),
    });
    return this.getDevice(deviceId);
  }

  rebindDevice({ deviceId, newEpoch, reason }) {
    const device = this.getDevice(deviceId);
    // 重新绑定/计量复位后进入新代际，旧代际序号不能沿用。
    requireCondition(newEpoch !== device.epoch, "EPOCH_UNCHANGED", "设备代际必须变化", { deviceId, newEpoch });
    this.emit("DeviceEpochRebound", {
      deviceId,
      oldEpoch: device.epoch,
      newEpoch,
      reason,
      at: this.now(),
    });
  }

  retireDevice({ deviceId, reason }) {
    const device = this.getDevice(deviceId);
    requireCondition(device.retiredAt === null, "DEVICE_RETIRED", `设备已停用：${deviceId}`, { deviceId });
    requireCondition(
      device.activeConnection === null,
      "DEVICE_BUSY",
      "设备仍有未结束的连接，不能停用",
      { deviceId, connectionId: device.activeConnection?.connectionId },
    );
    this.emit("DeviceRetired", { deviceId, reason, at: this.now() });
  }

  registerProbe({ deviceId, probeId, metric }) {
    const device = this.getDevice(deviceId);
    requireCondition(!device.probes.has(probeId), "PROBE_EXISTS", `探头标识已存在：${probeId}`, { probeId });
    this.emit("ProbeRegistered", { deviceId, probeId, metric, at: this.now() });
  }

  startCalibration({ deviceId, probeId }) {
    const { probe } = this.getProbe(deviceId, probeId);
    requireCondition(probe.status !== "calibrating", "PROBE_CALIBRATING", "探头正在校准中", {
      deviceId,
      probeId,
    });
    requireCondition(probe.status !== "cleaning", "PROBE_CLEANING", "探头正在消毒中，不能校准", {
      deviceId,
      probeId,
    });
    const calibrationId = this.ids("cal");
    this.emit("CalibrationStarted", { deviceId, probeId, calibrationId, at: this.now() });
    return calibrationId;
  }

  completeCalibration({ deviceId, probeId, calibrationId, validFrom, validUntil }) {
    const { device, probe } = this.getProbe(deviceId, probeId);
    const calibration = device.calibrations.find((item) => item.calibrationId === calibrationId);
    requireCondition(Boolean(calibration), "CALIBRATION_NOT_FOUND", `未知校准记录：${calibrationId}`, {
      calibrationId,
    });
    requireCondition(calibration.status === "pending", "CALIBRATION_NOT_PENDING", "校准记录不处于进行中", {
      calibrationId,
      status: calibration.status,
    });
    const from = validFrom ?? this.now();
    requireCondition(
      !validUntil || Date.parse(validUntil) > Date.parse(from),
      "CALIBRATION_RANGE_INVALID",
      "校准失效时间必须晚于生效时间",
    );
    this.emit("CalibrationRecorded", {
      deviceId,
      probeId,
      calibrationId,
      validFrom: from,
      validUntil: validUntil ?? null,
      at: this.now(),
    });
    return calibrationId;
  }

  /**
   * 判定校准失效：只定位引用该校准记录的观察和未完成转诊，
   * 不冻结同机其他居民的任何历史。
   */
  voidCalibration({ deviceId, probeId, calibrationId, reason }) {
    const { device } = this.getProbe(deviceId, probeId);
    const calibration = device.calibrations.find((item) => item.calibrationId === calibrationId);
    requireCondition(Boolean(calibration), "CALIBRATION_NOT_FOUND", `未知校准记录：${calibrationId}`, {
      calibrationId,
    });
    requireCondition(calibration.status !== "void", "CALIBRATION_VOIDED", "校准记录已失效", { calibrationId });
    this.emit("CalibrationVoided", {
      deviceId,
      probeId,
      calibrationId,
      reason,
      voidedAt: this.now(),
    });
  }

  startCleaning({ deviceId, probeId }) {
    const { probe } = this.getProbe(deviceId, probeId);
    requireCondition(probe.status !== "cleaning", "PROBE_CLEANING", "探头正在消毒中", { deviceId, probeId });
    requireCondition(probe.status !== "calibrating", "PROBE_CALIBRATING", "探头正在校准中，不能消毒", {
      deviceId,
      probeId,
    });
    const cleaningId = this.ids("clean");
    this.emit("CleaningStarted", { deviceId, probeId, cleaningId, at: this.now() });
    return cleaningId;
  }

  completeCleaning({ deviceId, probeId, cleaningId }) {
    const { device } = this.getProbe(deviceId, probeId);
    const cleaning = device.cleanings.find((item) => item.cleaningId === cleaningId);
    requireCondition(Boolean(cleaning), "CLEANING_NOT_FOUND", `未知消毒记录：${cleaningId}`, { cleaningId });
    requireCondition(cleaning.status === "in_progress", "CLEANING_NOT_OPEN", "消毒记录不处于进行中", {
      cleaningId,
    });
    this.emit("CleaningCompleted", { deviceId, probeId, cleaningId, at: this.now() });
  }

  registerConsumableLot({ deviceId, probeId, consumableLotId, lotNumber, validFrom, validUntil }) {
    const { device } = this.getProbe(deviceId, probeId);
    requireCondition(
      !device.consumableLots.some((item) => item.consumableLotId === consumableLotId),
      "LOT_EXISTS",
      `耗材批次已存在：${consumableLotId}`,
    );
    this.emit("ConsumableLotRegistered", {
      deviceId,
      probeId,
      consumableLotId,
      lotNumber,
      validFrom: validFrom ?? this.now(),
      validUntil: validUntil ?? null,
      at: this.now(),
    });
  }

  recallConsumableLot({ deviceId, probeId, consumableLotId, reason }) {
    const { device } = this.getProbe(deviceId, probeId);
    const lot = device.consumableLots.find((item) => item.consumableLotId === consumableLotId);
    requireCondition(Boolean(lot), "LOT_NOT_FOUND", `未知耗材批次：${consumableLotId}`, { consumableLotId });
    requireCondition(lot.recalledAt === null, "LOT_RECALLED", "耗材批次已召回", { consumableLotId });
    this.emit("ConsumableLotRecalled", { deviceId, probeId, consumableLotId, reason, at: this.now() });
  }
}
