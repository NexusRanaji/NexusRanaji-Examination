export type CanonicalQuestionType =
  | 'single'
  | 'true_false'
  | 'multi'
  | 'short'
  | 'numerical'
  | 'fill_blank'
  | 'subjective';

export interface QuestionOptionItem {
  id: string;
  text: string;
}

export const NUMERICAL_ANSWER_TOLERANCE = 0.01;

export const QUESTION_TYPE_LABELS: Record<CanonicalQuestionType, string> = {
  single: 'Single Choice MCQ',
  true_false: 'True / False',
  multi: 'Multiple Choice (Multi-Select)',
  short: 'Short Answer',
  numerical: 'Numerical / Integer',
  fill_blank: 'Fill in the Blank',
  subjective: 'Subjective (Manual Evaluation)',
};

const TYPE_ALIAS_MAP: Record<string, CanonicalQuestionType> = {
  single: 'single',
  'single-choice': 'single',
  single_choice: 'single',
  singlechoice: 'single',
  mcq: 'single',

  true_false: 'true_false',
  'true-false': 'true_false',
  truefalse: 'true_false',
  tf: 'true_false',
  boolean: 'true_false',

  multi: 'multi',
  multiple: 'multi',
  'multiple-choice': 'multi',
  multiple_choice: 'multi',
  multiplechoice: 'multi',
  'multi-select': 'multi',
  multi_select: 'multi',
  multiselect: 'multi',

  short: 'short',
  'short-answer': 'short',
  short_answer: 'short',
  shortanswer: 'short',
  text: 'short',

  numerical: 'numerical',
  numeric: 'numerical',
  integer: 'numerical',
  number: 'numerical',

  fill_blank: 'fill_blank',
  'fill-blank': 'fill_blank',
  fillblank: 'fill_blank',
  fill_in_blank: 'fill_blank',
  'fill-in-blank': 'fill_blank',
  fill_in_the_blank: 'fill_blank',
  'fill-in-the-blank': 'fill_blank',
  blank: 'fill_blank',

  subjective: 'subjective',
  manual: 'subjective',
  essay: 'subjective',
  descriptive: 'subjective',
  long: 'subjective',
  long_answer: 'subjective',
  'long-answer': 'subjective',
};

export function normalizeQuestionType(
  rawType: unknown,
  defaultWhenEmpty: CanonicalQuestionType | null = null
): CanonicalQuestionType | null {
  if (rawType === undefined || rawType === null) {
    return defaultWhenEmpty;
  }
  if (typeof rawType !== 'string') {
    return null;
  }
  const cleaned = rawType.trim().toLowerCase().replace(/\s+/g, '_');
  if (!cleaned) {
    return defaultWhenEmpty;
  }
  return TYPE_ALIAS_MAP[cleaned] ?? null;
}

export function isMultiSelectType(rawType: unknown): boolean {
  return normalizeQuestionType(rawType) === 'multi';
}

export function isObjectiveQuestionType(rawType: unknown): boolean {
  const t = normalizeQuestionType(rawType);
  return t === 'single' || t === 'true_false' || t === 'multi';
}

export function normalizeQuestionPoints(q: any, fallback = 10): number {
  const raw =
    q?.points !== undefined && q?.points !== null && q?.points !== ''
      ? q.points
      : q?.marks;
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

export function safeOptionsArray(rawOptions: unknown): QuestionOptionItem[] {
  if (!Array.isArray(rawOptions)) return [];
  const normalized: QuestionOptionItem[] = [];
  rawOptions.forEach((opt: any, idx: number) => {
    if (typeof opt === 'string') {
      const trimmed = opt.trim();
      if (trimmed) {
        normalized.push({ id: trimmed, text: trimmed });
      }
    } else if (opt && typeof opt === 'object' && !Array.isArray(opt)) {
      const textVal = opt.text !== undefined && opt.text !== null ? String(opt.text).trim() : '';
      const idVal = opt.id !== undefined && opt.id !== null && String(opt.id).trim() !== ''
        ? String(opt.id).trim()
        : `opt-${idx + 1}`;
      if (textVal) {
        normalized.push({ id: idVal, text: textVal });
      }
    }
  });
  return normalized;
}

export function parseFiniteNumericAnswer(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function resolveOptionMatches(rawValue: unknown, options: QuestionOptionItem[]): string[] {
  const rawList = Array.isArray(rawValue)
    ? rawValue
    : typeof rawValue === 'string'
      ? [rawValue]
      : rawValue !== undefined && rawValue !== null
        ? [String(rawValue)]
        : [];

  const resolved: string[] = [];
  rawList.forEach((item) => {
    const token = String(item ?? '').trim();
    if (!token) return;
    const byId = options.find((o) => o.id.toLowerCase() === token.toLowerCase());
    if (byId) {
      resolved.push(byId.id);
      return;
    }
    const byText = options.find((o) => o.text.trim().toLowerCase() === token.toLowerCase());
    if (byText) {
      resolved.push(byText.id);
    }
  });
  return Array.from(new Set(resolved));
}

export function normalizeTrueFalseValue(value: unknown): 'opt-true' | 'opt-false' | null {
  if (typeof value === 'boolean') return value ? 'opt-true' : 'opt-false';
  if (typeof value !== 'string') return null;
  const low = value.trim().toLowerCase();
  if (low === 'opt-true' || low === 'true' || low === 't') return 'opt-true';
  if (low === 'opt-false' || low === 'false' || low === 'f') return 'opt-false';
  return null;
}

export function validateAndNormalizeQuestionInput(
  rawQ: any,
  opts: { defaultPoints?: number } = {}
): { ok: true; question: any } | { ok: false; error: string } {
  if (!rawQ || typeof rawQ !== 'object' || Array.isArray(rawQ)) {
    return { ok: false, error: 'Question must be a JSON object.' };
  }

  const textVal = String(rawQ.text ?? rawQ.title ?? '').trim();
  if (!textVal) {
    return { ok: false, error: 'Question text is required.' };
  }

  const hasExplicitType = rawQ.type !== undefined && rawQ.type !== null && String(rawQ.type).trim() !== '';
  const canonicalType = normalizeQuestionType(rawQ.type, 'single');
  if (!canonicalType) {
    return {
      ok: false,
      error: `Unsupported question type "${String(hasExplicitType ? rawQ.type : '')}".`,
    };
  }

  const rawPoints =
    rawQ.points !== undefined && rawQ.points !== null && rawQ.points !== ''
      ? rawQ.points
      : rawQ.marks !== undefined && rawQ.marks !== null && rawQ.marks !== ''
        ? rawQ.marks
        : (opts.defaultPoints ?? 10);

  if (
    typeof rawPoints === 'boolean' ||
    rawPoints === '' ||
    !Number.isFinite(Number(rawPoints)) ||
    Number(rawPoints) < 0
  ) {
    return { ok: false, error: 'Question points/marks must be a finite number >= 0.' };
  }
  const points = Math.round(Number(rawPoints) * 100) / 100;

  if (rawQ.options !== undefined && rawQ.options !== null && !Array.isArray(rawQ.options)) {
    return { ok: false, error: 'Question options must be provided as an array.' };
  }

  let normalizedOptions = safeOptionsArray(rawQ.options);
  let normalizedCorrect: any = rawQ.correctAnswer;
  let tolerance = NUMERICAL_ANSWER_TOLERANCE;

  if (canonicalType === 'single' || canonicalType === 'multi') {
    if (!Array.isArray(rawQ.options) || normalizedOptions.length < 2) {
      return {
        ok: false,
        error: `Question type "${canonicalType}" requires an options array with at least 2 non-empty choices.`,
      };
    }
    if (rawQ.options.length !== normalizedOptions.length) {
      return {
        ok: false,
        error: 'All options for objective questions must be non-empty strings or { id, text } objects.',
      };
    }

    if (canonicalType === 'single') {
      if (normalizedCorrect === undefined || normalizedCorrect === null || Array.isArray(normalizedCorrect)) {
        return { ok: false, error: 'Single-choice questions require a single correctAnswer matching an option.' };
      }
      const matched = resolveOptionMatches(normalizedCorrect, normalizedOptions);
      if (matched.length !== 1) {
        return { ok: false, error: `Single-choice correctAnswer "${String(normalizedCorrect)}" does not match any provided option.` };
      }
      normalizedCorrect = matched[0];
    } else {
      const rawArr = Array.isArray(normalizedCorrect)
        ? normalizedCorrect
        : typeof normalizedCorrect === 'string' && normalizedCorrect.includes(',')
          ? normalizedCorrect.split(',').map((s) => s.trim())
          : normalizedCorrect !== undefined && normalizedCorrect !== null
            ? [normalizedCorrect]
            : [];
      const matched = resolveOptionMatches(rawArr, normalizedOptions);
      if (matched.length === 0) {
        return { ok: false, error: 'Multiple-choice questions require at least one valid correctAnswer option.' };
      }
      normalizedCorrect = matched;
    }
  } else if (canonicalType === 'true_false') {
    if (normalizedOptions.length === 0) {
      normalizedOptions = [
        { id: 'opt-true', text: 'True' },
        { id: 'opt-false', text: 'False' },
      ];
    } else if (normalizedOptions.length !== 2) {
      return { ok: false, error: 'True/False questions must have exactly 2 options.' };
    }

    if (normalizedCorrect === undefined || normalizedCorrect === null || Array.isArray(normalizedCorrect)) {
      return { ok: false, error: 'True/False questions require a valid correctAnswer.' };
    }
    const directMatched = resolveOptionMatches(normalizedCorrect, normalizedOptions);
    if (directMatched.length === 1) {
      normalizedCorrect = directMatched[0];
    } else {
      const tfToken = normalizeTrueFalseValue(normalizedCorrect);
      const tfOpt = tfToken
        ? normalizedOptions.find(
            (o) => normalizeTrueFalseValue(o.id) === tfToken || normalizeTrueFalseValue(o.text) === tfToken
          )
        : undefined;
      if (!tfOpt) {
        return { ok: false, error: `Invalid True/False correctAnswer "${String(normalizedCorrect)}".` };
      }
      normalizedCorrect = tfOpt.id;
    }
  } else if (canonicalType === 'numerical') {
    normalizedOptions = [];
    const numericKey = parseFiniteNumericAnswer(normalizedCorrect);
    if (numericKey === null) {
      return { ok: false, error: 'Numerical questions require a finite numeric correctAnswer.' };
    }
    normalizedCorrect = numericKey;
    if (rawQ.tolerance !== undefined && rawQ.tolerance !== null && rawQ.tolerance !== '') {
      if (
        typeof rawQ.tolerance === 'boolean' ||
        !Number.isFinite(Number(rawQ.tolerance)) ||
        Number(rawQ.tolerance) < 0
      ) {
        return { ok: false, error: 'Numerical tolerance must be a non-negative finite number.' };
      }
      tolerance = Number(rawQ.tolerance);
    }
  } else if (canonicalType === 'short' || canonicalType === 'fill_blank') {
    normalizedOptions = [];
    const expectedText =
      normalizedCorrect !== undefined && normalizedCorrect !== null ? String(normalizedCorrect).trim() : '';
    if (!expectedText) {
      return { ok: false, error: `${QUESTION_TYPE_LABELS[canonicalType]} questions require a non-empty correctAnswer.` };
    }
    normalizedCorrect = expectedText;
  } else if (canonicalType === 'subjective') {
    normalizedOptions = [];
    normalizedCorrect =
      normalizedCorrect !== undefined && normalizedCorrect !== null ? String(normalizedCorrect).trim() : '';
  }

  return {
    ok: true,
    question: {
      ...rawQ,
      text: textVal,
      type: canonicalType,
      options: normalizedOptions,
      correctAnswer: normalizedCorrect,
      points,
      marks: points,
      explanation: typeof rawQ.explanation === 'string' ? rawQ.explanation : '',
      imageUrl: typeof rawQ.imageUrl === 'string' ? rawQ.imageUrl : '',
      ...(canonicalType === 'numerical' ? { tolerance } : {}),
    },
  };
}

export function normalizeTextAnswer(val: unknown): string {
  return String(val ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function gradeQuestionResponse(
  q: any,
  studentAns: unknown,
  manualGrade?: number | null
): {
  canonicalType: CanonicalQuestionType | null;
  maxPoints: number;
  awardedPoints: number;
  isCorrect: boolean | null;
  pendingManual: boolean;
} {
  const canonicalType = normalizeQuestionType(q?.type, 'single');
  const maxPoints = normalizeQuestionPoints(q, 1);

  if (canonicalType === 'subjective') {
    if (typeof manualGrade === 'number' && Number.isFinite(manualGrade) && manualGrade >= 0) {
      const clamped = Math.min(maxPoints, Math.max(0, Math.round(manualGrade * 100) / 100));
      return {
        canonicalType,
        maxPoints,
        awardedPoints: clamped,
        isCorrect: maxPoints > 0 ? clamped > 0 : true,
        pendingManual: false,
      };
    }
    return {
      canonicalType,
      maxPoints,
      awardedPoints: 0,
      isCorrect: null,
      pendingManual: true,
    };
  }

  if (studentAns === undefined || studentAns === null || studentAns === '') {
    return {
      canonicalType,
      maxPoints,
      awardedPoints: 0,
      isCorrect: false,
      pendingManual: false,
    };
  }

  if (canonicalType === 'single') {
    const match =
      String(studentAns).trim().toLowerCase() === String(q?.correctAnswer ?? '').trim().toLowerCase();
    return {
      canonicalType,
      maxPoints,
      awardedPoints: match ? maxPoints : 0,
      isCorrect: match,
      pendingManual: false,
    };
  }

  if (canonicalType === 'true_false') {
    const directMatch =
      String(studentAns).trim().toLowerCase() === String(q?.correctAnswer ?? '').trim().toLowerCase();
    const tfStudent = normalizeTrueFalseValue(studentAns);
    const tfKey = normalizeTrueFalseValue(q?.correctAnswer);
    const match = directMatch || (tfStudent !== null && tfKey !== null && tfStudent === tfKey);
    return {
      canonicalType,
      maxPoints,
      awardedPoints: match ? maxPoints : 0,
      isCorrect: match,
      pendingManual: false,
    };
  }

  if (canonicalType === 'multi') {
    const correctList = Array.from(
      new Set(
        (Array.isArray(q?.correctAnswer) ? q.correctAnswer : [q?.correctAnswer])
          .map((v: any) => String(v ?? '').trim().toLowerCase())
          .filter(Boolean)
      )
    ).sort();
    const studentList = Array.from(
      new Set(
        (Array.isArray(studentAns) ? studentAns : [studentAns])
          .map((v: any) => String(v ?? '').trim().toLowerCase())
          .filter(Boolean)
      )
    ).sort();
    const isExactMatch =
      correctList.length > 0 &&
      correctList.length === studentList.length &&
      correctList.every((val, idx) => val === studentList[idx]);
    return {
      canonicalType,
      maxPoints,
      awardedPoints: isExactMatch ? maxPoints : 0,
      isCorrect: isExactMatch,
      pendingManual: false,
    };
  }

  if (canonicalType === 'short' || canonicalType === 'fill_blank') {
    const match = q?.correctAnswer != null && normalizeTextAnswer(studentAns) === normalizeTextAnswer(q.correctAnswer);
    return {
      canonicalType,
      maxPoints,
      awardedPoints: match ? maxPoints : 0,
      isCorrect: match,
      pendingManual: false,
    };
  }

  if (canonicalType === 'numerical') {
    const expectedNum = parseFiniteNumericAnswer(q?.correctAnswer);
    const studentNum = parseFiniteNumericAnswer(studentAns);
    const tol =
      typeof q?.tolerance === 'number' && Number.isFinite(q.tolerance) && q.tolerance >= 0
        ? q.tolerance
        : NUMERICAL_ANSWER_TOLERANCE;
    const match = expectedNum !== null && studentNum !== null && Math.abs(studentNum - expectedNum) <= tol;
    return {
      canonicalType,
      maxPoints,
      awardedPoints: match ? maxPoints : 0,
      isCorrect: match,
      pendingManual: false,
    };
  }

  return {
    canonicalType: null,
    maxPoints,
    awardedPoints: 0,
    isCorrect: false,
    pendingManual: false,
  };
}
