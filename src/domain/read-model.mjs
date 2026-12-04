import { BUNDLE_METRICS, buildBundleSnapshot } from "./bundle.mjs";

/**
 * 只读查询模型：换一台一体机、换一批居民数据后，
 * 仅靠事件重放即可回答「依据、成套程度、医生版本、影响面、下一步动作」。
 */
export class ReadModel {
  constructor(state, clock) {
    this.state = state;
    this.clock = clock;
  }

  /** 观测的人员与设备依据：谁、哪台机/探头、观察点上的校准与耗材、替代链。 */
  observationEvidence(observationId) {
    const observation = this.state.observations.get(observationId);
    if (!observation) return null;
    const session = this.state.sessions.get(observation.sessionId);
    const device = this.state.devices.get(observation.deviceId);
    const calibration = device?.calibrations.find((item) => item.calibrationId === observation.calibrationId);
    const lot = device?.consumableLots.find((item) => item.consumableLotId === observation.consumableLotId);
    return {
      observationId,
      metric: observation.metric,
      value: observation.value,
      unit: observation.unit,
      observedAt: observation.observedAt,
      receivedAt: observation.receivedAt,
      status: observation.status,
      invalidReason: observation.invalidReason,
      person: {
        residentId: session?.identity?.residentId ?? null,
        sessionId: observation.sessionId,
        sessionMode: session?.mode ?? null,
        identityConfirmedAt: session?.identity?.confirmedAt ?? null,
        archivedAt: observation.archivedAt,
      },
      deviceBasis: {
        deviceId: observation.deviceId,
        deviceKind: device?.kind ?? null,
        deviceEpoch: observation.deviceEpoch,
        probeId: observation.probeId,
        calibration: calibration
          ? {
              calibrationId: calibration.calibrationId,
              status: calibration.status,
              voidedAt: calibration.voidedAt,
              voidReason: calibration.voidReason,
            }
          : null,
        consumableLot: lot ? { consumableLotId: lot.consumableLotId, lotNumber: lot.lotNumber, recalledAt: lot.recalledAt } : null,
        contractVersion: observation.contractVersion,
      },
      retestChain: {
        supersedes: observation.supersedes,
        supersedeReason: observation.supersedeReason,
        supersededBy: observation.supersededBy,
        planId: observation.planId,
      },
      calibrationVoid: observation.affectedByCalibrationVoid,
    };
  }

  /** 会话详情：身份边界、连接边界、观察清单与当前成套程度。 */
  sessionDetail(sessionId) {
    const session = this.state.sessions.get(sessionId);
    if (!session) return null;
    const observations = session.observationIds.map((id) => {
      const observation = this.state.observations.get(id);
      return {
        observationId: id,
        metric: observation.metric,
        status: observation.status,
        observedAt: observation.observedAt,
        deviceId: observation.deviceId,
        calibrationId: observation.calibrationId,
        consumableLotId: observation.consumableLotId,
      };
    });
    return {
      sessionId,
      stationId: session.stationId,
      mode: session.mode,
      residentId: session.identity?.residentId ?? null,
      openedAt: session.openedAt,
      closedAt: session.closedAt,
      closeReason: session.closeReason,
      activeConnection: session.activeConnection,
      connections: session.connectionIds,
      observations,
      completeness: this.#completeness(observations.map((item) => item.observationId)),
    };
  }

  /** 转诊详情：版本时间线、医生正在看的版本、当前快照、缺项与待办。 */
  referralDetail(referralId) {
    const referral = this.state.referrals.get(referralId);
    if (!referral) return null;
    const currentSnapshot = buildBundleSnapshot(this.state, referral, {
      scope: "full",
      now: this.clock.now(),
    });
    const lastReview = referral.reviews.at(-1) ?? null;
    return {
      referralId,
      residentId: referral.residentId,
      rootSessionId: referral.sessionId,
      status: referral.status,
      reason: referral.reason,
      openedAt: referral.openedAt,
      versions: referral.versions.map((version) => ({
        version: version.version,
        scope: version.scope,
        publishedAt: version.publishedAt,
        includedMetrics: version.snapshot.items.map((item) => item.metric),
        missing: version.snapshot.missing,
        window: version.snapshot.window,
        completeness: version.snapshot.completeness,
      })),
      reviews: referral.reviews.map((review) => ({
        reviewId: review.reviewId,
        version: review.version,
        clinicianId: review.clinicianId,
        decision: review.decision,
        note: review.note,
        requestedActions: review.requestedActions,
        requestedAt: review.requestedAt,
      })),
      clinicianViewingVersion: lastReview ? { version: lastReview.version, reviewId: lastReview.reviewId } : null,
      retestPlans: referral.retestPlans,
      currentSnapshot,
    };
  }

  /**
   * 校准失效影响面：只定位引用该校准的观察与未完成转诊，
   * 同机其他居民的历史不受影响（不冻结、不改写）。
   */
  calibrationImpact(deviceId, calibrationId) {
    const affectedObservations = [...this.state.observations.values()].filter(
      (item) => item.deviceId === deviceId && item.calibrationId === calibrationId,
    );
    const affectedResidentIds = new Set(
      affectedObservations.map((item) => item.residentId).filter((residentId) => residentId !== null),
    );
    const openReferrals = [...this.state.referrals.values()].filter(
      (referral) => referral.status === "open" && affectedResidentIds.has(referral.residentId),
    );
    return {
      deviceId,
      calibrationId,
      affectedObservationIds: affectedObservations.map((item) => item.observationId),
      affectedResidentIds: [...affectedResidentIds],
      affectedOpenReferralIds: openReferrals.map((referral) => referral.referralId),
      unaffectedResidentsOnDevice: this.#otherResidentsOnDevice(deviceId, affectedResidentIds),
    };
  }

  /** 站点视角的下一步可办理动作。 */
  stationNextActions(stationId) {
    const pointer = this.state.stationPointers.get(stationId);
    const actions = [];
    if (!pointer || pointer.activeSessionId === null) {
      actions.push({ action: "open_session", reason: "站点空闲，可开始匿名初筛或实名测量" });
      return { stationId, activeSessionId: null, actions };
    }
    const sessionId = pointer.activeSessionId;
    const session = this.state.sessions.get(sessionId);
    if (session.mode === "anonymous") {
      actions.push({ action: "confirm_identity", sessionId, reason: "匿名初筛需补全身份后才能晋升实名档案/转诊" });
    }
    if (session.activeConnection === null) {
      actions.push({ action: "open_connection", sessionId, reason: "会话无活动设备连接" });
    } else {
      actions.push({
        action: "record_observation_or_close_connection",
        sessionId,
        connectionId: session.activeConnection.connectionId,
        reason: "连接进行中，可记录观察或结束连接",
      });
    }
    const unarchived = session.observationIds.filter((id) => this.state.observations.get(id)?.archivedAt === null);
    if (session.identity && unarchived.length > 0) {
      actions.push({ action: "archive_health_record", sessionId, count: unarchived.length });
    }
    actions.push({ action: "close_session", sessionId, reason: "完成测量后关闭会话释放站点" });
    return { stationId, activeSessionId: sessionId, actions };
  }

  /** 转诊视角的下一步动作：补测、再发版、关闭。 */
  referralNextActions(referralId) {
    const referral = this.state.referrals.get(referralId);
    if (!referral) return null;
    const actions = [];
    const pendingPlans = referral.retestPlans.filter((plan) => plan.status === "planned");
    for (const plan of pendingPlans) {
      actions.push({ action: "perform_retest", planId: plan.planId, metric: plan.metric, reason: plan.reason });
    }
    const snapshot = buildBundleSnapshot(this.state, referral, { scope: "full", now: this.clock.now() });
    if (snapshot.missing.length > 0) {
      actions.push({
        action: "complete_missing_metrics",
        missing: snapshot.missing,
        reason: "常规项目仍有缺项",
      });
    }
    const lastVersion = referral.versions.at(-1);
    if (snapshot.items.length > 0 && (!lastVersion || this.#newerThanVersion(referral, snapshot))) {
      actions.push({ action: "publish_new_version", reason: "存在已发布版本之后的新观察，可发布新版资料" });
    }
    if (referral.status === "open" && pendingPlans.length === 0 && snapshot.missing.length === 0) {
      actions.push({ action: "close_referral", reason: "缺项与待办重测均已清零" });
    }
    return { referralId, status: referral.status, clinicianViewingVersion: referral.reviews.at(-1)?.version ?? null, actions };
  }

  /** 消息受理台账：验证幂等与拒绝原因。 */
  messageLedger() {
    return {
      uniqueMessages: [...this.state.messageLedger.entries()].map(([messageId, fact]) => ({ messageId, ...fact })),
      envelopes: [...this.state.envelopes.entries()].map(([envelopeId, record]) => ({ envelopeId, ...record })),
    };
  }

  /** 某居民的健康档案视图：只有已晋升（archivedAt 非空）的观察才进入。 */
  healthRecord(residentId) {
    const archived = [...this.state.observations.values()].filter(
      (item) => item.residentId === residentId && item.archivedAt !== null,
    );
    return {
      residentId,
      archivedObservations: archived.map((item) => ({
        observationId: item.observationId,
        metric: item.metric,
        value: item.value,
        unit: item.unit,
        observedAt: item.observedAt,
        archivedAt: item.archivedAt,
        deviceId: item.deviceId,
      })),
      unarchivedCount: [...this.state.observations.values()].filter(
        (item) => item.residentId === residentId && item.archivedAt === null,
      ).length,
    };
  }

  #completeness(observationIds) {
    const metrics = new Set(
      observationIds
        .map((id) => this.state.observations.get(id))
        .filter((item) => item && item.status === "valid" && item.supersededBy === null)
        .map((item) => item.metric),
    );
    const present = BUNDLE_METRICS.filter((metric) => metrics.has(metric));
    return {
      expected: BUNDLE_METRICS.length,
      measured: present.length,
      measuredMetrics: present,
      missingMetrics: BUNDLE_METRICS.filter((metric) => !metrics.has(metric)),
      ratio: present.length / BUNDLE_METRICS.length,
    };
  }

  #newerThanVersion(referral, snapshot) {
    const publishedIds = new Set(
      referral.versions.flatMap((version) => version.snapshot.items.map((item) => item.observationId)),
    );
    return snapshot.items.some((item) => !publishedIds.has(item.observationId));
  }

  #otherResidentsOnDevice(deviceId, affectedResidentIds) {
    const residents = new Set();
    for (const observation of this.state.observations.values()) {
      if (observation.deviceId === deviceId && observation.residentId && !affectedResidentIds.has(observation.residentId)) {
        residents.add(observation.residentId);
      }
    }
    return [...residents];
  }
}
