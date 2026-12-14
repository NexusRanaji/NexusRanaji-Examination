import React, { useState } from 'react';
import {
  Award,
  Medal,
  Star,
  Trophy,
  ShieldCheck,
  CheckCircle2,
  Lock,
  BookOpen,
  Download,
  FileCheck2,
  TrendingUp,
} from 'lucide-react';
import { jsPDF } from 'jspdf';

export interface HonorsPayload {
  earnedBadges: Array<{
    dedupeKey: string;
    badgeCode: string;
    badgeName: string;
    tier: 'Bronze' | 'Silver' | 'Gold' | 'Diamond';
    category: string;
    description: string;
    percentage: number | null;
    awardedAt: string;
  }>;
  inProgressAchievements: Array<{
    code: string;
    name: string;
    category: string;
    description: string;
    progressLabel: string;
    progressPercentage: number;
  }>;
  subjectCompletion: Array<{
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
  }>;
  issuedCertificates: Array<{
    id: string;
    certificateCode: string;
    subjectId: string;
    subjectName?: string;
    completedExamsCount: number;
    averagePercentage: number;
    issuedAt: string;
  }>;
  criteria?: {
    minExamsPerSubject: number;
    minAveragePercentage: number;
    minPassRate: number;
  };
  hasQualifyingActivity: boolean;
}

interface AcademicBadgesSectionProps {
  studentProfile: any;
  currentUser?: any;
  scholarTier: { title: string; badge: string; points: number };
  testBadges?: any[];
  overallBadges?: any[];
  honors?: HonorsPayload | null;
  readOnly?: boolean;
}

export const AcademicBadgesSection: React.FC<AcademicBadgesSectionProps> = ({
  studentProfile,
  currentUser,
  honors,
}) => {
  const [activeTab, setActiveTab] = useState<'earned' | 'progress' | 'subjects' | 'certificates'>('earned');

  const earnedBadges = honors?.earnedBadges || [];
  const inProgress = honors?.inProgressAchievements || [];
  const subjectCompletion = honors?.subjectCompletion || [];
  const issuedCertificates = honors?.issuedCertificates || [];
  const studentName = currentUser?.name || studentProfile?.name || 'Student';
  const studentRoll = currentUser?.rollNo || studentProfile?.rollNo || 'N/A';

  const getTierStyle = (tier: string) => {
    switch (tier) {
      case 'Gold':
      case 'Diamond':
        return 'from-amber-500/20 to-yellow-500/10 border-amber-500/40 text-amber-700 dark:text-amber-300';
      case 'Silver':
        return 'from-slate-400/20 to-slate-500/10 border-slate-400/40 text-slate-700 dark:text-slate-200';
      default:
        return 'from-orange-500/20 to-amber-700/10 border-orange-500/40 text-orange-700 dark:text-orange-300';
    }
  };

  const handleDownloadCertificate = (cert: HonorsPayload['issuedCertificates'][number]) => {
    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
    doc.setFillColor(248, 250, 252);
    doc.rect(0, 0, 297, 210, 'F');
    doc.setDrawColor(180, 140, 40);
    doc.setLineWidth(2);
    doc.rect(12, 12, 273, 186);

    doc.setFont('times', 'bold');
    doc.setFontSize(22);
    doc.setTextColor(30, 27, 75);
    doc.text('NEXUS RANAJI ENGLISH SCHOOL', 148.5, 42, { align: 'center' });

    doc.setFontSize(14);
    doc.setTextColor(180, 130, 20);
    doc.text('OFFICIAL SUBJECT COMPLETION CERTIFICATE', 148.5, 56, { align: 'center' });

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(12);
    doc.setTextColor(51, 65, 85);
    doc.text('This certifies that', 148.5, 78, { align: 'center' });

    doc.setFont('times', 'bold');
    doc.setFontSize(22);
    doc.setTextColor(15, 23, 42);
    doc.text(studentName, 148.5, 92, { align: 'center' });

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(11);
    doc.text(
      `Roll No: ${studentRoll} has fulfilled all course-completion requirements for ${cert.subjectName || cert.subjectId}`,
      148.5,
      110,
      { align: 'center' }
    );
    doc.text(
      `Verified Assessments Completed: ${cert.completedExamsCount} | Average Score: ${cert.averagePercentage}%`,
      148.5,
      122,
      { align: 'center' }
    );
    doc.setFontSize(9);
    doc.text(`Certificate Code: ${cert.certificateCode}`, 30, 175);
    doc.text(`Issued: ${new Date(cert.issuedAt).toLocaleDateString()}`, 267, 175, { align: 'right' });

    doc.save(`Nexus_Ranaji_Certificate_${cert.certificateCode}.pdf`);
  };

  return (
    <div className="space-y-6">
      {/* Navigation Tabs */}
      <div className="flex flex-wrap gap-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-2 rounded-2xl shadow-xs">
        {[
          { id: 'earned', label: `Earned Badges (${earnedBadges.length})`, icon: Trophy },
          { id: 'progress', label: `In-Progress (${inProgress.length})`, icon: TrendingUp },
          { id: 'subjects', label: `Subject Completion (${subjectCompletion.length})`, icon: BookOpen },
          { id: 'certificates', label: `Official Certificates (${issuedCertificates.length})`, icon: FileCheck2 },
        ].map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id as any)}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
                active
                  ? 'bg-amber-500 text-slate-950 shadow-xs'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* 1. Earned Badges */}
      {activeTab === 'earned' && (
        <div className="space-y-4">
          {earnedBadges.length === 0 ? (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-8 text-center space-y-2">
              <Award className="w-10 h-10 text-slate-400 mx-auto" />
              <h3 className="font-bold text-slate-900 dark:text-slate-100 text-sm">
                No Badges Earned Yet
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Badges are awarded automatically after verified examination results (Bronze 60–74%, Silver 75–89%, Gold 90–100%, Chapter Completion, and Subject Mastery).
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {earnedBadges.map((badge) => (
                <div
                  key={badge.dedupeKey}
                  className={`p-4 rounded-2xl border bg-gradient-to-br ${getTierStyle(badge.tier)} space-y-2 shadow-xs`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-mono uppercase px-2 py-0.5 rounded-full bg-white/70 dark:bg-slate-900/70 font-bold">
                      {badge.tier} &bull; {badge.category}
                    </span>
                    <Medal className="w-4 h-4 shrink-0" />
                  </div>
                  <h4 className="font-bold text-sm text-slate-900 dark:text-white">{badge.badgeName}</h4>
                  <p className="text-xs opacity-90">{badge.description}</p>
                  <div className="pt-1 flex items-center justify-between text-[10px] font-mono opacity-80">
                    <span>{badge.badgeCode}</span>
                    <span>{new Date(badge.awardedAt).toLocaleDateString()}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 2. In-Progress Achievements */}
      {activeTab === 'progress' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {inProgress.length === 0 ? (
            <div className="col-span-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 text-center text-xs text-slate-500">
              All currently tracked milestone achievements have been unlocked.
            </div>
          ) : (
            inProgress.map((item) => (
              <div
                key={item.code}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-2.5"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-900 dark:text-slate-100">{item.name}</span>
                  <Star className="w-4 h-4 text-slate-400" />
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">{item.description}</p>
                <div className="w-full h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-amber-500 rounded-full transition-all"
                    style={{ width: `${Math.min(100, item.progressPercentage)}%` }}
                  />
                </div>
                <p className="text-[11px] font-mono text-slate-500">{item.progressLabel}</p>
              </div>
            ))
          )}
        </div>
      )}

      {/* 3. Subject Completion */}
      {activeTab === 'subjects' && (
        <div className="space-y-3">
          {subjectCompletion.length === 0 ? (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-8 text-center text-xs text-slate-500">
              Subject completion progress appears once you complete verified subject examinations.
            </div>
          ) : (
            subjectCompletion.map((subj) => (
              <div
                key={subj.subjectId}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 sm:p-5 space-y-2.5"
              >
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div>
                    <h4 className="font-bold text-sm text-slate-900 dark:text-slate-100">{subj.subjectName}</h4>
                    <p className="text-xs text-slate-500">
                      Completed {subj.completedExams} / {subj.requiredExams} exams &bull; Average: {subj.averagePercentage}% &bull; Pass Rate: {subj.passRate}%
                    </p>
                  </div>
                  {subj.certificateIssued ? (
                    <span className="px-2.5 py-1 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-xs font-bold flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5" /> Certificate Issued
                    </span>
                  ) : (
                    <span className="px-2.5 py-1 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-xs font-semibold flex items-center gap-1">
                      <Lock className="w-3.5 h-3.5" /> In Progress
                    </span>
                  )}
                </div>
                {subj.remainingRequirements.length > 0 && (
                  <ul className="text-xs text-amber-700 dark:text-amber-300 list-disc pl-5 space-y-0.5">
                    {subj.remainingRequirements.map((req, rIdx) => (
                      <li key={rIdx}>{req}</li>
                    ))}
                  </ul>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {/* 4. Official Completion Certificates */}
      {activeTab === 'certificates' && (
        <div className="space-y-4">
          {issuedCertificates.length === 0 ? (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-8 text-center space-y-2">
              <Lock className="w-10 h-10 text-amber-500 mx-auto" />
              <h3 className="font-bold text-slate-900 dark:text-slate-100 text-sm">
                Official Completion Certificates Locked
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-lg mx-auto">
                One official completion certificate is issued per subject only after all configured subject-completion requirements are verified by the backend (minimum {honors?.criteria?.minExamsPerSubject ?? 2} exams, {honors?.criteria?.minAveragePercentage ?? 60}% average, and {honors?.criteria?.minPassRate ?? 100}% pass rate).
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {issuedCertificates.map((cert) => (
                <div
                  key={cert.id}
                  className="bg-white dark:bg-slate-900 border-2 border-amber-500/40 rounded-2xl p-5 space-y-3 shadow-sm"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-mono font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                      <ShieldCheck className="w-4 h-4" /> VERIFIED CERTIFICATE
                    </span>
                    <span className="text-[10px] font-mono text-slate-400">{cert.certificateCode}</span>
                  </div>
                  <h4 className="font-serif font-bold text-base text-slate-900 dark:text-white">
                    {cert.subjectName || cert.subjectId} — Course Completion
                  </h4>
                  <p className="text-xs text-slate-600 dark:text-slate-300">
                    {studentName} (Roll: {studentRoll}) &bull; {cert.completedExamsCount} verified exams &bull; Average: {cert.averagePercentage}%
                  </p>
                  <div className="flex items-center justify-between pt-2 border-t border-slate-100 dark:border-slate-800">
                    <span className="text-[11px] text-slate-400">
                      Issued {new Date(cert.issuedAt).toLocaleDateString()}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleDownloadCertificate(cert)}
                      className="px-3.5 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center gap-1.5 cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" /> Download PDF
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
