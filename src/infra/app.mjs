import { EventStore } from "./event-store.mjs";
import { JsonlJournal } from "./jsonl-journal.mjs";
import { SystemClock, FixedClock } from "./clock.mjs";
import { createIdGenerator, createRandomIdGenerator } from "./ids.mjs";
import { createProjection } from "../domain/projection.mjs";
import { ReadModel } from "../domain/read-model.mjs";
import { StaffService } from "../application/staff-service.mjs";
import { SessionService } from "../application/session-service.mjs";
import { ReferralService } from "../application/referral-service.mjs";
import { ClinicianService } from "../application/clinician-service.mjs";
import { DeviceService } from "../application/device-service.mjs";

/**
 * 应用装配：事件存储 + 投影 + 四个可复用入口 + 查询模型。
 *
 * @param {object} options
 * @param {string} [options.journalFile] 传入则启用 JSONL 持久化，重放文件还原全部事实。
 * @param {import("./clock.mjs").SystemClock|import("./clock.mjs").FixedClock} [options.clock]
 * @param {boolean} [options.deterministicIds] true 时使用有序标识（测试/演示可复现）。
 */
export function createApplication(options = {}) {
  const { journalFile = null, clock = new SystemClock(), deterministicIds = false } = options;
  const persist = journalFile ? new JsonlJournal(journalFile) : null;
  const store = new EventStore({ persist });
  const state = createProjection(store);
  const idFactory = deterministicIds ? createIdGenerator : createRandomIdGenerator;

  const context = { store, state, clock, ids: idFactory() };
  const staff = new StaffService(context);
  const sessions = new SessionService(context);
  const referrals = new ReferralService(context);
  const clinicians = new ClinicianService(context);
  const devices = new DeviceService(context);
  const readModel = new ReadModel(state, clock);

  return {
    store,
    state,
    clock,
    staff,
    sessions,
    referrals,
    clinicians,
    devices,
    readModel,
    events: () => store.events(),
  };
}

export { FixedClock, SystemClock };
