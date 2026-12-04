import { requireCondition } from "../domain/errors.mjs";
import { ServiceBase } from "./service-base.mjs";
import { assertBundlePublishable, buildBundleSnapshot } from "../domain/bundle.mjs";

/**
 * 转诊办理入口（站点人员侧）：发起转诊、发布资料版本、补测闭环、关闭转诊。
 *
 * 版本纪律：每次发布生成不可变快照版本；医生动作绑定具体版本号，
 * 后续补测发布新版本，旧版本与医生复核要求的对应关系不会被改写。
 */
export class ReferralService extends ServiceBase {
  openReferral({ sessionId, reason, by }) {
    const session = this.getSession(sessionId);
    requireCondition(Boolean(session.identity), "IDENTITY_INCOMPLETE", "匿名初筛不能直接发起转诊，请先补全身份", {
      sessionId,
    });
    const referralId = this.ids("ref");
    this.emit("ReferralOpened", {
      referralId,
      sessionId,
      residentId: session.identity.residentId,
      reason,
      by,
      at: this.now(),
    });
    return referralId;
  }

  /**
   * 发布资料版本。
   * scope=emergency：先发足以支持紧急联系的部分资料，常规项目继续补齐；
   * scope=full：完整资料。两个系列各自递增版本号，互不覆盖。
   */
  publishVersion({ referralId, scope = "full", by }) {
    const referral = this.getOpenReferral(referralId);
    const snapshot = buildBundleSnapshot(this.state, referral, { scope, now: this.now() });
    assertBundlePublishable(snapshot, scope);
    const series = referral.versions.filter((item) => item.scope === scope);
    const version = series.length + 1;
    this.#annotateWindow(snapshot);
    this.emit("ReferralVersionPublished", {
      referralId,
      version,
      scope,
      by,
      at: this.now(),
      basis: this.#basis(referral),
      snapshot,
    });
    return { version, snapshot };
  }

  /** 登记一条重测计划（也可由医生复核要求自动产生，见 clinician-service）。 */
  planRetest({ referralId, metric, reason, by, dueBy = null }) {
    this.getOpenReferral(referralId);
    const planId = this.ids("plan");
    this.emit("RetestPlanned", {
      referralId,
      planId,
      metric,
      reason,
      by,
      dueBy,
      at: this.now(),
    });
    return planId;
  }

  /** 重测观察落库后回填计划，形成「要求 -> 重测 -> 新版资料」的闭环。 */
  fulfillRetestPlan({ referralId, planId, observationId }) {
    const referral = this.getOpenReferral(referralId);
    const plan = referral.retestPlans.find((item) => item.planId === planId);
    requireCondition(Boolean(plan), "PLAN_NOT_FOUND", `未知重测计划：${planId}`, { planId });
    requireCondition(plan.status === "planned", "PLAN_NOT_OPEN", "重测计划不在待办状态", {
      planId,
      status: plan.status,
    });
    const observation = this.state.observations.get(observationId);
    requireCondition(Boolean(observation), "OBSERVATION_NOT_FOUND", `未知观察：${observationId}`, { observationId });
    requireCondition(observation.metric === plan.metric, "PLAN_METRIC_MISMATCH", "观察指标与重测计划不一致", {
      planMetric: plan.metric,
      observationMetric: observation.metric,
    });
    this.emit("RetestPlanFulfilled", {
      referralId,
      planId,
      observationId,
      at: this.now(),
    });
  }

  cancelRetestPlan({ referralId, planId, reason, by }) {
    const referral = this.getOpenReferral(referralId);
    const plan = referral.retestPlans.find((item) => item.planId === planId);
    requireCondition(Boolean(plan), "PLAN_NOT_FOUND", `未知重测计划：${planId}`, { planId });
    requireCondition(plan.status === "planned", "PLAN_NOT_OPEN", "重测计划不在待办状态", { planId });
    this.emit("RetestPlanCancelled", { referralId, planId, reason, by, at: this.now() });
  }

  closeReferral({ referralId, reason, by, acceptIncomplete = false }) {
    const referral = this.getOpenReferral(referralId);
    const pendingPlans = referral.retestPlans.filter((plan) => plan.status === "planned");
    requireCondition(pendingPlans.length === 0, "PENDING_RETESTS", "还有待办重测，不能关闭转诊", {
      planIds: pendingPlans.map((plan) => plan.planId),
    });
    const snapshot = buildBundleSnapshot(this.state, referral, { scope: "full", now: this.now() });
    requireCondition(
      snapshot.missing.length === 0 || acceptIncomplete,
      "INCOMPLETE_BUNDLE",
      "资料仍有缺项，确认放弃补齐需显式 acceptIncomplete 并说明原因",
      { missing: snapshot.missing.map((item) => `${item.metric}:${item.reason}`) },
    );
    this.emit("ReferralClosed", { referralId, reason, by, at: this.now() });
  }

  #basis(referral) {
    // 版本依据：本居民所有已发布版本号，证明新版本不会覆盖旧版本。
    return {
      priorVersions: referral.versions.map((item) => ({ version: item.version, scope: item.scope })),
      reviewCount: referral.reviews.length,
    };
  }

  #annotateWindow(snapshot) {
    if (!snapshot.window.earliestAt) return;
    const earliest = Date.parse(snapshot.window.earliestAt);
    for (const item of snapshot.items) {
      item.withinCompareWindow = Date.parse(item.observedAt) - earliest <= snapshot.window.maxSpanMs;
    }
  }
}
