import { requireCondition } from "../domain/errors.mjs";
import { ServiceBase } from "./service-base.mjs";

/**
 * 医生复核入口：医生始终针对某一已发布资料版本给出动作。
 * 后续补测发布新版本后，旧版本快照与这条复核仍然互相指向，
 * 不会因为资料补齐而失去对应关系。
 */
export class ClinicianService extends ServiceBase {
  review({ referralId, clinicianId, version, decision, note = "", requestedMetrics = [] }) {
    const referral = this.getOpenReferral(referralId);
    const published = referral.versions.find((item) => item.version === version && item.scope === "full");
    requireCondition(Boolean(published), "VERSION_NOT_FOUND", `医生复核需要已发布的完整资料版本：v${version}`, {
      referralId,
      version,
    });
    const allowed = new Set(["accept", "request_retest", "reject", "urgent_followup"]);
    requireCondition(allowed.has(decision), "DECISION_INVALID", `未知复核结论：${decision}`, { decision });
    const reviewId = this.ids("rev");
    const requestedActions = [];

    for (const metric of requestedMetrics) {
      const planId = this.ids("plan");
      requestedActions.push({ metric, planId });
      this.emit("RetestPlanned", {
        referralId,
        planId,
        metric,
        reason: `clinician_review:${reviewId}`,
        by: clinicianId,
        dueBy: null,
        at: this.now(),
      });
    }

    this.emit("ClinicianReviewed", {
      referralId,
      reviewId,
      clinicianId,
      version,
      decision,
      note,
      requestedActions,
      at: this.now(),
    });
    return { reviewId, requestedActions };
  }
}
