import React, { useState, useEffect } from 'react';
import {
  Sparkles,
  X,
  CheckCircle2,
  HelpCircle,
  AlertCircle,
  Save,
  RefreshCw,
  Trash2,
  Upload,
  FileText,
  Clock,
  Calendar,
} from 'lucide-react';
import { Subject, SchoolClass } from '../../types';
import { apiClient } from '../../lib/apiClient';
import { formatFileSizeMb, MAX_PDF_BYTES, uploadPdfWithProgress } from '../../lib/pdfUpload';
import { MathRenderer } from '../common/MathRenderer';

interface AIQuizGeneratorModalProps {
  isOpen: boolean;
  onClose: () => void;
  subjects: Subject[];
  classes: SchoolClass[];
  onSaveQuestions: (quizData: {
    title: string;
    description: string;
    subjectId: string;
    targetClassId: string;
    chapterNumber?: string;
    chapterName?: string;
    durationMinutes: number;
    startTime: string;
    endTime: string;
    allowedAttempts: number;
    totalMarks: number;
    questions: any[];
    asDraft: boolean;
  }) => Promise<void>;
}

const QUESTION_TYPE_OPTIONS = [
  { id: 'single', label: 'MCQ (4 Options)' },
  { id: 'true_false', label: 'True / False' },
  { id: 'short', label: 'Short Answer' },
  { id: 'fill_blank', label: 'Fill in the Blank' },
];

const DURATION_OPTIONS = [10, 20, 30, 45, 60];

export const AIQuizGeneratorModal: React.FC<AIQuizGeneratorModalProps> = ({
  isOpen,
  onClose,
  subjects,
  classes,
  onSaveQuestions,
}) => {
  const [chapterNumber, setChapterNumber] = useState('1');
  const [chapterName, setChapterName] = useState('');
  const [subjectId, setSubjectId] = useState(subjects[0]?.id || '');
  const [classId, setClassId] = useState(classes[0]?.id || '');
  const [language, setLanguage] = useState('English');
  const [educationalBoard, setEducationalBoard] = useState('CBSE');
  const [difficultyLevel, setDifficultyLevel] = useState<'Easy' | 'Medium' | 'Hard'>('Medium');
  const [totalQuestions, setTotalQuestions] = useState(5);
  const [totalMarks, setTotalMarks] = useState(20);
  const [selectedTypes, setSelectedTypes] = useState<string[]>(['single', 'true_false']);
  const [durationMinutes, setDurationMinutes] = useState<number>(30);
  const [allowedAttempts, setAllowedAttempts] = useState<number>(1);

  const nowLocal = new Date(Date.now() + 5 * 60 * 1000);
  const defaultDate = nowLocal.toISOString().slice(0, 10);
  const defaultStart = nowLocal.toTimeString().slice(0, 5);
  const defaultEndDate = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);

  const [scheduledDate, setScheduledDate] = useState(defaultDate);
  const [startTimeStr, setStartTimeStr] = useState(defaultStart);
  const [windowEndDate, setWindowEndDate] = useState(defaultEndDate);
  const [windowEndTimeStr, setWindowEndTimeStr] = useState('23:59');

  const [pdfFileName, setPdfFileName] = useState<string>('');
  const [uploadedPdfFilename, setUploadedPdfFilename] = useState<string>('');
  const [pdfUploadProgress, setPdfUploadProgress] = useState<number>(0);
  const [isUploadingPdf, setIsUploadingPdf] = useState<boolean>(false);
  const [studyMaterialText, setStudyMaterialText] = useState<string>('');

  const [isGenerating, setIsGenerating] = useState(false);
  const [generatedQuiz, setGeneratedQuiz] = useState<any | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (subjects.length > 0 && (!subjectId || !subjects.some((s) => s.id === subjectId))) {
      setSubjectId(subjects[0].id);
    }
  }, [subjects, subjectId]);

  useEffect(() => {
    if (classes.length > 0 && (!classId || !classes.some((c) => c.id === classId))) {
      setClassId(classes[0].id);
    }
  }, [classes, classId]);

  if (!isOpen) return null;

  const selectedSubject = subjects.find((s) => s.id === subjectId) || subjects[0];
  const selectedClass = classes.find((c) => c.id === classId) || classes[0];

  const handleToggleType = (typeId: string) => {
    setSelectedTypes((prev) => {
      if (prev.includes(typeId)) {
        return prev.length > 1 ? prev.filter((t) => t !== typeId) : prev;
      }
      return [...prev, typeId];
    });
  };

  const handlePdfUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
      setError('Please select a valid PDF file (.pdf).');
      return;
    }
    if (file.size > MAX_PDF_BYTES) {
      setError(`PDF "${file.name}" (${formatFileSizeMb(file.size)}) exceeds the 500 MB maximum limit (524,288,000 bytes).`);
      return;
    }
    setError(null);
    setPdfFileName(file.name);
    setIsUploadingPdf(true);
    setPdfUploadProgress(0);
    try {
      const uploaded = await uploadPdfWithProgress(file, {
        visibility: 'private',
        onProgress: (pct) => setPdfUploadProgress(pct),
      });
      setUploadedPdfFilename(uploaded.filename);
    } catch (err: any) {
      setUploadedPdfFilename('');
      setError(err?.message || 'Failed to upload PDF study material.');
    } finally {
      setIsUploadingPdf(false);
    }
  };

  const handleGenerate = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!chapterName.trim()) {
      setError('Please provide a chapter or lesson name.');
      return;
    }

    setError(null);
    setIsGenerating(true);

    try {
      const res = await apiClient.post(
        '/api/ai/generate-quiz',
        {
          chapterNumber: chapterNumber.trim(),
          chapterName: chapterName.trim(),
          subject: selectedSubject?.name || 'General Science',
          classGrade: selectedClass?.name || 'Standard 10',
          language,
          educationalBoard,
          difficultyLevel,
          totalQuestions,
          totalMarks,
          questionTypes: selectedTypes,
          uploadedPdfFilename: uploadedPdfFilename || undefined,
          studyMaterialText: studyMaterialText.trim() || undefined,
        },
        { timeoutMs: 90000 }
      );

      if (!res.ok) {
        throw new Error(res.data?.error || 'AI quiz generation failed.');
      }

      setGeneratedQuiz(res.data.quiz);
    } catch (err: any) {
      console.error('Quiz Generation Error:', err);
      setError(
        err?.message ||
          'AI provider is currently unavailable. Please verify GEMINI_API_KEY or create questions manually.'
      );
    } finally {
      setIsGenerating(false);
    }
  };

  const handleEditQuestion = (idx: number, patch: Record<string, any>) => {
    setGeneratedQuiz((prev: any) => {
      if (!prev) return prev;
      const nextQ = [...prev.questions];
      nextQ[idx] = { ...nextQ[idx], ...patch };
      return { ...prev, questions: nextQ };
    });
  };

  const handleDeleteQuestion = (idx: number) => {
    setGeneratedQuiz((prev: any) => {
      if (!prev || prev.questions.length <= 1) return prev;
      return {
        ...prev,
        questions: prev.questions.filter((_: any, i: number) => i !== idx),
      };
    });
  };

  const handleSaveToDraft = async (asDraft: boolean) => {
    if (!generatedQuiz || !Array.isArray(generatedQuiz.questions)) return;
    setIsSaving(true);
    setError(null);
    try {
      const resolvedSubjectId = subjectId || selectedSubject?.id || subjects[0]?.id || 'sub-phy';
      const resolvedClassId = classId || selectedClass?.id || classes[0]?.id || 'cls-10';
      const resolvedTitle = (
        generatedQuiz.title ||
        (chapterName.trim() ? `Chapter ${chapterNumber}: ${chapterName.trim()}` : 'AI Chapter Exam')
      ).trim();

      const startIso = new Date(`${scheduledDate}T${startTimeStr || '09:00'}:00`).toISOString();
      const endIso = new Date(`${windowEndDate}T${windowEndTimeStr || '23:59'}:00`).toISOString();
      if (new Date(endIso) <= new Date(startIso)) {
        throw new Error('Availability window end time must be after the scheduled start time.');
      }

      const formattedQuestions = generatedQuiz.questions.map((q: any, idx: number) => {
        const qType = q.type || 'single';
        if (qType === 'short' || qType === 'fill_blank') {
          return {
            id: q.id || `q-gen-${Date.now()}-${idx}`,
            text: q.questionText || q.text,
            type: qType,
            options: [],
            correctAnswer: String(q.correctAnswer ?? ''),
            explanation: q.explanation || '',
            marks: Number(q.marks || q.points || 4),
            points: Number(q.marks || q.points || 4),
            difficulty: q.difficulty || difficultyLevel,
          };
        }

        const rawOpts = Array.isArray(q.options)
          ? q.options
          : qType === 'true_false'
          ? ['True', 'False']
          : ['Option A', 'Option B', 'Option C', 'Option D'];
        const formattedOptions = rawOpts.map((opt: any, oIdx: number) =>
          typeof opt === 'string' ? { id: `opt-${oIdx + 1}`, text: opt } : opt
        );
        const correctIdx =
          typeof q.correctAnswer === 'number'
            ? q.correctAnswer
            : Number(q.correctAnswerIndex ?? 0) || 0;

        return {
          id: q.id || `q-gen-${Date.now()}-${idx}`,
          text: q.questionText || q.text,
          type: qType,
          options: formattedOptions,
          correctAnswer: `opt-${correctIdx + 1}`,
          correctAnswerIndex: correctIdx,
          explanation: q.explanation || '',
          marks: Number(q.marks || q.points || 4),
          points: Number(q.marks || q.points || 4),
          difficulty: q.difficulty || difficultyLevel,
        };
      });

      const computedTotalMarks = formattedQuestions.reduce(
        (acc: number, q: any) => acc + (Number(q.marks) || 0),
        0
      );

      await onSaveQuestions({
        title: resolvedTitle,
        description:
          generatedQuiz.description ||
          `Chapter ${chapterNumber}: ${chapterName} (${selectedSubject?.name || ''})`,
        subjectId: resolvedSubjectId,
        targetClassId: resolvedClassId,
        chapterNumber: chapterNumber.trim(),
        chapterName: chapterName.trim(),
        durationMinutes,
        startTime: startIso,
        endTime: endIso,
        allowedAttempts,
        totalMarks: computedTotalMarks,
        questions: formattedQuestions,
        asDraft,
      });
      onClose();
    } catch (err: any) {
      console.error('Save generated quiz failed:', err);
      setError(err?.data?.error || err?.message || 'Failed to save generated quiz.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm overflow-y-auto">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl max-w-4xl w-full p-6 sm:p-7 space-y-5 shadow-2xl my-6 max-h-[92vh] flex flex-col">
        <div className="flex items-center justify-between pb-4 border-b border-slate-200 dark:border-slate-800 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-amber-500/20 border border-amber-500/30 text-amber-600 dark:text-amber-400 flex items-center justify-center">
              <Sparkles className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-serif font-bold text-slate-900 dark:text-slate-100 text-lg">
                AI Chapter-Wise Quiz Generator
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Upload PDF study material, configure schedule &amp; duration, preview/edit questions, and publish.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="overflow-y-auto flex-1 space-y-5 pr-1">
          {error && (
            <div className="p-3.5 bg-rose-500/10 border border-rose-500/30 rounded-xl text-xs text-rose-700 dark:text-rose-300 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleGenerate} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Class / Standard
                </label>
                <select
                  value={classId}
                  onChange={(e) => setClassId(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
                >
                  {classes.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Subject
                </label>
                <select
                  value={subjectId}
                  onChange={(e) => setSubjectId(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
                >
                  {subjects.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Chapter / Lesson No.
                </label>
                <input
                  type="text"
                  value={chapterNumber}
                  onChange={(e) => setChapterNumber(e.target.value)}
                  placeholder="e.g. 4"
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Chapter Name *
                </label>
                <input
                  type="text"
                  required
                  value={chapterName}
                  onChange={(e) => setChapterName(e.target.value)}
                  placeholder="e.g. Quadratic Equations / Light Reflection"
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Upload Chapter PDF (Study Material)
                </label>
                <label className="flex items-center gap-2 px-3 py-2 rounded-xl border border-dashed border-amber-500/50 bg-amber-500/5 hover:bg-amber-500/10 cursor-pointer text-xs text-slate-700 dark:text-slate-200">
                  <Upload className="w-4 h-4 text-amber-500 shrink-0" />
                  <span className="truncate">
                    {isUploadingPdf
                      ? `Uploading ${pdfFileName} (${pdfUploadProgress}%)...`
                      : pdfFileName
                      ? `${pdfFileName} (Ready)`
                      : 'Choose PDF file (Max 500 MB)...'}
                  </span>
                  <input type="file" accept=".pdf,application/pdf" onChange={handlePdfUpload} className="hidden" />
                </label>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Optional Pasted Chapter Notes / Excerpt
              </label>
              <textarea
                rows={2}
                value={studyMaterialText}
                onChange={(e) => setStudyMaterialText(e.target.value)}
                placeholder="Paste chapter notes if not uploading a PDF (questions will stay strictly grounded in uploaded material)..."
                className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
              />
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Questions
                </label>
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={totalQuestions}
                  onChange={(e) => setTotalQuestions(Math.max(1, Number(e.target.value) || 5))}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Total Marks
                </label>
                <input
                  type="number"
                  min={1}
                  max={200}
                  value={totalMarks}
                  onChange={(e) => setTotalMarks(Math.max(1, Number(e.target.value) || 20))}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Difficulty
                </label>
                <select
                  value={difficultyLevel}
                  onChange={(e) => setDifficultyLevel(e.target.value as any)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
                >
                  <option value="Easy">Easy</option>
                  <option value="Medium">Medium</option>
                  <option value="Hard">Hard</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Duration (Minutes)
                </label>
                <select
                  value={durationMinutes}
                  onChange={(e) => setDurationMinutes(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
                >
                  {DURATION_OPTIONS.map((d) => (
                    <option key={d} value={d}>
                      {d} Minutes
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-5 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Scheduled Date
                </label>
                <input
                  type="date"
                  value={scheduledDate}
                  onChange={(e) => setScheduledDate(e.target.value)}
                  className="w-full px-2.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Start Time
                </label>
                <input
                  type="time"
                  value={startTimeStr}
                  onChange={(e) => setStartTimeStr(e.target.value)}
                  className="w-full px-2.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Window End Date
                </label>
                <input
                  type="date"
                  value={windowEndDate}
                  onChange={(e) => setWindowEndDate(e.target.value)}
                  className="w-full px-2.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Window End Time
                </label>
                <input
                  type="time"
                  value={windowEndTimeStr}
                  onChange={(e) => setWindowEndTimeStr(e.target.value)}
                  className="w-full px-2.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Allowed Attempts
                </label>
                <select
                  value={allowedAttempts}
                  onChange={(e) => setAllowedAttempts(Number(e.target.value))}
                  className="w-full px-2.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100"
                >
                  <option value={1}>1 Attempt</option>
                  <option value={2}>2 Attempts</option>
                  <option value={3}>3 Attempts</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                Question Types
              </label>
              <div className="flex flex-wrap gap-2">
                {QUESTION_TYPE_OPTIONS.map((qt) => {
                  const active = selectedTypes.includes(qt.id);
                  return (
                    <button
                      key={qt.id}
                      type="button"
                      onClick={() => handleToggleType(qt.id)}
                      className={`px-3 py-1.5 rounded-xl text-xs font-semibold border transition-colors cursor-pointer ${
                        active
                          ? 'bg-amber-500 text-slate-950 border-amber-500'
                          : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {qt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center gap-3 pt-1">
              <button
                type="submit"
                disabled={isGenerating}
                className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-slate-950 font-bold text-xs flex items-center gap-2 shadow-md cursor-pointer disabled:opacity-60"
              >
                {isGenerating ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    Generating Questions...
                  </>
                ) : (
                  <>
                    <Sparkles className="w-4 h-4" />
                    {generatedQuiz ? 'Regenerate Questions' : 'Generate Chapter Quiz'}
                  </>
                )}
              </button>
              {pdfFileName && (
                <span className="text-[11px] text-emerald-600 dark:text-emerald-400 flex items-center gap-1 font-medium">
                  <FileText className="w-3.5 h-3.5" /> Grounded in: {pdfFileName}
                </span>
              )}
            </div>
          </form>

          {generatedQuiz && Array.isArray(generatedQuiz.questions) && (
            <div className="space-y-4 pt-4 border-t border-slate-200 dark:border-slate-800">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div>
                  <h4 className="font-bold text-sm text-slate-900 dark:text-slate-100">
                    Preview &amp; Edit Questions ({generatedQuiz.questions.length})
                  </h4>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-3">
                    <span className="flex items-center gap-1"><Clock className="w-3 h-3" /> {durationMinutes} mins</span>
                    <span className="flex items-center gap-1"><Calendar className="w-3 h-3" /> {scheduledDate} {startTimeStr}</span>
                  </p>
                </div>
              </div>

              <div className="space-y-3">
                {generatedQuiz.questions.map((q: any, idx: number) => (
                  <div
                    key={q.id || idx}
                    className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-xs font-bold text-amber-600 dark:text-amber-400">
                        Q{idx + 1} ({q.type || 'single'})
                      </span>
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          min={1}
                          value={q.marks || q.points || 4}
                          onChange={(e) =>
                            handleEditQuestion(idx, {
                              marks: Math.max(1, Number(e.target.value) || 1),
                              points: Math.max(1, Number(e.target.value) || 1),
                            })
                          }
                          className="w-16 px-2 py-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-center"
                          title="Marks"
                        />
                        <button
                          type="button"
                          onClick={() => handleDeleteQuestion(idx)}
                          className="p-1 text-rose-500 hover:bg-rose-500/10 rounded-lg cursor-pointer"
                          title="Remove question"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    <textarea
                      rows={2}
                      value={q.text || q.questionText || ''}
                      onChange={(e) =>
                        handleEditQuestion(idx, { text: e.target.value, questionText: e.target.value })
                      }
                      className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-slate-100"
                    />
                    <div className="text-xs text-slate-600 dark:text-slate-400">
                      <MathRenderer content={q.text || q.questionText || ''} />
                    </div>

                    {Array.isArray(q.options) && q.options.length > 0 && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {q.options.map((opt: any, oIdx: number) => (
                          <div key={oIdx} className="flex items-center gap-2">
                            <input
                              type="radio"
                              name={`correct-${idx}`}
                              checked={Number(q.correctAnswer ?? 0) === oIdx}
                              onChange={() =>
                                handleEditQuestion(idx, {
                                  correctAnswer: oIdx,
                                  correctAnswerIndex: oIdx,
                                })
                              }
                            />
                            <input
                              type="text"
                              value={typeof opt === 'string' ? opt : opt?.text || ''}
                              onChange={(e) => {
                                const nextOpts = [...q.options];
                                nextOpts[oIdx] = e.target.value;
                                handleEditQuestion(idx, { options: nextOpts });
                              }}
                              className="flex-1 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {generatedQuiz && (
          <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-200 dark:border-slate-800 shrink-0">
            <button
              type="button"
              disabled={isSaving}
              onClick={() => handleSaveToDraft(true)}
              className="px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold flex items-center gap-1.5 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              Save as Draft
            </button>
            <button
              type="button"
              disabled={isSaving}
              onClick={() => handleSaveToDraft(false)}
              className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 shadow-md cursor-pointer"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              Publish Chapter Exam
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
