import crypto from 'node:crypto';

export interface CourseCompletionCriteria {
  minExamsPerSubject: number;
  minAveragePercentage: number;
  minPassRate: number;
}

export const DEFAULT_COURSE_COMPLETION_CRITERIA: CourseCompletionCriteria = {
  minExamsPerSubject: 2,
  minAveragePercentage: 60,
  minPassRate: 100,
};

export interface BadgeThresholdConfig {
  bronzeMinPercentage?: number;
  silverMinPercentage?: number;
  goldMinPercentage?: number;
  testBadges?: Array<{
    id: string;
    name: string;
    minPercentage: number;
    description?: string;
    iconName?: string;
  }>;
  overallBadges?: Array<{
    id: string;
    name: string;
    criteriaType: string;
    thresholdValue: number;
    description?: string;
    iconName?: string;
  }>;
  courseCompletionCriteria?: Partial<CourseCompletionCriteria>;
}

export interface EvaluatedBadge {
  dedupeKey: string;
  badgeCode: string;
  badgeName: string;
  tier: 'Bronze' | 'Silver' | 'Gold' | 'Diamond';
  category: 'Exam Excellence' | 'Chapter Completion' | 'Subject Mastery' | 'Consistent Performance';
  description: string;
  examId: string | null;
  subjectId: string | null;
  percentage: number | null;
  awardedAt: string;
}

export interface SubjectCompletionProgress {
  subjectId: string;
  subjectName: string;
  completedExams: number;
  requiredExams: number;
  passedExams: number;
  averagePercentage: number;
  passRate: number;
  eligibleForCertificate: boolean;
  certificateIssued: boolean;
  certificateCode?: string;
  issuedAt?: string;
  remainingRequirements: string[];
}

export interface IssuedCertificateRecord {
  id: string;
  certificateCode: string;
  studentId: string;
  subjectId: string;
  subjectName?: string;
  classId?: string | null;
  completedExamsCount: number;
  averagePercentage: number;
  criteriaSnapshot: CourseCompletionCriteria;
  issuedAt: string;
}

export function normalizeCourseCriteria(
  raw?: Partial<CourseCompletionCriteria> | null
): CourseCompletionCriteria {
  return {
    minExamsPerSubject: Math.max(2, Number(raw?.minExamsPerSubject ?? 2) || 2),
    minAveragePercentage: Math.min(100, Math.max(1, Number(raw?.minAveragePercentage ?? 60) || 60)),
    minPassRate: Math.min(100, Math.max(1, Number(raw?.minPassRate ?? 100) || 100)),
  };
}

export function resolveTierForPercentage(
  percentage: number,
  config?: BadgeThresholdConfig
): 'Bronze' | 'Silver' | 'Gold' | null {
  const goldMin = Number(config?.goldMinPercentage ?? 90);
  const silverMin = Number(config?.silverMinPercentage ?? 75);
  const bronzeMin = Number(config?.bronzeMinPercentage ?? 60);

  if (percentage >= goldMin) return 'Gold';
  if (percentage >= silverMin) return 'Silver';
  if (percentage >= bronzeMin) return 'Bronze';
  return null;
}

export function evaluateStudentHonors(params: {
  studentId: string;
  classId?: string | null;
  submissions: Array<{
    id: string;
    examId: string;
    examTitle?: string;
    subjectId?: string;
    chapterName?: string;
    percentage: number;
    passed: boolean;
    evaluationStatus?: string;
    submittedAt?: string;
    rescheduled?: boolean;
    deleted?: boolean;
  }>;
  examsById: Map<string, { id: string; title: string; subjectId: string; chapterName?: string; chapterNumber?: string }>;
  subjectsById: Map<string, { id: string; name: string }>;
  existingCertificates: IssuedCertificateRecord[];
  config?: BadgeThresholdConfig;
}): {
  earnedBadges: EvaluatedBadge[];
  inProgressAchievements: Array<{
    code: string;
    name: string;
    category: string;
    description: string;
    progressLabel: string;
    progressPercentage: number;
  }>;
  subjectCompletion: SubjectCompletionProgress[];
  newlyEligibleCertificates: IssuedCertificateRecord[];
  issuedCertificates: IssuedCertificateRecord[];
  hasQualifyingActivity: boolean;
} {
  const criteria = normalizeCourseCriteria(params.config?.courseCompletionCriteria);
  const validSubs = (params.submissions || []).filter(
    (s) => !s.rescheduled && !s.deleted && s.evaluationStatus !== 'pending'
  );

  if (validSubs.length === 0) {
    return {
      earnedBadges: [],
      inProgressAchievements: [
        {
          code: 'TIER-BRONZE',
          name: 'Bronze Achievement (60–74%)',
          category: 'Exam Excellence',
          description: 'Score 60%+ on a published examination to earn your first Bronze badge.',
          progressLabel: '0 qualifying exams completed',
          progressPercentage: 0,
        },
        {
          code: 'TIER-SILVER',
          name: 'Silver Achievement (75–89%)',
          category: 'Exam Excellence',
          description: 'Score 75%+ on a published examination.',
          progressLabel: '0 qualifying exams completed',
          progressPercentage: 0,
        },
        {
          code: 'TIER-GOLD',
          name: 'Gold Achievement (90–100%)',
          category: 'Exam Excellence',
          description: 'Score 90%+ on a published examination.',
          progressLabel: '0 qualifying exams completed',
          progressPercentage: 0,
        },
        {
          code: 'CONSISTENT-3',
          name: 'Consistent Scholar (3 Passed Exams)',
          category: 'Consistent Performance',
          description: 'Pass at least 3 examinations.',
          progressLabel: '0 / 3 passed exams',
          progressPercentage: 0,
        },
      ],
      subjectCompletion: [],
      newlyEligibleCertificates: [],
      issuedCertificates: params.existingCertificates,
      hasQualifyingActivity: false,
    };
  }

  const badgeMap = new Map<string, EvaluatedBadge>();
  const subjectStats = new Map<
    string,
    { totalPct: number; count: number; passedCount: number; latestAt: string }
  >();

  let totalPassed = 0;

  for (const sub of validSubs) {
    const exam = params.examsById.get(sub.examId);
    const subjectId = sub.subjectId || exam?.subjectId || '';
    const subjectName = params.subjectsById.get(subjectId)?.name || 'Subject';
    const pct = Math.round(Number(sub.percentage || 0) * 100) / 100;
    const awardedAt = sub.submittedAt || new Date().toISOString();

    if (sub.passed) totalPassed += 1;

    if (subjectId) {
      const prev = subjectStats.get(subjectId) || {
        totalPct: 0,
        count: 0,
        passedCount: 0,
        latestAt: awardedAt,
      };
      prev.totalPct += pct;
      prev.count += 1;
      if (sub.passed) prev.passedCount += 1;
      if (awardedAt > prev.latestAt) prev.latestAt = awardedAt;
      subjectStats.set(subjectId, prev);
    }

    // 1. Score-tier badge (Bronze / Silver / Gold)
    const tier = resolveTierForPercentage(pct, params.config);
    if (tier) {
      const key = `tier:${tier}:${sub.examId}`;
      badgeMap.set(key, {
        dedupeKey: key,
        badgeCode: `NRES-${tier.toUpperCase()}-${sub.examId.slice(-6)}`,
        badgeName: `${tier} Scholar — ${exam?.title || sub.examTitle || subjectName}`,
        tier,
        category: 'Exam Excellence',
        description: `Verified ${pct}% score on ${exam?.title || sub.examTitle || subjectName}.`,
        examId: sub.examId,
        subjectId: subjectId || null,
        percentage: pct,
        awardedAt,
      });
    }

    // 2. Chapter Completion badge (when chapter exam passed)
    const chapterLabel = exam?.chapterName || sub.chapterName;
    if (sub.passed && chapterLabel) {
      const chKey = `chapter:${sub.examId}`;
      badgeMap.set(chKey, {
        dedupeKey: chKey,
        badgeCode: `NRES-CHAP-${sub.examId.slice(-6)}`,
        badgeName: `Chapter Completed: ${chapterLabel}`,
        tier: pct >= 90 ? 'Gold' : pct >= 75 ? 'Silver' : 'Bronze',
        category: 'Chapter Completion',
        description: `Passed chapter assessment "${chapterLabel}" (${subjectName}) with ${pct}%.`,
        examId: sub.examId,
        subjectId: subjectId || null,
        percentage: pct,
        awardedAt,
      });
    }
  }

  // 3. Consistent Performance badge (>= 3 passed exams)
  if (totalPassed >= 3) {
    badgeMap.set('consistent:3', {
      dedupeKey: 'consistent:3',
      badgeCode: 'NRES-CONSISTENT-3',
      badgeName: 'Consistent Academic Performer',
      tier: 'Silver',
      category: 'Consistent Performance',
      description: `Successfully passed ${totalPassed} verified examinations.`,
      examId: null,
      subjectId: null,
      percentage: null,
      awardedAt: validSubs[validSubs.length - 1]?.submittedAt || new Date().toISOString(),
    });
  }

  // 4. Subject Mastery & Completion Certificates
  const existingCertBySubject = new Map(params.existingCertificates.map((c) => [c.subjectId, c]));
  const subjectCompletion: SubjectCompletionProgress[] = [];
  const newlyEligibleCertificates: IssuedCertificateRecord[] = [];

  for (const [subjectId, stats] of subjectStats.entries()) {
    const subjectName = params.subjectsById.get(subjectId)?.name || subjectId;
    const avgPct = Math.round((stats.totalPct / stats.count) * 100) / 100;
    const passRate = Math.round((stats.passedCount / stats.count) * 10000) / 100;

    if (stats.count >= 2 && avgPct >= 80) {
      const mKey = `mastery:${subjectId}`;
      badgeMap.set(mKey, {
        dedupeKey: mKey,
        badgeCode: `NRES-MASTERY-${subjectId.toUpperCase().slice(0, 8)}`,
        badgeName: `${subjectName} Subject Mastery`,
        tier: avgPct >= 90 ? 'Gold' : 'Silver',
        category: 'Subject Mastery',
        description: `Maintained ${avgPct}% average across ${stats.count} assessments in ${subjectName}.`,
        examId: null,
        subjectId,
        percentage: avgPct,
        awardedAt: stats.latestAt,
      });
    }

    const remainingRequirements: string[] = [];
    if (stats.count < criteria.minExamsPerSubject) {
      remainingRequirements.push(
        `Complete ${criteria.minExamsPerSubject - stats.count} more exam(s) in ${subjectName} (${stats.count}/${criteria.minExamsPerSubject})`
      );
    }
    if (avgPct < criteria.minAveragePercentage) {
      remainingRequirements.push(
        `Reach ${criteria.minAveragePercentage}% subject average (currently ${avgPct}%)`
      );
    }
    if (passRate < criteria.minPassRate) {
      remainingRequirements.push(
        `Achieve ${criteria.minPassRate}% pass rate across subject exams (currently ${passRate}%)`
      );
    }

    const eligible = remainingRequirements.length === 0;
    const existingCert = existingCertBySubject.get(subjectId);

    let issuedCert = existingCert;
    if (eligible && !existingCert) {
      const certCode = `NRES-CERT-${new Date().getFullYear()}-${subjectId
        .replace(/[^a-zA-Z0-9]/g, '')
        .toUpperCase()
        .slice(0, 6)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      issuedCert = {
        id: `cert-${crypto.randomUUID()}`,
        certificateCode: certCode,
        studentId: params.studentId,
        subjectId,
        subjectName,
        classId: params.classId ?? null,
        completedExamsCount: stats.count,
        averagePercentage: avgPct,
        criteriaSnapshot: criteria,
        issuedAt: new Date().toISOString(),
      };
      newlyEligibleCertificates.push(issuedCert);
    }

    subjectCompletion.push({
      subjectId,
      subjectName,
      completedExams: stats.count,
      requiredExams: criteria.minExamsPerSubject,
      passedExams: stats.passedCount,
      averagePercentage: avgPct,
      passRate,
      eligibleForCertificate: eligible || Boolean(issuedCert),
      certificateIssued: Boolean(issuedCert),
      certificateCode: issuedCert?.certificateCode,
      issuedAt: issuedCert?.issuedAt,
      remainingRequirements: issuedCert ? [] : remainingRequirements,
    });
  }

  const earnedBadges = Array.from(badgeMap.values());
  const inProgressAchievements: Array<{
    code: string;
    name: string;
    category: string;
    description: string;
    progressLabel: string;
    progressPercentage: number;
  }> = [];

  if (!earnedBadges.some((b) => b.tier === 'Gold')) {
    inProgressAchievements.push({
      code: 'TIER-GOLD',
      name: 'Gold Achievement (90–100%)',
      category: 'Exam Excellence',
      description: 'Score 90%+ on any published examination.',
      progressLabel: 'Not yet earned',
      progressPercentage: 0,
    });
  }
  if (totalPassed < 3) {
    inProgressAchievements.push({
      code: 'CONSISTENT-3',
      name: 'Consistent Scholar (3 Passed Exams)',
      category: 'Consistent Performance',
      description: 'Pass at least 3 verified examinations.',
      progressLabel: `${totalPassed} / 3 passed exams`,
      progressPercentage: Math.round((totalPassed / 3) * 100),
    });
  }

  const allIssuedCertificates = [
    ...params.existingCertificates.map((c) => ({
      ...c,
      subjectName: c.subjectName || params.subjectsById.get(c.subjectId)?.name || c.subjectId,
    })),
    ...newlyEligibleCertificates,
  ];

  return {
    earnedBadges,
    inProgressAchievements,
    subjectCompletion,
    newlyEligibleCertificates,
    issuedCertificates: allIssuedCertificates,
    hasQualifyingActivity: true,
  };
}
