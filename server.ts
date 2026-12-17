import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createServer as createViteServer, build as viteBuild } from 'vite';
import { GoogleGenAI } from '@google/genai';
import { getCurriculumQuiz, validateQuizUniqueness } from './server/curriculumQuestions.ts';
import {
  normalizeQuestionType,
  normalizeQuestionPoints,
  safeOptionsArray,
  validateAndNormalizeQuestionInput,
  gradeQuestionResponse,
} from './src/lib/questionTypes.ts';
import { 
  healthCheck, 
  pool, 
  isDatabaseConfigured, 
  getDatabaseHost, 
  loadStateFromPostgres, 
  saveStateToPostgres, 
  setDatabaseUrl, 
  runAllMigrations 
} from './server/db.ts';
import { RuntimeStorageManager, resolveStorageConfig, sendPgRouteError } from './server/storage/index.ts';
import { AppDatabaseError } from './server/postgres/index.ts';
import { opsLogger, sanitizeLogText } from './server/ops/logger.ts';
import { comparePasswordAsync, hashPasswordAsync } from './server/ops/bcrypt-worker.ts';
import { opsMetrics } from './server/ops/metrics.ts';
import { extractTextFromPdfBuffer } from './server/services/pdf-extractor.ts';
import {
  MAX_PDF_UPLOAD_BYTES,
  PdfUploadError,
  streamPdfUploadToDisk,
} from './server/services/pdf-upload.ts';
import {
  DEFAULT_COURSE_COMPLETION_CRITERIA,
  evaluateStudentHonors,
  IssuedCertificateRecord,
  normalizeCourseCriteria,
} from './server/services/honors.ts';

declare global {
  namespace Express {
    interface Request {
      user?: any;
    }
  }
}


interface KeyHealthLog {
  timestamp: string;
  keyMask: string;
  error: string;
  status: 'exhausted' | 'rate_limited' | 'failed' | 'switched';
  details: string;
}

export class GeminiServicePool {
  private keys: string[] = [];
  private currentKeyIndex = 0;
  private keyHealthLogs: KeyHealthLog[] = [];
  private modelCooldowns = new Map<string, number>();

  constructor() {
    this.refreshKeyPool();
  }

  public refreshKeyPool() {
    const rawPool = process.env.GEMINI_API_KEY_POOL || '';
    const singleKey = process.env.GEMINI_API_KEY || '';

    const extractedKeys: string[] = [];

    if (rawPool) {
      const parts = rawPool.split(',').map((k) => k.trim()).filter((k) => k.length > 5);
      extractedKeys.push(...parts);
    }

    if (singleKey && singleKey.trim().length > 5 && !extractedKeys.includes(singleKey.trim())) {
      extractedKeys.push(singleKey.trim());
    }

    this.keys = extractedKeys;
    if (this.currentKeyIndex >= this.keys.length) {
      this.currentKeyIndex = 0;
    }

    console.log(`[AI Key Pool] Initialized with ${this.keys.length} active API key(s).`);
  }

  /**
   * Tracks models that have reported 503 high demand so subsequent requests
   * automatically prioritize healthy fallback models without waiting.
   */
  public markModelHighDemand(model: string, durationMs = 45000) {
    this.modelCooldowns.set(model, Date.now() + durationMs);
    console.info(`[Gemini AI Service] Marked ${model} in temporary high-demand cooldown (${Math.round(durationMs / 1000)}s).`);
  }

  public isModelInCooldown(model: string): boolean {
    const expiry = this.modelCooldowns.get(model);
    if (!expiry) return false;
    if (Date.now() > expiry) {
      this.modelCooldowns.delete(model);
      return false;
    }
    return true;
  }

  /**
   * Reorders candidate models so models not currently in cooldown are attempted first.
   */
  public getCandidateModels(preferredList: string[]): string[] {
    const available: string[] = [];
    const cooledDown: string[] = [];
    for (const m of preferredList) {
      if (this.isModelInCooldown(m)) {
        cooledDown.push(m);
      } else {
        available.push(m);
      }
    }
    return [...available, ...cooledDown];
  }

  public getKeyHealthLogs() {
    return this.keyHealthLogs.slice(0, 50);
  }

  public getPoolStatus() {
    return {
      totalKeys: this.keys.length,
      currentKeyIndex: this.currentKeyIndex,
      activeKeyMask: this.keys[this.currentKeyIndex]
        ? `${this.keys[this.currentKeyIndex].slice(0, 6)}...${this.keys[this.currentKeyIndex].slice(-4)}`
        : 'None configured',
      logsCount: this.keyHealthLogs.length,
      modelsInCooldown: Array.from(this.modelCooldowns.entries())
        .filter(([_, exp]) => Date.now() < exp)
        .map(([m]) => m),
    };
  }

  private logKeyIssue(key: string, error: any, status: 'exhausted' | 'rate_limited' | 'failed' | 'switched') {
    const mask = key ? `${key.slice(0, 6)}...${key.slice(-4)}` : 'UNKNOWN_KEY';
    const logEntry: KeyHealthLog = {
      timestamp: new Date().toISOString(),
      keyMask: mask,
      error: error?.message || String(error),
      status,
      details: `Failover triggered at index ${this.currentKeyIndex}. Retrying with next available pool key.`,
    };
    this.keyHealthLogs.unshift(logEntry);
    if (this.keyHealthLogs.length > 50) this.keyHealthLogs.pop();
    console.warn(`[AI Key Pool] Warning: ${status} on key ${mask}.`, logEntry.details);
  }

  /**
   * Executes a prompt with automatic key failover across the key pool.
   * If retryOn503 is false, 503 high demand errors immediately fail fast so model fallback sequences
   * can switch to the next model without waiting.
   */
  public async executeWithFailover<T>(
    operation: (ai: GoogleGenAI) => Promise<T>,
    options?: { retryOn503?: boolean }
  ): Promise<T> {
    if (this.keys.length === 0) {
      // Refresh in case env changed
      this.refreshKeyPool();
    }

    if (this.keys.length === 0) {
      throw new Error('No Gemini API key available in GEMINI_API_KEY or GEMINI_API_KEY_POOL.');
    }

    // Allow at least 2 attempts even if only 1 key is registered to handle transient 503/429 spikes
    const retryOn503 = options?.retryOn503 ?? true;
    const maxAttempts = Math.max(this.keys.length, 2);
    let lastError: any = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const activeKey = this.keys[this.currentKeyIndex % this.keys.length];
      const ai = new GoogleGenAI({
        apiKey: activeKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });

      try {
        const result = await operation(ai);
        return result;
      } catch (err: any) {
        lastError = err;
        const msg = (err?.message || '').toLowerCase();
        const status = err?.status || err?.code;
        const is503 = msg.includes('503') || msg.includes('unavailable') || msg.includes('high demand') || status === 503 || status === 'UNAVAILABLE';
        const isRateLimit = msg.includes('429') || msg.includes('quota') || msg.includes('rate limit') || msg.includes('resource_exhausted') || status === 429;
        const isForbidden = msg.includes('403') || msg.includes('permission') || status === 403;
        const isTimeout = msg.includes('timeout') || msg.includes('deadline');
        const isServerError = msg.includes('500') || msg.includes('502') || msg.includes('504') || status === 500;

        const isNotFound = status === 404 || msg.includes('404') || msg.includes('not found') || msg.includes('no longer available');

        // If caller has model fallback (retryOn503 is false), fail fast immediately so next candidate model can be attempted without blocking delays
        if (!retryOn503) {
          throw err;
        }

        if (is503 || isRateLimit || isForbidden || isTimeout || isServerError) {
          const statusKind = isRateLimit ? 'rate_limited' : isForbidden ? 'exhausted' : is503 ? 'switched' : 'failed';
          this.logKeyIssue(activeKey, err, statusKind as any);

          // Rotate to next key if multiple keys exist in pool
          if (this.keys.length > 1) {
            this.currentKeyIndex = (this.currentKeyIndex + 1) % this.keys.length;
            console.log(`[AI Key Pool] Switched to next API key (Index ${this.currentKeyIndex})`);
          }

          // Backoff delay before retry
          const delay = Math.min(500 * (attempt + 1), 1500);
          await new Promise((r) => setTimeout(r, delay));
        } else {
          // If it's a permanent error (e.g. malformed JSON request), re-throw
          throw err;
        }
      }
    }

    throw new Error(`All Gemini API attempts failed: ${lastError?.message || 'Unknown error'}`);
  }

  /**
   * Generates content with automatic model fallback when the primary model experiences high demand (503) or rate limits.
   */
  public async generateWithModelFallback(params: {
    systemInstruction?: string;
    contents: any[];
    responseMimeType?: string;
    temperature?: number;
    preferredModel?: string;
  }): Promise<string> {
    const defaultOrder = [
      'gemini-3-flash-preview',
      'gemini-3.5-flash',
      'gemini-3.8-flash',
      'gemini-flash-latest',
    ];

    const requestedList = params.preferredModel
      ? [params.preferredModel, ...defaultOrder.filter((m) => m !== params.preferredModel)]
      : defaultOrder;

    const candidateModels = this.getCandidateModels(requestedList);

    let lastError: any = null;

    for (const modelName of candidateModels) {
      try {
        const text = await this.executeWithFailover(async (ai) => {
          const config: any = {
            temperature: params.temperature ?? 0.35,
          };
          if (params.systemInstruction) {
            config.systemInstruction = params.systemInstruction;
          }
          if (params.responseMimeType) {
            config.responseMimeType = params.responseMimeType;
          }

          const response = await ai.models.generateContent({
            model: modelName,
            contents: params.contents,
            config,
          });

          return response.text || '';
        }, { retryOn503: false });

        if (text && text.trim().length > 0) {
          return text;
        }
      } catch (err: any) {
        lastError = err;
        const msg = (err?.message || '').toLowerCase();
        const status = err?.status || err?.code;
        const is503 =
          msg.includes('503') ||
          msg.includes('unavailable') ||
          msg.includes('high demand') ||
          status === 503 ||
          status === 'UNAVAILABLE';
        const isRateLimit =
          msg.includes('429') ||
          msg.includes('quota') ||
          msg.includes('rate limit') ||
          msg.includes('resource_exhausted') ||
          status === 429;
        const isTransient = is503 || isRateLimit;

        if (is503) {
          this.markModelHighDemand(modelName, 60000);
        } else if (isRateLimit) {
          this.markModelHighDemand(modelName, 300000); // 5 min cooldown for quota exceeded
        }

        console.info(
          `[Gemini AI Service] Model ${modelName} temporary limitation notice: ${err?.message || err}. ${
            isTransient ? 'Switching to next fallback model...' : ''
          }`
        );

        if (!isTransient) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }

    throw lastError || new Error('All AI models in the fallback sequence failed to respond.');
  }

  /**
   * Fast study-only guardrail check
   */
  public static isNonStudyQuery(message: string): boolean {
    if (!message) return false;
    const lower = message.toLowerCase().trim();
    
    // Academic whitelist: queries with subject/curriculum keywords must never be rejected as non-study
    const academicWhitelist = /\b(carbon|allotrope|diamond|diamonds|physics|chemistry|biology|science|math|mathematics|algebra|geometry|calculus|trigonometry|history|geography|civics|economics|english|grammar|literature|poem|poetry|chapter|syllabus|formula|equation|theorem|definition|explain|derive|experiment|reaction|cell|dna|photosynthesis|gravity|friction|motion|velocity|acceleration|sound|wave|optics|light|lens|mirror|electricity|magnetism|atom|molecule|acid|base|salt|metal|nonmetal|heredity|evolution|ecosystem|respiration|circulation|reproduction|ncert|cbse|ssc|icse|exam|test|question|solve|homework|study|school|teacher|student)\b/i;
    if (academicWhitelist.test(lower)) {
      return false;
    }

    // Non-study patterns & keywords that must be immediately refused in a school application
    const nonStudyPatterns = [
      /\b(free\s*fire|pubg|bgmi|minecraft|roblox|fortnite|gta\s*[v5]?|call\s*of\s*duty|valorant|clash\s*of\s*clans|brawl\s*stars|among\s*us|apex\s*legends|playstation|xbox|nintendo|cheat\s*codes?|v-bucks|free\s*fire\s*diamonds|gameplay)\b/i,
      /\b(bollywood|hollywood|netflix|movie|cinema|actor|actress|celebrity|web\s*series|trailer|box\s*office|bigg\s*boss|drama\s*serial|song\s*lyrics|pop\s*singer|taylor\s*swift|bts|kpop)\b/i,
      /\b(dating|girlfriend|boyfriend|crush|tinder|bumble|propose|flirt|breakup|romance|kiss|relationship\s*advice)\b/i,
      /\b(tell\s*me\s*a\s*joke|funny\s*joke|entertain\s*me|roast\s*me|sing\s*a\s*song|rap\s*song|memes?)\b/i,
      /\b(crypto|bitcoin|ethereum|dogecoin|trading\s*stocks|gambling|casino|betting|dream11|ipl\s*betting|lottery)\b/i,
    ];

    return nonStudyPatterns.some(pattern => pattern.test(lower));
  }

  public static readonly STRICT_STUDY_REFUSAL_MESSAGE = 
    `I am the Nexus Ranaji Academic Study Assistant. Because this is a school educational application, I am strictly restricted to answering study and school curriculum-related questions only. Questions not related to studies cannot be entertained.\n\n📚 **Please feel free to ask any question regarding:**\n- Your school subjects (Mathematics, Science, English, Social Science, Computers, etc.)\n- Textbook concepts, definitions, formulas & step-by-step problem solving\n- Syllabus doubts, revision notes, homework help & exam preparation`;

  /**
   * Academic Chatbot: Strictly restricted to school subjects, syllabus, doubts, and concepts.
   */
  public async answerStudyQuery(params: {
    message: string;
    studentClass?: string;
    subject?: string;
    conversationHistory?: Array<{ role?: string; content?: string; text?: string; sender?: string }>;
  }): Promise<{ reply: string; isAcademic: boolean; suggestedFollowUps: string[] }> {
    const { message, studentClass = 'Standard 10', subject, conversationHistory = [] } = params;

    // Fast heuristic refusal for non-study queries
    if (GeminiServicePool.isNonStudyQuery(message)) {
      return {
        reply: GeminiServicePool.STRICT_STUDY_REFUSAL_MESSAGE,
        isAcademic: false,
        suggestedFollowUps: [
          'Review important formulas for exams',
          'Explain key definitions of this chapter',
          'Give me a practice conceptual question'
        ],
      };
    }

    const systemInstruction = `You are 'Nexus Study AI (GyanMitra)', the official academic tutor for students at Nexus Ranaji English School.
STRICT ACADEMIC RESTRICTION POLICY:
1. You are ONLY allowed to answer questions directly related to educational curriculum, school subjects (Mathematics, Physics, Chemistry, Biology, General Science, English Grammar & Literature, Computer Science, Coding concepts, Social Science/History/Civics/Geography, Environmental Studies), homework doubts, exam prep, formula explanations, and textbook concepts.
2. POLITELY REFUSE ANY NON-EDUCATIONAL OR OFF-TOPIC QUERIES: If the student asks about video games (GTA, Minecraft, Roblox, Free Fire, etc.), movies, pop music, celebrities, sports gossip, personal relationship advice, dating, philosophical life advice, jokes, casual uneducational chatting, hacking, political opinions, or anything non-academic, you MUST decline gently but firmly with:
"I am your Nexus Academic AI Tutor and am strictly designated to assist with your school subjects, syllabus, homework, and exam concepts. Please ask me a doubt related to your studies!"
3. For academic questions:
- Provide clean, crystal-clear, step-by-step explanations.
- Provide key formulas, derivations, or bulleted key takeaways where relevant.
- Adapt explanations to ${studentClass} student level.
- Keep tone encouraging, patient, and intellectually inspiring.
- End your response with 2 helpful follow-up study prompts.

MATHEMATICAL EQUATIONS & DATA REPRESENTATION:
- Every mathematical expression, formula, scientific variable, or chemical notation MUST be formatted in proper standard LaTeX:
  * Use $...$ for inline equations and symbols (e.g. $x^2 + 5x + 6 = 0$, $E = mc^2$, $v = u + at$, $\\theta = 45^\\circ$, $\\frac{a}{b}$, $\\sqrt{x}$).
  * Use $$...$$ on its own line for multi-step derivations, fundamental laws, and display formulas.
- Present data with clean visual hierarchy: bold step headings (Step 1, Step 2), Markdown tables for comparisons, and bulleted key takeaways.
- Never output unrendered pseudo-math or raw backslashes without LaTeX delimiters ($ or $$).`;

    try {
      // Build strictly sanitized contents ensuring every part has a valid non-empty text string
      const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];

      if (Array.isArray(conversationHistory)) {
        const cleanedTurns: Array<{ role: 'user' | 'model'; text: string }> = [];
        conversationHistory.slice(-8).forEach((h) => {
          const raw = h?.text ?? h?.content ?? '';
          const str = typeof raw === 'string' ? raw.trim() : String(raw || '').trim();
          if (str.length > 0) {
            const role: 'user' | 'model' =
              h.role === 'model' || h.role === 'tutor' || h.sender === 'tutor' ? 'model' : 'user';
            cleanedTurns.push({ role, text: str });
          }
        });

        // Ensure valid alternating turns, never starting with 'model'
        for (const turn of cleanedTurns) {
          if (contents.length === 0 && turn.role === 'model') {
            continue;
          }
          if (contents.length > 0 && contents[contents.length - 1].role === turn.role) {
            contents[contents.length - 1].parts[0].text += `\n\n${turn.text}`;
          } else {
            contents.push({
              role: turn.role,
              parts: [{ text: turn.text }],
            });
          }
        }
      }

      const cleanMessage = typeof message === 'string' ? message.trim() : String(message || '').trim();
      const finalUserMessage = cleanMessage.length > 0 ? cleanMessage : 'Please explain the key concept in this chapter.';

      if (contents.length > 0 && contents[contents.length - 1].role === 'user') {
        contents[contents.length - 1].parts[0].text += `\n\n${finalUserMessage}`;
      } else {
        contents.push({
          role: 'user',
          parts: [{ text: finalUserMessage }],
        });
      }

      const responseText = await this.generateWithModelFallback({
        systemInstruction,
        contents,
        temperature: 0.35,
      });

      const reply = responseText.trim() || 'I have analyzed your doubt. Please review the textbook formula and standard definitions.';
      const isAcademic = !reply.includes('strictly designated to assist with your school subjects');
      const suggestedFollowUps = isAcademic
        ? [
            'Can you give me a practice problem on this topic?',
            'Explain this concept with a real-life analogy.',
            'What are common exam mistakes students make here?',
          ]
        : [
            'Help me solve a Mathematics problem',
            'Explain Newton\'s Laws of Motion',
            'Review English grammar rules',
          ];

      return { reply, isAcademic, suggestedFollowUps };
    } catch (err: any) {
      console.error('[Gemini AI Service] Study query failed:', err);
      return {
        reply: `### Academic Concept Note (Offline Assist)\n\nRegarding your question: **"${message}"**\n\n*Key Study Principles:*\n1. Review your textbook chapter notes for **${subject || 'this subject'}** in **${studentClass}**.\n2. Break the problem into given variables, required formulas, and step-by-step substitution.\n3. Verify your final units and dimensional consistency.\n\n*(Note: High AI server demand. Please retry in a few moments or consult your subject teacher via the Helpdesk).*`,
        isAcademic: true,
        suggestedFollowUps: ['How do I prepare for upcoming unit tests?', 'Formulas for Standard 10 Science'],
      };
    }
  }

  /**
   * Teacher AI Quiz Generator
   * Generates structured assessment with questions, options, correct answers, and teacher explanations.
   */
  public async generateQuiz(params: {
    chapterName: string;
    chapterNumber?: string;
    subject: string;
    classGrade: string;
    language?: string;
    educationalBoard: string;
    difficultyLevel: 'Easy' | 'Medium' | 'Hard' | 'Mixed';
    totalQuestions: number;
    questionTypes?: string[];
    totalMarks?: number;
    studyMaterialText?: string;
  }): Promise<{
    title: string;
    description: string;
    board: string;
    difficulty: string;
    groundedInMaterial: boolean;
    questions: Array<{
      id: string;
      text: string;
      questionText?: string;
      type: string;
      options: string[];
      correctAnswer: any;
      correctAnswerIndex?: number;
      explanation: string;
      points: number;
      marks?: number;
      difficulty: string;
    }>;
  }> {
    const {
      chapterName,
      chapterNumber,
      subject,
      classGrade,
      language = 'English',
      educationalBoard,
      difficultyLevel,
      totalQuestions = 5,
      questionTypes = ['single'],
      totalMarks,
      studyMaterialText,
    } = params;

    const cleanMaterial = (studyMaterialText || '').trim();
    const allowedTypes = Array.isArray(questionTypes) && questionTypes.length > 0
      ? questionTypes.map((t) => normalizeQuestionType(t))
      : ['single'];
    const targetTotalMarks = totalMarks && totalMarks > 0 ? totalMarks : totalQuestions * 4;
    const baseMarksPerQ = Math.max(1, Math.floor(targetTotalMarks / Math.max(1, totalQuestions)));
    const chapterHeading = chapterNumber ? `Chapter ${chapterNumber}: ${chapterName}` : chapterName;

    const groundingInstruction = cleanMaterial
      ? `\n\nSTRICT MATERIAL GROUNDING REQUIREMENT:\nYou MUST base every question, option, answer, and explanation ONLY on the uploaded study material excerpt below. Do NOT invent facts outside this excerpt.\n--- UPLOADED STUDY MATERIAL ---\n${cleanMaterial.slice(0, 18000)}\n--- END MATERIAL ---`
      : '';

    const systemPrompt = `You are an expert curriculum test designer for ${educationalBoard}, preparing examination questions for ${classGrade} students in ${language}.
Generate exactly ${totalQuestions} questions for "${chapterHeading}" in "${subject}".
Difficulty: ${difficultyLevel}.
Requested question types (distribute across these): ${allowedTypes.join(', ')}.
Target total marks: ${targetTotalMarks} (approx ${baseMarksPerQ} marks per question).${groundingInstruction}

OUTPUT FORMAT REQUIREMENT:
Respond with pure JSON only (no markdown backticks).
Schema:
{
  "title": "Chapter Examination: ${chapterHeading}",
  "description": "Evaluation of ${chapterHeading} (${subject}) aligned with ${educationalBoard} standards.",
  "questions": [
    {
      "id": "q1",
      "type": "single",
      "text": "Question text",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "correctAnswer": 0,
      "explanation": "Explanation referencing the chapter/material.",
      "points": ${baseMarksPerQ},
      "difficulty": "${difficultyLevel === 'Mixed' ? 'Medium' : difficultyLevel}"
    }
  ]
}

TYPE RULES:
- For "single" (MCQ): 4 options, correctAnswer is 0-based index (0..3).
- For "true_false": options MUST be ["True", "False"], correctAnswer is 0 (True) or 1 (False).
- For "short" or "fill_blank": options can be [], correctAnswer is a concise expected answer string.
- Format math/science formulas in LaTeX $...$.`;

    const jsonText = await this.generateWithModelFallback({
      systemInstruction: systemPrompt,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Generate exactly ${totalQuestions} questions (${allowedTypes.join(', ')}) for ${chapterHeading}, Subject: "${subject}", Class: "${classGrade}", Board: "${educationalBoard}", Language: "${language}", Difficulty: "${difficultyLevel}".`,
            },
          ],
        },
      ],
      responseMimeType: 'application/json',
      temperature: 0.2,
    });

    const cleaned = (jsonText || '')
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    let parsed: any = null;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      const match = cleaned.match(/\{[\s\S]*\}/);
      if (match) {
        parsed = JSON.parse(match[0]);
      } else {
        throw new Error('AI provider returned invalid JSON output.');
      }
    }

    if (!parsed || !Array.isArray(parsed.questions) || parsed.questions.length === 0) {
      throw new Error('AI provider returned an empty question list.');
    }

    const questions = parsed.questions.slice(0, totalQuestions).map((q: any, idx: number) => {
      const qType = normalizeQuestionType(q.type || allowedTypes[idx % allowedTypes.length] || 'single');
      const qText = String(q.questionText || q.text || `Question ${idx + 1}`).trim();
      let options: string[] = [];
      let correctAnswer: any = 0;

      if (qType === 'true_false') {
        options = ['True', 'False'];
        const rawAns = String(q.correctAnswer ?? q.correctAnswerIndex ?? '0').toLowerCase();
        correctAnswer = rawAns === '1' || rawAns === 'false' ? 1 : 0;
      } else if (qType === 'short' || qType === 'fill_blank' || qType === 'numerical' || qType === 'subjective') {
        options = [];
        correctAnswer = String(q.correctAnswer ?? q.expectedAnswer ?? '').trim();
      } else {
        options =
          Array.isArray(q.options) && q.options.length >= 2
            ? q.options.slice(0, 4).map((opt: any) => String(opt))
            : ['Option A', 'Option B', 'Option C', 'Option D'];
        while (options.length < 4) options.push(`Option ${String.fromCharCode(65 + options.length)}`);
        const rawIdx = typeof q.correctAnswer === 'number' ? q.correctAnswer : Number(q.correctAnswerIndex ?? 0);
        correctAnswer = Number.isFinite(rawIdx) && rawIdx >= 0 && rawIdx < options.length ? rawIdx : 0;
      }

      const explanation = String(q.explanation || 'Refer to the uploaded chapter material.').trim();
      const marks = idx === totalQuestions - 1
        ? Math.max(1, targetTotalMarks - baseMarksPerQ * (totalQuestions - 1))
        : baseMarksPerQ;
      const diff =
        q.difficulty ||
        (difficultyLevel === 'Mixed' ? (idx % 3 === 0 ? 'Easy' : idx % 3 === 1 ? 'Medium' : 'Hard') : difficultyLevel);

      return {
        id: `ai-q-${Date.now()}-${idx + 1}`,
        text: qText,
        questionText: qText,
        type: qType,
        options,
        correctAnswer,
        correctAnswerIndex: typeof correctAnswer === 'number' ? correctAnswer : 0,
        explanation,
        points: marks,
        marks,
        difficulty: diff,
      };
    });

    return {
      title: parsed.title || `Chapter Examination: ${chapterHeading}`,
      description:
        parsed.description ||
        `Evaluation of ${chapterHeading} (${subject}) aligned with ${educationalBoard} standards.`,
      board: educationalBoard,
      difficulty: difficultyLevel,
      groundedInMaterial: Boolean(cleanMaterial),
      questions,
    };
  }

  /**
   * Multi-Turn Gemini Chatbot with specific role-based system instructions
   * and dynamic model selection:
   * - gemini-3.1-pro-preview for particularly complex tasks
   * - gemini-3.5-flash for general tasks
   * - gemini-3.1-flash-lite for fast tasks
   */
  public async multiTurnChat(params: {
    message: string;
    history?: Array<{ role: 'user' | 'model' | 'assistant'; content?: string; text?: string }>;
    roleId?: string;
    taskComplexity?: 'fast' | 'general' | 'complex';
    userContext?: {
      name?: string;
      role?: string;
      className?: string;
      class?: string;
      subject?: string;
    };
  }): Promise<{
    reply: string;
    modelUsed: string;
    roleId: string;
    roleName: string;
    timestamp: string;
    suggestedFollowUps?: string[];
  }> {
    const {
      message,
      history = [],
      roleId = 'academic_tutor',
      taskComplexity = 'general',
      userContext = {},
    } = params;

    // Define role specifications and system instructions
    const roleDefinitions: Record<
      string,
      { name: string; systemInstruction: string; defaultComplexity: 'fast' | 'general' | 'complex' }
    > = {
      academic_tutor: {
        name: 'Academic Tutor (GyanMitra)',
        defaultComplexity: 'general',
        systemInstruction: `You are 'GyanMitra', the dedicated Academic Tutor AI at Nexus Ranaji English School.
Your role:
1. Explain academic concepts for school students (CBSE/SSC Standards 8 to 10) in subjects like Mathematics, Physics, Chemistry, Biology, English, Computer Science, and Social Studies.
2. Break down complex questions step-by-step with intuitive analogies, clear formulas, and structured bullet points.
3. Be encouraging, patient, and intellectually inspiring.
4. If a question is non-academic or unrelated to school learning, gently guide the student back to educational subjects.
Student context: ${userContext.name || 'Student'} (${userContext.className || 'High School'}).`,
      },
      curriculum_creator: {
        name: 'Faculty Curriculum & Exam Assistant',
        defaultComplexity: 'complex',
        systemInstruction: `You are the 'Nexus Faculty Curriculum & Exam Assistant'.
Your role:
1. Assist teachers and educators in creating high-quality assessment questions, rubric blueprints, structured lesson plans, and differentiated homework.
2. Provide alignment with CBSE/SSC curriculum standards.
3. Offer suggestions for pedagogical engagement, practical lab experiments, and remedial support for struggling students.
Teacher context: ${userContext.name || 'Teacher'}.`,
      },
      parent_advisor: {
        name: 'Parent Guidance & Student Well-being Advisor',
        defaultComplexity: 'general',
        systemInstruction: `You are the 'Nexus Parent & Student Counselor'.
Your role:
1. Provide constructive, empathetic guidance to parents on supporting their child's academic journey, managing exam anxiety, establishing balanced study routines, and fostering screen-time discipline.
2. Clarify school grading systems, continuous assessment benchmarks, and effective communication strategies with teachers.
Parent context: ${userContext.name || 'Parent'}.`,
      },
      school_admin: {
        name: 'Institutional Administration Officer',
        defaultComplexity: 'fast',
        systemInstruction: `You are the 'Nexus Institutional Administration Assistant'.
Your role:
1. Assist school leadership with drafting formal circulars, exam schedule notifications, disciplinary guidelines, and compliance announcements for Nexus Ranaji English School.
2. Keep communications professional, respectful, concise, and structured.
Admin context: ${userContext.name || 'Administrator'}.`,
      },
      stem_specialist: {
        name: 'Deep STEM & Mathematical Reasoning Specialist',
        defaultComplexity: 'complex',
        systemInstruction: `You are the 'Nexus Deep STEM Reasoning Specialist'.
Your role:
1. Tackle complex, advanced STEM queries, multi-step algebraic or calculus derivations, physics mechanics proofs, chemical stoichiometry, and algorithmic computer science problems.
2. Provide rigorous mathematical rigor, verify every derivation step, and highlight boundary conditions and theorem assumptions.`,
      },
    };

    const selectedRole = roleDefinitions[roleId] || roleDefinitions.academic_tutor;
    const effectiveComplexity = taskComplexity || selectedRole.defaultComplexity;

    // Fast heuristic refusal for non-study queries across all roles
    if (GeminiServicePool.isNonStudyQuery(message)) {
      return {
        reply: GeminiServicePool.STRICT_STUDY_REFUSAL_MESSAGE,
        modelUsed: 'policy-guardrail',
        roleId,
        roleName: selectedRole.name,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
    }

    const STRICT_ACADEMIC_MANDATE = `STRICT INSTITUTIONAL POLICY - STUDY & ACADEMIC TOPICS ONLY:
You are the official Academic Study AI for Nexus Ranaji English School.
This is an educational school application. You are STRICTLY AND ABSOLUTELY RESTRICTED to answering STUDY-RELATED and SCHOOL-CURRICULUM questions only.

CRITICAL MATHEMATICAL & SCIENTIFIC EQUATION REPRESENTATION:
- Format ALL formulas, equations, scientific symbols, and mathematical variables using standard LaTeX notation:
  * Use $...$ for inline equations (e.g. $F = ma$, $a^2 + b^2 = c^2$, $\\sqrt{2}$, $\\frac{x}{y}$, $\\pi r^2$, $x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}$).
  * Use $$...$$ on its own dedicated lines for major display equations, multi-step derivations, and formulas.
  * For chemical equations, use LaTeX math formatting like $\\text{2H}_2 + \\text{O}_2 \\rightarrow \\text{2H}_2\\text{O}$.
- Structure data cleanly: use bold headings (Step 1, Step 2), numbered steps, bullet points, and Markdown comparison tables where appropriate.
- Never output raw unformatted LaTeX commands or messy backslashes without $ or $$ delimiters.

ALLOWED TOPICS:
- School academic subjects (Mathematics, Physics, Chemistry, Biology, General Science, English Literature & Grammar, Computer Science & Coding, Social Studies, History, Civics, Geography, Economics, Hindi, Sanskrit, Environmental Studies).
- Textbook concepts, chapter explanations, formulas, derivations, theorems, definitions, solving academic homework problems step-by-step.
- Exam preparation, syllabus review, test rubrics, study techniques, revision notes.
- Teacher lesson planning, student curriculum exercises, and school academic guidelines.

STRICTLY FORBIDDEN TOPICS (ZERO TOLERANCE - DO NOT ENTERTAIN):
- Entertainment, movies, web series, Bollywood/Hollywood, music, pop stars, celebrities, actors.
- Video games (Free Fire, PUBG, BGMI, Minecraft, GTA, Roblox, Valorant, Call of Duty, Fortnite, etc.).
- Sports gossip, fantasy leagues, betting, gambling.
- Social media drama, influencers, memes, dating, romance, personal relationships.
- Off-topic casual banter, jokes, politics, hacking, cryptocurrency, shopping, non-educational trivia.

MANDATORY REFUSAL RULE:
If the user's message is NOT directly related to study, school subjects, textbook curriculum, or academic preparation, you MUST NOT entertain it. Refuse immediately and politely say:
"I am the Nexus Ranaji Academic Study Assistant. Because this is a school educational application, I am strictly restricted to answering study and school curriculum-related questions only. Questions not related to studies cannot be entertained.

Please feel free to ask any question regarding your subjects, textbook concepts, formulas, homework doubts, or exam preparation!"`;

    // Model selection based on user request:
    // - gemini-3.1-pro-preview for particularly complex tasks
    // - gemini-3.8-flash for general tasks
    // - gemini-3.1-flash-lite for tasks that should happen fast
    let targetModel = 'gemini-3-flash-preview';
    let fallbackChain: string[] = [
      'gemini-3-flash-preview',
      'gemini-3.5-flash',
      'gemini-3.8-flash',
      'gemini-flash-latest',
    ];

    if (effectiveComplexity === 'complex') {
      targetModel = 'gemini-3-flash-preview';
      fallbackChain = [
        'gemini-3-flash-preview',
        'gemini-3.5-flash',
        'gemini-3.8-flash',
      ];
    } else if (effectiveComplexity === 'fast') {
      targetModel = 'gemini-3-flash-preview';
      fallbackChain = [
        'gemini-3-flash-preview',
        'gemini-3.5-flash',
        'gemini-flash-latest',
      ];
    } else {
      // general tasks
      targetModel = 'gemini-3-flash-preview';
      fallbackChain = [
        'gemini-3-flash-preview',
        'gemini-3.5-flash',
        'gemini-3.8-flash',
        'gemini-flash-latest',
      ];
    }

    const orderedFallbackChain = this.getCandidateModels(fallbackChain);

    // Build sanitized multi-turn conversation contents adhering to Gemini API requirements
    const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];

    if (Array.isArray(history) && history.length > 0) {
      // Keep up to 14 recent turns to maintain strong context without overflowing token budgets
      const recentHistory = history.slice(-14);

      for (const turn of recentHistory) {
        const rawText = turn.content || turn.text || '';
        const cleanText = typeof rawText === 'string' ? rawText.trim() : String(rawText || '').trim();
        if (!cleanText) continue;

        const role: 'user' | 'model' =
          turn.role === 'model' || turn.role === 'assistant' ? 'model' : 'user';

        // Content array must never start with a model turn
        if (contents.length === 0 && role === 'model') {
          continue;
        }

        // Merge adjacent turns of the same role
        if (contents.length > 0 && contents[contents.length - 1].role === role) {
          contents[contents.length - 1].parts[0].text += `\n\n${cleanText}`;
        } else {
          contents.push({
            role,
            parts: [{ text: cleanText }],
          });
        }
      }
    }

    // Append the latest user message
    const cleanUserMessage = typeof message === 'string' ? message.trim() : String(message || '').trim();
    const finalUserText = cleanUserMessage.length > 0 ? cleanUserMessage : 'Hello, can you help me?';

    if (contents.length > 0 && contents[contents.length - 1].role === 'user') {
      contents[contents.length - 1].parts[0].text += `\n\n${finalUserText}`;
    } else {
      contents.push({
        role: 'user',
        parts: [{ text: finalUserText }],
      });
    }

    let reply = '';
    let modelSuccessfullyUsed = targetModel;
    const chatStartTime = Date.now();
    let lastError: any = null;

    // Try models in sequence with failover
    for (const modelToTry of orderedFallbackChain) {
      if (Date.now() - chatStartTime > 14000) {
        console.info('[Gemini Chatbot] Reached 14s threshold, breaking loop to deliver academic fallback guidance.');
        break;
      }
      try {
        reply = await this.executeWithFailover(async (ai) => {
          const config: any = {
            systemInstruction: `${STRICT_ACADEMIC_MANDATE}\n\n${selectedRole.systemInstruction}`,
            temperature: effectiveComplexity === 'complex' ? 0.2 : effectiveComplexity === 'fast' ? 0.5 : 0.4,
          };

          const response = await ai.models.generateContent({
            model: modelToTry,
            contents,
            config,
          });

          return response.text || '';
        }, { retryOn503: false });

        if (reply && reply.trim().length > 0) {
          modelSuccessfullyUsed = modelToTry;
          break;
        }
      } catch (err: any) {
        lastError = err;
        const msg = (err?.message || '').toLowerCase();
        const status = err?.status || err?.code;
        const is503 = msg.includes('503') || msg.includes('unavailable') || msg.includes('high demand') || status === 503 || status === 'UNAVAILABLE';
        const isRateLimit = msg.includes('429') || msg.includes('quota') || msg.includes('rate limit') || msg.includes('resource_exhausted') || status === 429;
        if (is503) {
          this.markModelHighDemand(modelToTry, 60000);
        } else if (isRateLimit) {
          this.markModelHighDemand(modelToTry, 300000);
        }
        console.info(`[Gemini Chatbot] Notice: Model ${modelToTry} temporarily unavailable, switching to next candidate.`);
      }
    }

    if (!reply || reply.trim().length === 0) {
      modelSuccessfullyUsed = 'unconfigured-offline';
      if (lastError) {
        console.info('[Gemini Chatbot] Using role-specific academic fallback guidance:', lastError?.message || lastError);
      }
      
      const statusNotice = `> **Academic Assistant Notice:** Live AI services are currently unconfigured or offline in this environment. Providing curriculum study guidelines:`;
      // Role-tailored transparent offline fallback responses with honest service status
      if (roleId === 'stem_specialist') {
        reply = `### STEM Reasoning Guide (Offline Mode)\n\n${statusNotice}\n\nRegarding: **"${cleanUserMessage}"**\n\n1. **Axioms & Boundary Conditions**: State all given values and initial conditions in SI units before performing algebraic manipulation.\n2. **Derivation Pathway**: Identify the fundamental governing law (e.g., Conservation of Energy/Momentum, Maxwell's equations, or Binomial theorem).\n3. **Dimensional Consistency**: Verify that the units of the LHS match the RHS at each intermediate step.\n\n*(To enable dynamic multi-step derivations, configure a valid GEMINI_API_KEY).*`;
      } else if (roleId === 'curriculum_creator') {
        reply = `### Faculty Curriculum & Assessment Guide (Offline Mode)\n\n${statusNotice}\n\nRegarding: **"${cleanUserMessage}"**\n\n- **Bloom's Taxonomy Balance**: Structure questions across Knowledge (30%), Application (40%), and Higher-Order Thinking/HOTS (30%).\n- **Marking Scheme**: Provide step-wise marks (1m formula, 2m working/derivation, 1m final answer with SI units).\n- **Remedial Focus**: Identify common pitfalls students encounter in this topic for targeted classroom review.\n\n*(To enable dynamic assessment generation, configure a valid GEMINI_API_KEY).*`;
      } else if (roleId === 'parent_advisor') {
        reply = `### Parent & Student Well-being Guidance (Offline Mode)\n\n${statusNotice}\n\nRegarding: **"${cleanUserMessage}"**\n\n1. **Structured Study Rhythm**: Establish predictable 45-minute focused homework blocks with 10-minute active screen-free breaks.\n2. **Stress Management**: Encourage consistent sleep schedules (8+ hours during exam weeks) and wholesome nutrition.\n3. **Constructive Communication**: Focus on effort, curiosity, and progressive concept mastery rather than raw percentage pressure.\n\n*(Please feel free to connect with subject teachers through the parent portal or school helpline).*`;
      } else if (roleId === 'school_admin') {
        reply = `### Nexus Ranaji English School — Official Notice Outline (Offline Mode)\n\n${statusNotice}\n\n**Subject**: Important Notification regarding "${cleanUserMessage}"\n\n- **Circular Ref**: NRES/ADMIN/${new Date().getFullYear()}/CIRC-08\n- **Action Required**: All faculty, students, and parents are requested to adhere to the notified schedule.\n- **Contact**: School Administration Office, Nexus Ranaji English School.`;
      } else {
        reply = `### Academic Concept Note (GyanMitra — Offline Mode)\n\n${statusNotice}\n\nRegarding your doubt: **"${cleanUserMessage}"**\n\n1. **Identify the Core Principle**: Check the relevant textbook chapter and definition under your standard syllabus.\n2. **Given Information**: Note down all known quantities and the target variable to be computed or explained.\n3. **Step-by-Step Breakdown**: Apply the standard formula, substitute values, and verify the final units.\n\n*(For live interactive AI tutoring, ensure GEMINI_API_KEY is configured in your deployment settings).*`;
      }
    }

    return {
      reply: reply.trim(),
      modelUsed: modelSuccessfullyUsed,
      roleId,
      roleName: selectedRole.name,
      timestamp: new Date().toISOString(),
    };
  }
}

export const geminiPool = new GeminiServicePool();



if (process.env.NODE_ENV === 'production' && (!process.env.JWT_SECRET || process.env.JWT_SECRET.trim().length < 32)) {
  console.error('[FATAL] In production mode, JWT_SECRET environment variable must be set with at least 32 characters.');
  process.exit(1);
}

const JWT_SECRET = (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 32)
  ? process.env.JWT_SECRET.trim()
  : crypto.randomBytes(32).toString('hex');



const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

app.disable('x-powered-by');
app.set('trust proxy', 1);

// Strict CORS Allowlist configuration
const allowedOrigins = new Set([
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
]);
if (process.env.APP_URL) {
  try {
    allowedOrigins.add(new URL(process.env.APP_URL).origin);
  } catch {
    allowedOrigins.add(process.env.APP_URL.replace(/\/$/, ''));
  }
}
if (process.env.CLIENT_URL) {
  try {
    allowedOrigins.add(new URL(process.env.CLIENT_URL).origin);
  } catch {
    allowedOrigins.add(process.env.CLIENT_URL.replace(/\/$/, ''));
  }
}

const corsOptions: cors.CorsOptions = {
  origin: (origin, callback) => {
    // Allow non-browser requests (e.g. mobile native, curl, postman, server-to-server) where Origin header is absent
    if (!origin) return callback(null, true);
    if (allowedOrigins.has(origin)) {
      return callback(null, true);
    }
    // Block untrusted origins by passing false so Access-Control-Allow-Origin is omitted
    return callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'X-Request-Id',
    'Idempotency-Key',
  ],
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// Security Headers Middleware
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  const frameAncestors = process.env.ALLOWED_FRAME_ANCESTORS || '*';
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src 'self' https://fonts.gstatic.com https://cdn.jsdelivr.net data:; img-src 'self' data: blob: https:; connect-src 'self' https: wss: blob: data: https://generativelanguage.googleapis.com; frame-ancestors ${frameAncestors};`
  );
  next();
});

app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));

// Graceful Shutdown & In-Flight Tracking
let isShuttingDown = false;
let inFlightRequests = 0;

// JSON Request Logging & Request ID Middleware
app.use((req, res, next) => {
  if (isShuttingDown) {
    res.setHeader('Connection', 'close');
    return res.status(503).json({ error: 'Server is currently shutting down' });
  }

  inFlightRequests++;
  const requestId = (req.headers['x-request-id'] as string) || `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
  (req as any).requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  const startTime = Date.now();

  res.on('finish', () => {
    inFlightRequests--;
    const durationMs = Date.now() - startTime;
    if (req.path.startsWith('/api')) {
      opsMetrics.recordRequest(res.statusCode, durationMs);
      if (req.method === 'POST' && /^\/api\/exams\/[^/]+\/submit$/.test(req.path)) {
        opsMetrics.recordSubmission(res.statusCode);
      }
    }
    // Log API requests or any error responses as structured JSON (never passwords, bodies, or tokens)
    if (req.path.startsWith('/api') || res.statusCode >= 400) {
      const payload = {
        event: 'HTTP_REQUEST',
        requestId,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: durationMs,
        userId: (req as any).user?.id || null,
      };
      if (res.statusCode >= 500) {
        opsLogger.error(payload);
      } else if (res.statusCode >= 400) {
        opsLogger.warn(payload);
      } else {
        opsLogger.info(payload);
      }
    }
  });

  next();
});

// Reusable Pagination Helper (Max 100 limit enforced)
function parsePagination(req: express.Request, defaultLimit = 50, maxLimit = 100) {
  let limit = parseInt(req.query.limit as string, 10);
  if (isNaN(limit) || limit < 1) {
    limit = defaultLimit;
  }
  if (limit > maxLimit) {
    limit = maxLimit;
  }
  let offset = parseInt(req.query.offset as string, 10);
  if (isNaN(offset) || offset < 0) {
    offset = 0;
  }
  return { limit, offset };
}

function paginateArray<T>(items: T[], req: express.Request, defaultLimit = 50, maxLimit = 100) {
  const { limit, offset } = parsePagination(req, defaultLimit, maxLimit);
  const total = items.length;
  const paginated = items.slice(offset, offset + limit);
  const hasMore = offset + limit < total;
  return {
    items: paginated,
    pagination: {
      total,
      limit,
      offset,
      hasMore,
    },
  };
}

// Dedicated Upload Directory for Storage (supports Railway persistent volume mount via UPLOAD_DIR or default /app/uploads)
const UPLOAD_DIR = process.env.UPLOAD_DIR?.trim()
  ? path.resolve(process.env.UPLOAD_DIR.trim())
  : path.join(process.cwd(), 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) {
  try {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  } catch (err) {
    console.error('Failed to create uploads directory:', err);
  }
}

// Helper to remove local storage file linked to a question or draft
function deleteStorageFileIfLocal(imageUrl?: string) {
  if (!imageUrl) return;
  if (imageUrl.includes('/api/storage/files/')) {
    const filename = imageUrl.split('/api/storage/files/')[1]?.split('?')[0];
    if (filename) {
      const sanitized = path.basename(filename);
      const filepath = path.join(UPLOAD_DIR, sanitized);
      if (fs.existsSync(filepath)) {
        try {
          fs.unlinkSync(filepath);
          console.log(`[Storage] Automatically deleted linked image file: ${sanitized}`);
        } catch (e) {
          console.error('[Storage] Error deleting linked image file:', e);
        }
      }
    }
  }
}

// Initial Seed Data for Nexus Ranaji English School
let academicYears = [
  { id: 'ay-2026-27', name: '2026-2027', isCurrent: true },
  { id: 'ay-2025-26', name: '2025-2026', isCurrent: false },
  { id: 'ay-2024-25', name: '2024-2025', isCurrent: false },
];

let classes: any[] = [
  { id: 'cls-10', name: 'Standard 10 (SSC)', level: 10, archived: false },
  { id: 'cls-9', name: 'Standard 9', level: 9, archived: false },
  { id: 'cls-8', name: 'Standard 8', level: 8, archived: false },
];

let divisions: any[] = [
  { id: 'div-10a', classId: 'cls-10', name: 'Division A', roomNumber: 'Room 201', archived: false },
  { id: 'div-10b', classId: 'cls-10', name: 'Division B', roomNumber: 'Room 202', archived: false },
  { id: 'div-9a', classId: 'cls-9', name: 'Division A', roomNumber: 'Room 105', archived: false },
  { id: 'div-8b', classId: 'cls-8', name: 'Division B', roomNumber: 'Room 102', archived: false },
];

let subjects: any[] = [
  { id: 'sub-phy', name: 'Physics & Applied Science', code: 'SCI-101', icon: 'Atom' },
  { id: 'sub-math', name: 'Advanced Mathematics', code: 'MTH-102', icon: 'Calculator' },
  { id: 'sub-eng', name: 'English Literature & Composition', code: 'ENG-103', icon: 'BookOpen' },
  { id: 'sub-cs', name: 'Computer Science & Logic', code: 'CS-104', icon: 'Cpu' },
  { id: 'sub-soc', name: 'Social Studies & History', code: 'SOC-105', icon: 'Globe' },
];

// Class-specific subject offerings (Different classes have different subjects)
let classSubjects: any[] = [
  // Class 10 Subjects
  { classId: 'cls-10', subjectId: 'sub-phy' },
  { classId: 'cls-10', subjectId: 'sub-math' },
  { classId: 'cls-10', subjectId: 'sub-eng' },
  { classId: 'cls-10', subjectId: 'sub-cs' },
  { classId: 'cls-10', subjectId: 'sub-soc' },
  // Class 9 Subjects (CS, Physics, Math, English)
  { classId: 'cls-9', subjectId: 'sub-cs' },
  { classId: 'cls-9', subjectId: 'sub-phy' },
  { classId: 'cls-9', subjectId: 'sub-math' },
  { classId: 'cls-9', subjectId: 'sub-eng' },
  // Class 8 Subjects (Math, English, Social Studies)
  { classId: 'cls-8', subjectId: 'sub-math' },
  { classId: 'cls-8', subjectId: 'sub-eng' },
  { classId: 'cls-8', subjectId: 'sub-soc' },
];

// Seed Users: 4 Production Institutional Accounts
let users: any[] = [
  {
    id: 'usr-admin',
    name: 'Super Administrator',
    username: 'admin',
    email: 'admin@nexusrana.edu',
    phone: '+91 98201 11000',
    role: 'superadmin',
    employeeId: 'NRES-DIR-001',
    password: '$2b$10$2cTocYt1eQUGySirWHDzf.Li.wyxetCx54GUOGHvtZkupRqaqZd0G',
    createdAt: '2026-01-01T00:00:00.000Z',
    mustChangePassword: false,
  },
  {
    id: 'usr-teacher-demo',
    name: 'Faculty Teacher',
    username: 'teacher.demo',
    email: 'teacher.demo@nexusrana.edu',
    phone: '+91 98201 22334',
    role: 'teacher',
    employeeId: 'NRES-FAC-101',
    password: '$2b$10$3CB7OlVS0mqgLtMfID4Vbe5Pveh4U7XFYsGdvO6RORRN5Grx5nQIi',
    assignedSubjects: [
      { classId: 'cls-10', divisionId: 'div-10a', subjectId: 'sub-phy' },
      { classId: 'cls-10', divisionId: 'div-10a', subjectId: 'sub-math' },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    mustChangePassword: false,
  },
  {
    id: 'usr-parent-demo',
    name: 'Demo Parent',
    username: 'parent.demo',
    email: 'parent.demo@nexusrana.edu',
    phone: '+91 98201 44521',
    role: 'parent',
    password: '$2b$10$l8QjyfzuQ5pTB.CD3DXjteOs2Kg4zM4IRP4lylMYn5f6C19LEsi1.',
    childrenIds: ['usr-student-demo'],
    createdAt: '2026-01-01T00:00:00.000Z',
    mustChangePassword: false,
  },
  {
    id: 'usr-student-demo',
    name: 'Demo Student',
    username: 'student.demo',
    email: 'student.demo@student.nexusrana.edu',
    phone: '+91 98201 44521',
    role: 'student',
    rollNo: '1',
    classId: 'cls-10',
    divisionId: 'div-10a',
    parentId: 'usr-parent-demo',
    password: '$2b$10$hIlywddB7lY3.W9nSTY3wuqlh.h7dDJUbFncQjzezqNdq6ycvPDle',
    bonusPoints: 100,
    createdAt: '2026-01-01T00:00:00.000Z',
    mustChangePassword: false,
  },
];

// Per-User Isolated AI Tutor Conversation Threads (Max 3 threads per user auto-pruned)
interface AIMessage {
  id: string;
  role: 'user' | 'model';
  content: string;
  timestamp: string;
  modelUsed?: string;
  suggestedFollowUps?: string[];
}

interface AIConversationThread {
  id: string;
  userId: string;
  title: string;
  roleId: string;
  subject?: string;
  createdAt: string;
  updatedAt: string;
  messages: AIMessage[];
}

let aiThreads: AIConversationThread[] = [
  {
    id: 'thread-seed-aarav-1',
    userId: 'usr-stud-1',
    title: 'Newton’s Second Law & Momentum',
    roleId: 'academic_tutor',
    subject: 'Physics',
    createdAt: new Date(Date.now() - 3600 * 1000 * 24).toISOString(),
    updatedAt: new Date(Date.now() - 3600 * 1000 * 24).toISOString(),
    messages: [
      {
        id: 'msg-1',
        role: 'user',
        content: 'How do I derive F = ma from momentum?',
        timestamp: '10:15 AM',
      },
      {
        id: 'msg-2',
        role: 'model',
        content: 'Newton’s Second Law states that the rate of change of momentum of a body is directly proportional to the applied unbalanced force.\n\n$$\\text{Momentum } p = m \\cdot v$$\n$$\\frac{dp}{dt} = m \\frac{dv}{dt} = m \\cdot a$$\n\nTherefore, $F = k \\cdot m \\cdot a$. In SI units, $k = 1$, giving $F = ma$.',
        timestamp: '10:15 AM',
        modelUsed: 'gemini-3.8-flash',
      },
    ],
  },
  {
    id: 'thread-seed-aarav-2',
    userId: 'usr-stud-1',
    title: 'Quadratic Formula Derivation',
    roleId: 'academic_tutor',
    subject: 'Mathematics',
    createdAt: new Date(Date.now() - 3600 * 1000 * 12).toISOString(),
    updatedAt: new Date(Date.now() - 3600 * 1000 * 12).toISOString(),
    messages: [
      {
        id: 'msg-3',
        role: 'user',
        content: 'Can you show me completing the square for ax^2 + bx + c = 0?',
        timestamp: '02:30 PM',
      },
      {
        id: 'msg-4',
        role: 'model',
        content: 'Certainly! Starting with $ax^2 + bx + c = 0$:\n\n1. Divide by $a$: $x^2 + \\frac{b}{a}x = -\\frac{c}{a}$\n2. Add $\\left(\\frac{b}{2a}\\right)^2$ to both sides:\n$$\\left(x + \\frac{b}{2a}\\right)^2 = \\frac{b^2 - 4ac}{4a^2}$$\n3. Taking square roots gives:\n$$x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$',
        timestamp: '02:31 PM',
        modelUsed: 'gemini-3.8-flash',
      },
    ],
  },
];

// Helper to strictly enforce 3-conversation limit per user (deletes oldest 4th+ thread)
function enforceUserThreadRetention(userId: string) {
  if (!userId) return;
  const userThreadItems = aiThreads
    .filter((t) => t.userId === userId)
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

  if (userThreadItems.length > 3) {
    const toDeleteIds = new Set(userThreadItems.slice(3).map((t) => t.id));
    aiThreads = aiThreads.filter((t) => !toDeleteIds.has(t.id));
  }
}

// Centralized Question Bank (Organized Class-wise and Chapter-wise)
let questionBank: any[] = [
  {
    id: 'qb-1',
    text: 'According to Newton’s Second Law of Motion, what is the mathematical formula for force?',
    type: 'single',
    options: [
      { id: 'opt-1', text: '$F = \\frac{m}{a}$' },
      { id: 'opt-2', text: '$F = m \\cdot a$' },
      { id: 'opt-3', text: '$F = m \\cdot v^2$' },
      { id: 'opt-4', text: '$F = \\frac{1}{2} m \\cdot a$' },
    ],
    correctAnswer: 'opt-2',
    explanation: 'Newton’s second law states that Force equals mass multiplied by acceleration: $F = ma$.',
    points: 10,
    subjectId: 'sub-phy',
    classId: 'cls-10',
    chapterName: 'Chapter 1: Laws of Motion & Momentum',
    inQuestionBank: true,
  },
  {
    id: 'qb-2',
    text: 'Analyze the circuit diagram below. Which of the following components are connected in parallel?',
    type: 'multi',
    options: [
      { id: 'opt-1', text: 'Resistor R1 and Resistor R2' },
      { id: 'opt-2', text: 'Voltmeter across R1' },
      { id: 'opt-3', text: 'Ammeter in main line' },
      { id: 'opt-4', text: 'Battery supply terminal' },
    ],
    correctAnswer: ['opt-1', 'opt-2'],
    explanation: 'Resistors R1 and R2 branch from the same nodes, and the voltmeter is placed in parallel to measure potential drop.',
    points: 15,
    imageUrl: 'https://images.unsplash.com/photo-1581092160607-ee22621dd758?w=800&auto=format&fit=crop&q=80',
    subjectId: 'sub-phy',
    classId: 'cls-10',
    chapterName: 'Chapter 2: Electricity & Ohm’s Law',
    inQuestionBank: true,
  },
  {
    id: 'qb-3',
    text: 'Light travels faster in water than in a vacuum. (True or False)',
    type: 'true_false',
    options: [
      { id: 'opt-true', text: 'True' },
      { id: 'opt-false', text: 'False' },
    ],
    correctAnswer: 'opt-false',
    explanation: 'The speed of light is highest in a vacuum (approx 3×10⁸ m/s) and decreases in denser optical media like water due to refraction.',
    points: 10,
    subjectId: 'sub-phy',
    classId: 'cls-9',
    chapterName: 'Chapter 1: Reflection & Refraction of Light',
    inQuestionBank: true,
  },
  {
    id: 'qb-4',
    text: 'What is the discriminant of the quadratic equation $ax^2 + bx + c = 0$?',
    type: 'single',
    options: [
      { id: 'opt-1', text: '$\\Delta = b^2 - 4ac$' },
      { id: 'opt-2', text: '$\\Delta = b^2 + 4ac$' },
      { id: 'opt-3', text: '$\\Delta = \\frac{2a}{-b}$' },
      { id: 'opt-4', text: '$\\Delta = 4ab - c^2$' },
    ],
    correctAnswer: 'opt-1',
    explanation: 'The discriminant determines the nature of roots: $\\Delta = b^2 - 4ac$. The quadratic formula is $x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$.',
    points: 10,
    subjectId: 'sub-math',
    classId: 'cls-10',
    chapterName: 'Chapter 2: Quadratic Equations & Polynomials',
    inQuestionBank: true,
  },
  {
    id: 'qb-5',
    text: 'Which of the following numbers are prime numbers? (Select all that apply)',
    type: 'multi',
    options: [
      { id: 'opt-1', text: '29' },
      { id: 'opt-2', text: '37' },
      { id: 'opt-3', text: '51' },
      { id: 'opt-4', text: '97' },
    ],
    correctAnswer: ['opt-1', 'opt-2', 'opt-4'],
    explanation: '51 is divisible by 3 (3 × 17 = 51). 29, 37, and 97 are prime numbers.',
    points: 15,
    subjectId: 'sub-math',
    classId: 'cls-8',
    chapterName: 'Chapter 1: Number Systems & Factors',
    inQuestionBank: true,
  },
  {
    id: 'qb-6',
    text: 'Binary search operates in O(log n) time complexity on a sorted array.',
    type: 'true_false',
    options: [
      { id: 'opt-true', text: 'True' },
      { id: 'opt-false', text: 'False' },
    ],
    correctAnswer: 'opt-true',
    explanation: 'Binary search halves the search space at each comparison, achieving logarithmic time complexity.',
    points: 10,
    subjectId: 'sub-cs',
    classId: 'cls-9',
    chapterName: 'Chapter 3: Algorithms & Time Complexity',
    inQuestionBank: true,
  },
];

// Rolling Audit Queues (Last 500 Logins, Last 500 Window Blur Logs, Last 50 Deleted Credentials)
let loginAudits: any[] = [
  {
    id: 'log-1',
    timestamp: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
    userId: 'usr-admin-1',
    userName: 'Dr. R. K. Deshmukh',
    role: 'superadmin',
    identifier: 'admin',
    ipAddress: '192.168.1.104',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122.0',
    status: 'Success',
  },
  {
    id: 'log-2',
    timestamp: new Date(Date.now() - 32 * 60 * 1000).toISOString(),
    userId: 'usr-teach-1',
    userName: 'Prof. Vikram Sharma',
    role: 'teacher',
    identifier: 'teacher.sharma',
    ipAddress: '192.168.1.112',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    status: 'Success',
  },
  {
    id: 'log-3',
    timestamp: new Date(Date.now() - 55 * 60 * 1000).toISOString(),
    userId: 'usr-stud-1',
    userName: 'Aarav Sharma',
    role: 'student',
    identifier: 'NRES-10A-01',
    ipAddress: '192.168.1.189',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/121.0',
    status: 'Success',
  },
  {
    id: 'log-4',
    timestamp: new Date(Date.now() - 80 * 60 * 1000).toISOString(),
    userName: 'Unauthorized Guest',
    role: 'unauthenticated',
    identifier: 'unknown.portal.test',
    ipAddress: '192.168.1.205',
    userAgent: 'Mozilla/5.0 (Linux; Android 14)',
    status: 'Failed',
    failureReason: 'Invalid school credentials or unregistered username',
  },
  {
    id: 'log-5',
    timestamp: new Date(Date.now() - 110 * 60 * 1000).toISOString(),
    userId: 'usr-parent-1',
    userName: 'Mr. Rajesh Sharma',
    role: 'parent',
    identifier: 'parent.sharma',
    ipAddress: '192.168.1.144',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_3)',
    status: 'Success',
  },
];

let cheatingAudits: any[] = [
  {
    id: 'cht-1',
    timestamp: new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString(),
    studentId: 'usr-stud-2',
    studentName: 'Rohan Patel',
    studentRollNo: 'NRES-10A-02',
    examId: 'exam-past-1',
    examTitle: 'Unit Test 1: Shakespearean Drama & Grammar Foundations',
    violationCount: 1,
    actionTaken: 'Warning 1',
    details: 'Browser window blur recorded (1 strike). Student switched away from active exam window.',
  },
  {
    id: 'cht-2',
    timestamp: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
    studentId: 'usr-stud-x1',
    studentName: 'Vivek Kulkarni',
    studentRollNo: 'NRES-10B-14',
    examId: 'exam-past-1',
    examTitle: 'Unit Test 1: Shakespearean Drama & Grammar Foundations',
    violationCount: 3,
    actionTaken: 'Flagged & Force-Submitted',
    details: 'Exceeded maximum allowable focus loss warnings. Exam terminated automatically by window blur guard.',
  },
  {
    id: 'cht-3',
    timestamp: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    studentId: 'usr-stud-1',
    studentName: 'Aarav Sharma',
    studentRollNo: 'NRES-10A-01',
    examId: 'exam-up-1',
    examTitle: 'Standard 10 Mathematics: Trigonometry & Quadratic Roots',
    violationCount: 1,
    actionTaken: 'Warning 1',
    details: 'Alt-Tab key sequence registered. Secondary desktop display blur intercepted.',
  },
];

let deletedCredentialAudits: any[] = [
  {
    id: 'del-1',
    timestamp: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    deletedUserId: 'usr-fac-temp-9',
    deletedUserName: 'Sanjay Deshmukh (Visiting Lecturer)',
    role: 'teacher',
    identifier: 'NRES-FAC-088',
    deletedBy: 'Dr. R. K. Deshmukh (Super Admin)',
    reason: 'Guest lecture semester tenure ended',
  },
  {
    id: 'del-2',
    timestamp: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
    deletedUserId: 'usr-stud-arch-12',
    deletedUserName: 'Karan Mehra (Alumnus)',
    role: 'student',
    identifier: 'NRES-10A-99',
    deletedBy: 'Dr. R. K. Deshmukh (Super Admin)',
    reason: 'School leaving certificate issued',
  },
];

// Institutional Notice Board (strictly auto-pruned to the latest 4 messages)
let schoolNotices: any[] = [
  {
    id: 'ntc-1',
    title: 'Standard 10 SSC Preliminary Examination Schedule Released',
    content: 'The official schedule for standard 10 preliminary online mock exams is published. All candidates must log in 15 minutes before the exam window and ensure uninterrupted camera and full-screen connectivity.',
    category: 'Exam Schedule',
    targetAudience: 'All',
    authorName: 'Dr. R. K. Deshmukh',
    authorRole: 'superadmin',
    createdAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
  },
  {
    id: 'ntc-2',
    title: 'Zero Tolerance Policy on Window Blur & External Tab Switching',
    content: 'Students are cautioned that the online examination system automatically logs browser focus blurs. Exceeding 2 blur infractions leads to immediate auto-submission and a malpractice flag on the institutional record.',
    category: 'Urgent Alert',
    targetAudience: 'Students',
    authorName: 'Prof. Vikram Sharma',
    authorRole: 'teacher',
    createdAt: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
  },
  {
    id: 'ntc-3',
    title: 'Parent-Teacher Communication Portal & Answer Key Review Window',
    content: 'Parents are invited to review test performance, unlocked model answers, and teacher feedback directly through the Student Performance tab and Helpdesk messaging system.',
    category: 'General Announcement',
    targetAudience: 'Parents',
    authorName: 'Dr. R. K. Deshmukh',
    authorRole: 'superadmin',
    createdAt: new Date(Date.now() - 48 * 3600 * 1000).toISOString(),
  },
  {
    id: 'ntc-4',
    title: 'Physics Mechanics Formula Guide & Solved Exemplars Uploaded',
    content: 'Prof. Vikram Sharma has uploaded comprehensive revision notes and MIT interactive circuit simulation links to the Study Materials repository for Standard 10 Division A & B.',
    category: 'Academic Notice',
    targetAudience: 'Students',
    authorName: 'Prof. Vikram Sharma',
    authorRole: 'teacher',
    createdAt: new Date(Date.now() - 72 * 3600 * 1000).toISOString(),
  },
];

// Academic Standing & Badge Threshold Configurations
let academicConfig: any = {
  bronzeMinPercentage: 60,
  silverMinPercentage: 75,
  goldMinPercentage: 90,
  courseCompletionCriteria: { ...DEFAULT_COURSE_COMPLETION_CRITERIA },
  testBadges: [
    { id: 'tb-1', name: 'Centurion (100%)', minPercentage: 100, description: 'Flawless 100% score on unit or term assessment', iconName: 'Crown' },
    { id: 'tb-2', name: 'Prodigy (90%+)', minPercentage: 90, description: 'Achieved 90% or higher in subject test', iconName: 'Star' },
    { id: 'tb-3', name: 'Merit Scholar (75%+)', minPercentage: 75, description: 'Distinction score of 75% or higher', iconName: 'Award' },
    { id: 'tb-4', name: 'Credit Scholar (60%+)', minPercentage: 60, description: 'Solid academic score of 60% or higher', iconName: 'CheckCircle' },
  ],
  overallBadges: [
    { id: 'ob-1', name: 'Academic Titan', criteriaType: 'bonusPoints', thresholdValue: 250, description: 'Accumulated 250+ institutional bonus points', iconName: 'Zap' },
    { id: 'ob-2', name: 'Valedictorian Circle', criteriaType: 'topRank', thresholdValue: 3, description: 'Ranks in Top 3 annual positions across standards', iconName: 'Trophy' },
    { id: 'ob-3', name: 'Consistent Achiever', criteriaType: 'averageScore', thresholdValue: 80, description: 'Maintains 80%+ cumulative average across all tests', iconName: 'TrendingUp' },
  ],
  standingTiers: [
    { id: 'st-1', tierName: 'Summa Cum Laude / High Distinction', minAveragePercentage: 90, color: 'emerald', badgeLabel: 'Tier I: High Distinction' },
    { id: 'st-2', tierName: 'First Class with Distinction', minAveragePercentage: 75, color: 'blue', badgeLabel: 'Tier II: Distinction' },
    { id: 'st-3', tierName: 'First Class', minAveragePercentage: 60, color: 'amber', badgeLabel: 'Tier III: First Class' },
    { id: 'st-4', tierName: 'Second Class / Pass', minAveragePercentage: 40, color: 'slate', badgeLabel: 'Tier IV: Satisfactory Pass' },
  ]
};

let issuedCertificatesStore: IssuedCertificateRecord[] = [];
let studentBadgesStore: any[] = [];
let platformAuditLogsStore: any[] = [];
let examChapterMetaStore: Record<string, { chapterNumber?: string; chapterName?: string; allowedAttempts?: number; aiGenerated?: boolean }> = {};
let phase8SchemaEnsured = false;
let phase9SchemaEnsured = false;
let authorizedSchoolRecordsStore: Array<{
  id: string;
  recordType: 'student' | 'teacher';
  identifier: string;
  expectedName?: string | null;
  classId?: string | null;
  divisionId?: string | null;
  verificationHint?: string | null;
  createdAt: string;
}> = [];
let userControlMetaStore: Record<string, { accountStatus: 'active' | 'pending' | 'rejected' | 'suspended' | 'inactive'; statusReason?: string | null; tokenVersion: number }> = {};

async function ensurePhase9Schema(): Promise<void> {
  if (!isPostgresMode() || phase9SchemaEnsured) return;
  try {
    await pool.query(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS account_status TEXT NOT NULL DEFAULT 'active',
        ADD COLUMN IF NOT EXISTS status_reason TEXT,
        ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1;
      CREATE TABLE IF NOT EXISTS authorized_school_records (
        id TEXT PRIMARY KEY,
        record_type TEXT NOT NULL CHECK (record_type IN ('student', 'teacher')),
        identifier TEXT NOT NULL,
        expected_name TEXT,
        class_id TEXT REFERENCES classes(id) ON DELETE SET NULL,
        division_id TEXT REFERENCES divisions(id) ON DELETE SET NULL,
        verification_hint TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (record_type, identifier)
      );
    `);
    phase9SchemaEnsured = true;
  } catch (err) {
    console.warn('[Phase9 Schema] Warning ensuring Phase 9 tables:', err);
  }
}

let phase10SchemaEnsured = false;
const SCHOOL_TIMEZONE = process.env.SCHOOL_TIMEZONE || 'Asia/Kolkata';

function formatSchoolDateTime(isoOrDate?: string | Date | null): string {
  if (!isoOrDate) return 'scheduled window';
  try {
    const d = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
    if (Number.isNaN(d.getTime())) return 'scheduled window';
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: SCHOOL_TIMEZONE,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(d);
  } catch {
    return new Date(isoOrDate).toUTCString();
  }
}

async function ensurePhase10Schema(): Promise<void> {
  if (!isPostgresMode() || phase10SchemaEnsured) return;
  try {
    await pool.query(`
      ALTER TABLE school_notices
        ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'approved',
        ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal',
        ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS class_id TEXT,
        ADD COLUMN IF NOT EXISTS division_id TEXT,
        ADD COLUMN IF NOT EXISTS subject_id TEXT,
        ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS attachment_name TEXT,
        ADD COLUMN IF NOT EXISTS attachment_url TEXT,
        ADD COLUMN IF NOT EXISTS reviewed_by TEXT,
        ADD COLUMN IF NOT EXISTS review_note TEXT,
        ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS can_publish_school_notices BOOLEAN NOT NULL DEFAULT FALSE;
      CREATE TABLE IF NOT EXISTS notice_reads (
        notice_id TEXT NOT NULL REFERENCES school_notices(id) ON DELETE CASCADE,
        user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        read_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (notice_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_school_notices_status ON school_notices(status);
      CREATE INDEX IF NOT EXISTS idx_notice_reads_user ON notice_reads(user_id);
    `);
    phase10SchemaEnsured = true;
  } catch (err) {
    console.warn('[Phase10 Schema] Warning ensuring Phase 10 tables:', err);
  }
}

async function getUserControlMeta(userId: string): Promise<{
  accountStatus: 'active' | 'pending' | 'rejected' | 'suspended' | 'inactive';
  statusReason: string | null;
  tokenVersion: number;
}> {
  if (isPostgresMode()) {
    await ensurePhase9Schema();
    const res = await pool.query<{ account_status: string; status_reason: string | null; token_version: number }>(
      `SELECT COALESCE(account_status, 'active') AS account_status, status_reason, COALESCE(token_version, 1) AS token_version
       FROM users WHERE id = $1 LIMIT 1`,
      [userId]
    );
    const row = res.rows[0];
    if (row) {
      return {
        accountStatus: (row.account_status as any) || 'active',
        statusReason: row.status_reason ?? null,
        tokenVersion: Number(row.token_version ?? 1) || 1,
      };
    }
  }
  const u = users.find((x) => x.id === userId);
  const mem = userControlMetaStore[userId];
  return {
    accountStatus: (u?.accountStatus || mem?.accountStatus || 'active') as any,
    statusReason: u?.statusReason ?? mem?.statusReason ?? null,
    tokenVersion: Number(u?.tokenVersion ?? mem?.tokenVersion ?? 1) || 1,
  };
}

async function updateUserControlMeta(
  userId: string,
  patch: {
    accountStatus?: 'active' | 'pending' | 'rejected' | 'suspended' | 'inactive';
    statusReason?: string | null;
    incrementTokenVersion?: boolean;
  }
): Promise<{ accountStatus: string; statusReason: string | null; tokenVersion: number }> {
  if (isPostgresMode()) {
    await ensurePhase9Schema();
    const cur = await getUserControlMeta(userId);
    const nextStatus = patch.accountStatus ?? cur.accountStatus;
    const nextReason = patch.statusReason !== undefined ? patch.statusReason : cur.statusReason;
    const res = await pool.query<{ account_status: string; status_reason: string | null; token_version: number }>(
      `UPDATE users
       SET account_status = $1,
           status_reason = $2,
           token_version = COALESCE(token_version, 1) + $3,
           updated_at = NOW()
       WHERE id = $4
       RETURNING account_status, status_reason, token_version`,
      [nextStatus, nextReason, patch.incrementTokenVersion ? 1 : 0, userId]
    );
    const row = res.rows[0];
    return {
      accountStatus: row?.account_status || nextStatus,
      statusReason: row?.status_reason ?? nextReason,
      tokenVersion: Number(row?.token_version ?? cur.tokenVersion) || 1,
    };
  }
  const u = users.find((x) => x.id === userId);
  const cur = await getUserControlMeta(userId);
  const nextStatus = patch.accountStatus ?? cur.accountStatus;
  const nextReason = patch.statusReason !== undefined ? patch.statusReason : cur.statusReason;
  const nextTv = cur.tokenVersion + (patch.incrementTokenVersion ? 1 : 0);
  userControlMetaStore[userId] = { accountStatus: nextStatus as any, statusReason: nextReason, tokenVersion: nextTv };
  if (u) {
    u.accountStatus = nextStatus;
    u.statusReason = nextReason;
    u.tokenVersion = nextTv;
    saveStateToDisk();
  }
  return { accountStatus: nextStatus, statusReason: nextReason, tokenVersion: nextTv };
}

async function ensurePhase8Schema(): Promise<void> {
  if (!isPostgresMode() || phase8SchemaEnsured) return;
  try {
    await pool.query(`
      ALTER TABLE exams
        ADD COLUMN IF NOT EXISTS chapter_number TEXT,
        ADD COLUMN IF NOT EXISTS chapter_name TEXT,
        ADD COLUMN IF NOT EXISTS allowed_attempts INTEGER NOT NULL DEFAULT 1,
        ADD COLUMN IF NOT EXISTS source_material_id TEXT,
        ADD COLUMN IF NOT EXISTS ai_generated BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE academic_config
        ADD COLUMN IF NOT EXISTS course_completion_criteria JSONB NOT NULL DEFAULT '{"minExamsPerSubject": 2, "minAveragePercentage": 60, "minPassRate": 100}'::jsonb;
      CREATE TABLE IF NOT EXISTS student_badges (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        student_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        badge_code TEXT NOT NULL,
        badge_name TEXT NOT NULL,
        tier TEXT NOT NULL CHECK (tier IN ('Bronze', 'Silver', 'Gold', 'Diamond')),
        category TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        exam_id TEXT REFERENCES exams(id) ON DELETE SET NULL,
        subject_id TEXT REFERENCES subjects(id) ON DELETE SET NULL,
        percentage NUMERIC(5, 2),
        awarded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS completion_certificates (
        id TEXT PRIMARY KEY,
        certificate_code TEXT NOT NULL UNIQUE,
        student_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        subject_id TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
        class_id TEXT REFERENCES classes(id) ON DELETE SET NULL,
        completed_exams_count INTEGER NOT NULL CHECK (completed_exams_count > 0),
        average_percentage NUMERIC(5, 2) NOT NULL,
        criteria_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
        issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (student_id, subject_id)
      );
      CREATE TABLE IF NOT EXISTS platform_audit_logs (
        id TEXT PRIMARY KEY,
        occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        actor_id TEXT,
        actor_role TEXT,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        details JSONB NOT NULL DEFAULT '{}'::jsonb
      );
    `);
    phase8SchemaEnsured = true;
  } catch (err) {
    console.warn('[Phase8 Schema] Warning ensuring Phase 8 tables:', err);
  }
}

async function recordPlatformAudit(entry: {
  actorId?: string | null;
  actorRole?: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  details?: Record<string, any>;
}): Promise<void> {
  const id = `paud-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const cleanDetails = entry.details ? { ...entry.details } : {};
  delete cleanDetails.password;
  delete cleanDetails.passwordHash;
  delete cleanDetails.token;

  if (isPostgresMode()) {
    try {
      await ensurePhase8Schema();
      await pool.query(
        `INSERT INTO platform_audit_logs (id, actor_id, actor_role, action, target_type, target_id, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [
          id,
          entry.actorId || null,
          entry.actorRole || null,
          entry.action,
          entry.targetType,
          entry.targetId || null,
          JSON.stringify(cleanDetails),
        ]
      );
      return;
    } catch (err) {
      console.warn('[Platform Audit] Failed PG insert:', err);
    }
  }
  platformAuditLogsStore.unshift({
    id,
    occurredAt: new Date().toISOString(),
    actorId: entry.actorId || null,
    actorRole: entry.actorRole || null,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId || null,
    details: cleanDetails,
  });
}

async function syncAndGetStudentHonors(studentId: string) {
  if (isPostgresMode()) {
    await ensurePhase8Schema();
    const repos = runtimeStorage.getRepositories();
    const [student, subsRes, examsRes, subjectsRes, cfg] = await Promise.all([
      repos.userAuth.findById(studentId),
      repos.attemptsAndSubmissions.listSubmissions({ studentId }, { page: 1, limit: 1000 }),
      repos.exams.listExams({}, { page: 1, limit: 1000 }),
      repos.academicStructure.listSubjects(),
      repos.academicStructure.getAcademicConfig().catch(() => academicConfig),
    ]);
    const certsRes = await pool.query(
      `SELECT id, certificate_code, student_id, subject_id, class_id, completed_exams_count, average_percentage, criteria_snapshot, issued_at
       FROM completion_certificates WHERE student_id = $1 ORDER BY issued_at DESC`,
      [studentId]
    );
    const existingCertificates: IssuedCertificateRecord[] = certsRes.rows.map((r: any) => ({
      id: r.id,
      certificateCode: r.certificate_code,
      studentId: r.student_id,
      subjectId: r.subject_id,
      classId: r.class_id,
      completedExamsCount: Number(r.completed_exams_count),
      averagePercentage: Number(r.average_percentage),
      criteriaSnapshot: r.criteria_snapshot || DEFAULT_COURSE_COMPLETION_CRITERIA,
      issuedAt: r.issued_at instanceof Date ? r.issued_at.toISOString() : String(r.issued_at),
    }));

    const examsById = new Map<string, any>(
      examsRes.items.map((e: any) => [
        e.id,
        {
          id: e.id,
          title: e.title,
          subjectId: e.subjectId,
          chapterName: e.chapterName || examChapterMetaStore[e.id]?.chapterName,
          chapterNumber: e.chapterNumber || examChapterMetaStore[e.id]?.chapterNumber,
        },
      ])
    );
    const subjectsById = new Map<string, { id: string; name: string }>(
      subjectsRes.map((s: any) => [s.id, { id: s.id, name: s.name }])
    );

    const cfgRowRes = await pool.query(
      `SELECT course_completion_criteria FROM academic_config WHERE id = 'default' LIMIT 1`
    ).catch(() => ({ rows: [] as any[] }));
    const mergedConfig = {
      ...academicConfig,
      ...(cfg || {}),
      courseCompletionCriteria: normalizeCourseCriteria(
        cfgRowRes.rows[0]?.course_completion_criteria || (cfg as any)?.courseCompletionCriteria || academicConfig.courseCompletionCriteria
      ),
    };

    const result = evaluateStudentHonors({
      studentId,
      classId: student?.classId || null,
      submissions: subsRes.items,
      examsById,
      subjectsById,
      existingCertificates,
      config: mergedConfig,
    });

    for (const badge of result.earnedBadges) {
      await pool.query(
        `INSERT INTO student_badges (id, dedupe_key, student_id, badge_code, badge_name, tier, category, description, exam_id, subject_id, percentage, awarded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (dedupe_key) DO NOTHING`,
        [
          `bdg-${crypto.randomUUID()}`,
          `${studentId}:${badge.dedupeKey}`,
          studentId,
          badge.badgeCode,
          badge.badgeName,
          badge.tier,
          badge.category,
          badge.description,
          badge.examId,
          badge.subjectId,
          badge.percentage,
          badge.awardedAt,
        ]
      );
    }

    for (const cert of result.newlyEligibleCertificates) {
      const ins = await pool.query(
        `INSERT INTO completion_certificates (id, certificate_code, student_id, subject_id, class_id, completed_exams_count, average_percentage, criteria_snapshot, issued_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
         ON CONFLICT (student_id, subject_id) DO NOTHING
         RETURNING id`,
        [
          cert.id,
          cert.certificateCode,
          cert.studentId,
          cert.subjectId,
          cert.classId || null,
          cert.completedExamsCount,
          cert.averagePercentage,
          JSON.stringify(cert.criteriaSnapshot),
          cert.issuedAt,
        ]
      );
      if ((ins.rowCount ?? 0) > 0) {
        await recordPlatformAudit({
          actorId: studentId,
          actorRole: 'system',
          action: 'certificate_issued',
          targetType: 'completion_certificate',
          targetId: cert.id,
          details: { subjectId: cert.subjectId, certificateCode: cert.certificateCode, averagePercentage: cert.averagePercentage },
        });
      }
    }

    return {
      ...result,
      criteria: mergedConfig.courseCompletionCriteria,
    };
  }

  // JSON-mode fallback
  const student = users.find((u) => u.id === studentId);
  const subs = submissions.filter((s) => s.studentId === studentId);
  const examsById = new Map<string, any>(
    exams.map((e) => [
      e.id,
      {
        id: e.id,
        title: e.title,
        subjectId: e.subjectId,
        chapterName: e.chapterName,
        chapterNumber: e.chapterNumber,
      },
    ])
  );
  const subjectsById = new Map<string, { id: string; name: string }>(
    subjects.map((s) => [s.id, { id: s.id, name: s.name }])
  );
  const existingCertificates = issuedCertificatesStore.filter((c) => c.studentId === studentId);
  const result = evaluateStudentHonors({
    studentId,
    classId: student?.classId || null,
    submissions: subs,
    examsById,
    subjectsById,
    existingCertificates,
    config: academicConfig,
  });

  for (const badge of result.earnedBadges) {
    const key = `${studentId}:${badge.dedupeKey}`;
    if (!studentBadgesStore.some((b) => b.dedupeKey === key)) {
      studentBadgesStore.push({ id: `bdg-${crypto.randomUUID()}`, dedupeKey: key, studentId, ...badge });
    }
  }
  for (const cert of result.newlyEligibleCertificates) {
    if (!issuedCertificatesStore.some((c) => c.studentId === studentId && c.subjectId === cert.subjectId)) {
      issuedCertificatesStore.push(cert);
      await recordPlatformAudit({
        actorId: studentId,
        actorRole: 'system',
        action: 'certificate_issued',
        targetType: 'completion_certificate',
        targetId: cert.id,
        details: { subjectId: cert.subjectId, certificateCode: cert.certificateCode },
      });
    }
  }

  return {
    ...result,
    criteria: normalizeCourseCriteria(academicConfig.courseCompletionCriteria),
  };
}

// Centralized School Notifications (Results, Deadlines, Announcements)
let appNotifications: any[] = [
  {
    id: 'notif-1',
    title: 'New Exam Result: Mathematics Unit Assessment 1',
    message: 'Results have been published! Aarav Sharma scored 46/50 (92% - Grade A1 Outstanding) with zero integrity infractions.',
    category: 'result',
    targetRole: 'all',
    targetUserId: 'usr-stud-1',
    linkTab: 'exams',
    linkId: 'ex-math-101',
    metadata: {
      score: 46,
      totalMarks: 50,
      percentage: 92,
      subjectName: 'Mathematics',
      teacherName: 'Prof. Vikram Sharma',
      urgency: 'normal',
    },
    timestamp: new Date(Date.now() - 35 * 60 * 1000).toISOString(),
    read: false,
  },
  {
    id: 'notif-2',
    title: 'Upcoming Deadline: Science & Physics Mid-Term Assessment',
    message: 'Online CBT examination begins tomorrow at 10:00 AM. 45-minute countdown timer with window blur proctoring active.',
    category: 'deadline',
    targetRole: 'all',
    linkTab: 'exams',
    metadata: {
      dueDate: 'Tomorrow, 10:00 AM',
      urgency: 'high',
      subjectName: 'Science & Physics',
    },
    timestamp: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    read: false,
  },
  {
    id: 'notif-3',
    title: 'Teacher Announcement: Physics Revision Notes Uploaded',
    message: 'Prof. Vikram Sharma published comprehensive revision notes and solved 5-year board exemplars in the Study Notes section.',
    category: 'announcement',
    targetRole: 'all',
    linkTab: 'materials',
    metadata: {
      teacherName: 'Prof. Vikram Sharma',
      subjectName: 'Science & Physics',
    },
    timestamp: new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString(),
    read: false,
  },
  {
    id: 'notif-4',
    title: 'Ward Result Alert: Aarav Sharma Scored 92%',
    message: 'Mathematics Mid-Term evaluated. Performance standing: Diamond Scholar Tier I. Answer sheet and question analysis now available.',
    category: 'result',
    targetRole: 'parent',
    targetUserId: 'usr-stud-1',
    linkTab: 'submissions',
    linkId: 'ex-math-101',
    metadata: {
      percentage: 92,
      subjectName: 'Mathematics',
    },
    timestamp: new Date(Date.now() - 14 * 60 * 60 * 1000).toISOString(),
    read: false,
  },
  {
    id: 'notif-5',
    title: 'Institutional Circular: Parent-Teacher Consultation Timetable',
    message: 'Official consultation schedule released by Dr. R. K. Deshmukh. Slots are available for booking in the Circulars tab.',
    category: 'announcement',
    targetRole: 'all',
    linkTab: 'notices',
    metadata: {
      urgency: 'high',
    },
    timestamp: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    read: true,
  },
  {
    id: 'notif-6',
    title: 'Upcoming Assessment: English Literature Term Test',
    message: 'Scheduled for Thursday at 11:30 AM. Syllabus encompasses Chapters 1 to 5 with critical poetry analysis.',
    category: 'deadline',
    targetRole: 'student',
    linkTab: 'exams',
    metadata: {
      dueDate: 'Thursday, 11:30 AM',
      urgency: 'normal',
      subjectName: 'English Literature',
    },
    timestamp: new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString(),
    read: true,
  },
];

// Current timestamp references
const now = new Date();
const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
const twoHoursAhead = new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString();
const yesterdayStart = new Date(now.getTime() - 26 * 60 * 60 * 1000).toISOString();
const yesterdayEnd = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
const tomorrowStart = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
const tomorrowEnd = new Date(now.getTime() + 27 * 60 * 60 * 1000).toISOString();
const daysAgo = (days: number, hourOffset = 0) => new Date(now.getTime() - (days * 24 * 60 + hourOffset * 60) * 60 * 1000).toISOString();

// Seed Exams
let exams: any[] = [
  {
    id: 'exam-live-1',
    title: 'Mid-Term Assessment: Classical Mechanics & Electric Circuits',
    description: 'Comprehensive evaluation on Newton laws, circuit analysis, and wave optics. Anti-cheating window monitor active.',
    subjectId: 'sub-phy',
    subjectName: 'Physics & Applied Science',
    classId: 'cls-10',
    className: 'Standard 10 (SSC)',
    divisionId: 'div-10a',
    divisionName: 'Division A',
    teacherId: 'usr-teach-1',
    teacherName: 'Prof. Vikram Sharma',
    status: 'published',
    startTime: oneHourAgo,
    endTime: twoHoursAhead, // Currently OPEN & Active!
    durationMinutes: 20,
    passingScore: 50,
    totalMarks: 35,
    questionCount: 3,
    questions: [
      {
        id: 'q-1',
        text: 'According to Newton’s Second Law of Motion, what is the mathematical formula for force?',
        type: 'single',
        options: [
          { id: 'opt-1', text: '$F = \\frac{m}{a}$' },
          { id: 'opt-2', text: '$F = m \\cdot a$' },
          { id: 'opt-3', text: '$F = m \\cdot v^2$' },
          { id: 'opt-4', text: '$F = \\frac{1}{2} m \\cdot a$' },
        ],
        correctAnswer: 'opt-2',
        explanation: 'Newton’s second law states that Force equals mass multiplied by acceleration: $F = m \\cdot a$.',
        points: 10,
        imageUrl: '',
      },
      {
        id: 'q-2',
        text: 'Study the electrical laboratory setup photograph below. Which elements are wired in parallel configuration?',
        type: 'multi',
        options: [
          { id: 'opt-1', text: 'Resistor R1 and Resistor R2 branches' },
          { id: 'opt-2', text: 'Voltmeter across the primary load' },
          { id: 'opt-3', text: 'Ammeter in the primary trunk' },
          { id: 'opt-4', text: 'Emergency isolation switch' },
        ],
        correctAnswer: ['opt-1', 'opt-2'],
        explanation: 'Parallel branches share the same terminal potential difference (resistors R1 and R2, plus the measuring voltmeter).',
        points: 15,
        imageUrl: 'https://images.unsplash.com/photo-1581092160607-ee22621dd758?w=800&auto=format&fit=crop&q=80',
      },
      {
        id: 'q-3',
        text: 'The velocity of light in a vacuum is invariant to the motion of the observer.',
        type: 'true_false',
        options: [
          { id: 'opt-true', text: 'True' },
          { id: 'opt-false', text: 'False' },
        ],
        correctAnswer: 'opt-true',
        explanation: 'According to Einstein’s special relativity, the speed of light in vacuum (c) is constant in all inertial frames.',
        points: 10,
        imageUrl: '',
      },
    ],
    createdAt: '2025-03-01T10:00:00Z',
  },
  {
    id: 'exam-past-1',
    title: 'Unit Test 1: Shakespearean Drama & Grammar Foundations',
    description: 'Detailed assessment covering Act I & II, syntax parsing, and active/passive voice transformation.',
    subjectId: 'sub-eng',
    subjectName: 'English Literature & Composition',
    classId: 'cls-10',
    className: 'Standard 10 (SSC)',
    divisionId: 'div-10a',
    divisionName: 'Division A',
    teacherId: 'usr-teach-2',
    teacherName: 'Mrs. Meera Nair',
    status: 'completed',
    startTime: yesterdayStart,
    endTime: yesterdayEnd, // Closed! Detailed review unlocked for students!
    durationMinutes: 30,
    passingScore: 40,
    totalMarks: 30,
    questionCount: 3,
    questions: [
      {
        id: 'qe-1',
        text: 'In "The Merchant of Venice", where does Portia reside?',
        type: 'single',
        options: [
          { id: 'o-1', text: 'Venice' },
          { id: 'o-2', text: 'Belmont' },
          { id: 'o-3', text: 'Padua' },
          { id: 'o-4', text: 'Verona' },
        ],
        correctAnswer: 'o-2',
        explanation: 'Portia is the wealthy heiress residing at Belmont estate.',
        points: 10,
      },
      {
        id: 'qe-2',
        text: 'Identify the grammatically correct passive voice transformations for: "The student solved the problem."',
        type: 'multi',
        options: [
          { id: 'o-1', text: 'The problem was solved by the student.' },
          { id: 'o-2', text: 'The problem is being solved by the student.' },
          { id: 'o-3', text: 'The problem has been solved by the student.' },
        ],
        correctAnswer: ['o-1'],
        explanation: 'Simple past "solved" transforms into "was solved" in standard passive voice.',
        points: 10,
      },
      {
        id: 'qe-3',
        text: 'An oxymoron is a figure of speech in which contradictory terms appear in conjunction.',
        type: 'true_false',
        options: [
          { id: 'opt-true', text: 'True' },
          { id: 'opt-false', text: 'False' },
        ],
        correctAnswer: 'opt-true',
        explanation: 'Examples of oxymorons include "deafening silence" and "cruel kindness".',
        points: 10,
      },
    ],
    createdAt: '2025-02-20T10:00:00Z',
  },
  {
    id: 'exam-up-1',
    title: 'Standard 10 Mathematics: Trigonometry & Quadratic Roots',
    description: 'Upcoming scheduled test. Calculator permitted; formulas must be derived.',
    subjectId: 'sub-math',
    subjectName: 'Advanced Mathematics',
    classId: 'cls-10',
    className: 'Standard 10 (SSC)',
    divisionId: 'div-10a',
    divisionName: 'Division A',
    teacherId: 'usr-teach-1',
    teacherName: 'Prof. Vikram Sharma',
    status: 'published',
    startTime: tomorrowStart,
    endTime: tomorrowEnd,
    durationMinutes: 45,
    passingScore: 50,
    totalMarks: 40,
    questionCount: 4,
    questions: [
      {
        id: 'qm-1',
        text: 'What is the value of the fundamental trigonometric identity $\\sin^2(\\theta) + \\cos^2(\\theta)$?',
        type: 'single',
        options: [
          { id: 'o-1', text: '$0$' },
          { id: 'o-2', text: '$1$' },
          { id: 'o-3', text: '$2$' },
          { id: 'o-4', text: '$\\tan(\\theta)$' },
        ],
        correctAnswer: 'o-2',
        explanation: 'Pythagorean trigonometric identity: $\\sin^2(\\theta) + \\cos^2(\\theta) = 1$ for all angles $\\theta$.',
        points: 10,
      },
    ],
    createdAt: '2025-03-02T11:00:00Z',
  },
  {
    id: 'exam-draft-1',
    title: 'Draft: Modern World History & Industrial Revolution',
    description: 'Working draft for upcoming Standard 9 social science exam.',
    subjectId: 'sub-soc',
    subjectName: 'Social Studies & History',
    classId: 'cls-9',
    className: 'Standard 9',
    divisionId: 'div-9a',
    divisionName: 'Division A',
    teacherId: 'usr-teach-1',
    teacherName: 'Prof. Vikram Sharma',
    status: 'draft',
    startTime: tomorrowStart,
    endTime: tomorrowEnd,
    durationMinutes: 30,
    passingScore: 40,
    totalMarks: 20,
    questionCount: 1,
    questions: [
      {
        id: 'qd-1',
        text: 'The steam engine was patented by James Watt in 1769.',
        type: 'true_false',
        options: [
          { id: 'opt-true', text: 'True' },
          { id: 'opt-false', text: 'False' },
        ],
        correctAnswer: 'opt-true',
        explanation: 'James Watt made crucial improvements that catalyzed industrial development.',
        points: 20,
      },
    ],
    createdAt: '2025-03-05T14:00:00Z',
  },
  {
    id: 'exam-cls9-cs1',
    title: 'Unit Test 1: Computer Science & Computational Logic',
    description: 'Boolean algebra, algorithms, and fundamental computer concepts for Standard 9.',
    subjectId: 'sub-cs',
    subjectName: 'Computer Science & Logic',
    classId: 'cls-9',
    className: 'Standard 9',
    divisionId: 'div-9a',
    divisionName: 'Division A',
    teacherId: 'usr-teach-2',
    teacherName: 'Mrs. Meera Nair',
    status: 'completed',
    startTime: yesterdayStart,
    endTime: yesterdayEnd,
    durationMinutes: 30,
    passingScore: 40,
    totalMarks: 30,
    questionCount: 3,
    questions: [
      {
        id: 'qcs-1',
        text: 'Binary search operates in O(log n) time complexity on a sorted array.',
        type: 'true_false',
        options: [
          { id: 'opt-true', text: 'True' },
          { id: 'opt-false', text: 'False' },
        ],
        correctAnswer: 'opt-true',
        explanation: 'Binary search divides the search space in half at each step.',
        points: 10,
      },
    ],
    createdAt: '2025-02-15T10:00:00Z',
  },
  {
    id: 'exam-cls8-math1',
    title: 'Unit Test 1: Mathematics - Rational Numbers & Linear Equations',
    description: 'Core concepts evaluation for Standard 8 Division B.',
    subjectId: 'sub-math',
    subjectName: 'Advanced Mathematics',
    classId: 'cls-8',
    className: 'Standard 8',
    divisionId: 'div-8b',
    divisionName: 'Division B',
    teacherId: 'usr-teach-1',
    teacherName: 'Prof. Vikram Sharma',
    status: 'completed',
    startTime: yesterdayStart,
    endTime: yesterdayEnd,
    durationMinutes: 30,
    passingScore: 40,
    totalMarks: 30,
    questionCount: 3,
    questions: [
      {
        id: 'qm8-1',
        text: 'The additive inverse of -5/7 is 5/7.',
        type: 'true_false',
        options: [
          { id: 'opt-true', text: 'True' },
          { id: 'opt-false', text: 'False' },
        ],
        correctAnswer: 'opt-true',
        explanation: '-5/7 + 5/7 = 0.',
        points: 10,
      },
    ],
    createdAt: '2025-02-18T10:00:00Z',
  },
];

// Seed Submissions
let submissions: any[] = [
  // Class 9 Submission for Priya Verma
  {
    id: 'subm-cls9-1',
    examId: 'exam-cls9-cs1',
    examTitle: 'Unit Test 1: Computer Science & Computational Logic',
    subjectName: 'Computer Science & Logic',
    studentId: 'usr-stud-4',
    studentName: 'Priya Verma',
    studentRollNo: 'NRES-9A-04',
    classId: 'cls-9',
    divisionId: 'div-9a',
    answers: {},
    score: 27,
    totalMarks: 30,
    percentage: 90,
    passed: true,
    bonusPointsAwarded: 90,
    submittedAt: daysAgo(5, 2),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false,
  },
  // Class 8 Submission for Ananya Sharma
  {
    id: 'subm-cls8-1',
    examId: 'exam-cls8-math1',
    examTitle: 'Unit Test 1: Mathematics - Rational Numbers & Linear Equations',
    subjectName: 'Advanced Mathematics',
    studentId: 'usr-stud-3',
    studentName: 'Ananya Sharma',
    studentRollNo: 'NRES-8B-07',
    classId: 'cls-8',
    divisionId: 'div-8b',
    answers: {},
    score: 28,
    totalMarks: 30,
    percentage: 93,
    passed: true,
    bonusPointsAwarded: 93,
    submittedAt: daysAgo(6, 1),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false,
  },
  // 24 days ago: Diagnostic Mathematics
  {
    id: 'subm-hist-1',
    examId: 'exam-diag-math',
    examTitle: 'Diagnostic Assessment: Arithmetic Progressions & Linear Equations',
    subjectName: 'Mathematics',
    studentId: 'usr-stud-1',
    studentName: 'Aarav Sharma',
    studentRollNo: 'NRES-10A-01',
    classId: 'cls-10',
    divisionId: 'div-10a',
    answers: {},
    score: 22,
    totalMarks: 30,
    percentage: 73,
    passed: true,
    bonusPointsAwarded: 73,
    submittedAt: daysAgo(24, 2),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false,
  },
  {
    id: 'subm-hist-2',
    examId: 'exam-diag-math',
    examTitle: 'Diagnostic Assessment: Arithmetic Progressions & Linear Equations',
    subjectName: 'Mathematics',
    studentId: 'usr-stud-2',
    studentName: 'Rohan Patel',
    studentRollNo: 'NRES-10A-02',
    classId: 'cls-10',
    divisionId: 'div-10a',
    answers: {},
    score: 18,
    totalMarks: 30,
    percentage: 60,
    passed: true,
    bonusPointsAwarded: 60,
    submittedAt: daysAgo(24, 1),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false,
  },
  // 18 days ago: Science & Chemical Reactions
  {
    id: 'subm-hist-3',
    examId: 'exam-chem-1',
    examTitle: 'Unit Test: Chemical Reactions, Acids & Bases',
    subjectName: 'Physics & Applied Science',
    studentId: 'usr-stud-1',
    studentName: 'Aarav Sharma',
    studentRollNo: 'NRES-10A-01',
    classId: 'cls-10',
    divisionId: 'div-10a',
    answers: {},
    score: 28,
    totalMarks: 35,
    percentage: 80,
    passed: true,
    bonusPointsAwarded: 80,
    submittedAt: daysAgo(18, 3),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false,
  },
  {
    id: 'subm-hist-4',
    examId: 'exam-chem-1',
    examTitle: 'Unit Test: Chemical Reactions, Acids & Bases',
    subjectName: 'Physics & Applied Science',
    studentId: 'usr-stud-2',
    studentName: 'Rohan Patel',
    studentRollNo: 'NRES-10A-02',
    classId: 'cls-10',
    divisionId: 'div-10a',
    answers: {},
    score: 24,
    totalMarks: 35,
    percentage: 69,
    passed: true,
    bonusPointsAwarded: 69,
    submittedAt: daysAgo(18, 2),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false,
  },
  // 12 days ago: Social Studies & Civics
  {
    id: 'subm-hist-5',
    examId: 'exam-civics-1',
    examTitle: 'Unit Assessment: Federalism & Democratic Governance',
    subjectName: 'Social Studies & Civics',
    studentId: 'usr-stud-1',
    studentName: 'Aarav Sharma',
    studentRollNo: 'NRES-10A-01',
    classId: 'cls-10',
    divisionId: 'div-10a',
    answers: {},
    score: 26,
    totalMarks: 30,
    percentage: 87,
    passed: true,
    bonusPointsAwarded: 87,
    submittedAt: daysAgo(12, 1),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false,
  },
  {
    id: 'subm-hist-6',
    examId: 'exam-civics-1',
    examTitle: 'Unit Assessment: Federalism & Democratic Governance',
    subjectName: 'Social Studies & Civics',
    studentId: 'usr-stud-2',
    studentName: 'Rohan Patel',
    studentRollNo: 'NRES-10A-02',
    classId: 'cls-10',
    divisionId: 'div-10a',
    answers: {},
    score: 23,
    totalMarks: 30,
    percentage: 77,
    passed: true,
    bonusPointsAwarded: 77,
    submittedAt: daysAgo(12, 2),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false,
  },
  // 7 days ago: Mathematics Advanced Trigonometry
  {
    id: 'subm-hist-7',
    examId: 'exam-trig-1',
    examTitle: 'Weekly Quiz: Trigonometric Identities & Heights and Distances',
    subjectName: 'Mathematics',
    studentId: 'usr-stud-1',
    studentName: 'Aarav Sharma',
    studentRollNo: 'NRES-10A-01',
    classId: 'cls-10',
    divisionId: 'div-10a',
    answers: {},
    score: 28,
    totalMarks: 30,
    percentage: 93,
    passed: true,
    bonusPointsAwarded: 93,
    submittedAt: daysAgo(7, 4),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false,
  },
  {
    id: 'subm-hist-8',
    examId: 'exam-trig-1',
    examTitle: 'Weekly Quiz: Trigonometric Identities & Heights and Distances',
    subjectName: 'Mathematics',
    studentId: 'usr-stud-2',
    studentName: 'Rohan Patel',
    studentRollNo: 'NRES-10A-02',
    classId: 'cls-10',
    divisionId: 'div-10a',
    answers: {},
    score: 22,
    totalMarks: 30,
    percentage: 73,
    passed: true,
    bonusPointsAwarded: 73,
    submittedAt: daysAgo(7, 3),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false,
  },
  // Yesterday: English Literature & Grammar
  {
    id: 'subm-1',
    examId: 'exam-past-1',
    examTitle: 'Unit Test 1: Shakespearean Drama & Grammar Foundations',
    subjectName: 'English Literature & Composition',
    studentId: 'usr-stud-1',
    studentName: 'Aarav Sharma',
    studentRollNo: 'NRES-10A-01',
    classId: 'cls-10',
    divisionId: 'div-10a',
    answers: {
      'qe-1': 'o-2',
      'qe-2': ['o-1'],
      'qe-3': 'opt-true',
    },
    score: 30,
    totalMarks: 30,
    percentage: 100,
    passed: true,
    bonusPointsAwarded: 100,
    submittedAt: yesterdayStart,
    cheatingFlagged: false,
    cheatingDetails: {
      violationCount: 0,
      blurTimestamps: [],
    },
    rescheduled: false,
  },
  {
    id: 'subm-2',
    examId: 'exam-past-1',
    examTitle: 'Unit Test 1: Shakespearean Drama & Grammar Foundations',
    subjectName: 'English Literature & Composition',
    studentId: 'usr-stud-2',
    studentName: 'Rohan Patel',
    studentRollNo: 'NRES-10A-02',
    classId: 'cls-10',
    divisionId: 'div-10a',
    answers: {
      'qe-1': 'o-1',
      'qe-2': ['o-1'],
      'qe-3': 'opt-true',
    },
    score: 20,
    totalMarks: 30,
    percentage: 67,
    passed: true,
    bonusPointsAwarded: 67,
    submittedAt: yesterdayStart,
    cheatingFlagged: false,
    cheatingDetails: {
      violationCount: 1,
      blurTimestamps: [yesterdayStart],
      reason: 'Temporary focus blur (1 strike)',
    },
    rescheduled: false,
  },
];

// Seed Study Materials
let studyMaterials: any[] = [
  {
    id: 'mat-1',
    title: 'Standard 10 Physics: Formulas, Newton Laws & Circuit Diagrams',
    description: 'Comprehensive revision guide including solved derivations, circuit notation standards, and SI units.',
    subjectId: 'sub-phy',
    subjectName: 'Physics & Applied Science',
    classId: 'cls-10',
    className: 'Standard 10 (SSC)',
    divisionId: 'div-10a',
    divisionName: 'Division A',
    teacherId: 'usr-teach-1',
    teacherName: 'Prof. Vikram Sharma',
    type: 'file',
    url: 'https://images.unsplash.com/photo-1635070041078-e363dbe005cb?w=800&auto=format&fit=crop&q=80',
    fileName: 'Std10_Physics_Quick_Derivations_v2.pdf',
    fileSize: '3.4 MB',
    createdAt: '2025-02-15T09:00:00Z',
  },
  {
    id: 'mat-2',
    title: 'Interactive Circuit Simulator & Lab Demonstrations (MIT Physics)',
    description: 'Recommended digital simulation reference link to practice parallel and series resistor configurations.',
    subjectId: 'sub-phy',
    subjectName: 'Physics & Applied Science',
    classId: 'cls-10',
    className: 'Standard 10 (SSC)',
    divisionId: 'div-10a',
    divisionName: 'Division A',
    teacherId: 'usr-teach-1',
    teacherName: 'Prof. Vikram Sharma',
    type: 'link',
    url: 'https://phet.colorado.edu/en/simulations/circuit-construction-kit-dc',
    createdAt: '2025-02-18T11:00:00Z',
  },
  {
    id: 'mat-3',
    title: 'Shakespearean Context: Venetian Law and Merchant Guilds',
    description: 'Historical context reading for Act IV trial scenes and character motivation analysis.',
    subjectId: 'sub-eng',
    subjectName: 'English Literature & Composition',
    classId: 'cls-10',
    className: 'Standard 10 (SSC)',
    divisionId: 'div-10a',
    divisionName: 'Division A',
    teacherId: 'usr-teach-2',
    teacherName: 'Mrs. Meera Nair',
    type: 'file',
    url: 'https://images.unsplash.com/photo-1457369804613-52c61a468e7d?w=800&auto=format&fit=crop&q=80',
    fileName: 'Merchant_of_Venice_Critical_Notes.pdf',
    fileSize: '1.8 MB',
    createdAt: '2025-02-22T14:00:00Z',
  },
];

// Seed Parent Support Tickets (Helpdesk)
let supportTickets: any[] = [
  {
    id: 'tkt-101',
    parentId: 'usr-parent-1',
    parentName: 'Mr. Rajesh Sharma',
    studentId: 'usr-stud-1',
    studentName: 'Aarav Sharma',
    studentClass: 'Standard 10 (SSC) - Division A',
    subject: 'Request regarding upcoming Board Practical Schedule & Model Papers',
    category: 'General Query',
    message: 'Respected Management, we would like to confirm whether the preliminary physics mock exam scheduled this week adheres to the new SSC question pattern. Also, will the teacher provide model answers after the exam closes?',
    status: 'In Progress',
    priority: 'medium',
    createdAt: '2025-03-01T09:30:00Z',
    updatedAt: '2025-03-02T11:15:00Z',
    replies: [
      {
        id: 'rep-1',
        senderId: 'usr-teach-1',
        senderName: 'Prof. Vikram Sharma',
        senderRole: 'teacher',
        message: 'Dear Mr. Sharma, yes, all questions in the active and upcoming tests strictly conform to the Maharashtra SSC pattern. Complete answer keys and explanations unlock automatically as soon as the test time window concludes.',
        timestamp: '2025-03-02T11:15:00Z',
      },
    ],
  },
  {
    id: 'tkt-102',
    parentId: 'usr-parent-2',
    parentName: 'Mrs. Sunita Patel',
    studentId: 'usr-stud-2',
    studentName: 'Rohan Patel',
    studentClass: 'Standard 10 (SSC) - Division A',
    subject: 'Temporary Broadband Disconnection warning during online unit test',
    category: 'Technical Issue',
    message: 'Good morning, Rohan noticed an accidental window blur warning strike yesterday when an incoming system notification briefly popped up on his desktop. Could the teacher review this log?',
    status: 'Resolved',
    priority: 'low',
    createdAt: '2025-02-28T14:20:00Z',
    updatedAt: '2025-03-01T16:00:00Z',
    replies: [
      {
        id: 'rep-2',
        senderId: 'usr-admin-1',
        senderName: 'Dr. R. K. Deshmukh',
        senderRole: 'superadmin',
        message: 'Dear Mrs. Patel, we reviewed the audit trail. Only 1 momentary warning was logged and his final score of 67% was successfully auto-graded without any penalty or cheating flag. He remains in good standing.',
        timestamp: '2025-03-01T16:00:00Z',
      },
    ],
  },
];

// ==========================================
// STORAGE & BUCKET INTEGRATIONS
// ==========================================

// Streaming PDF Upload Endpoint (All 4 authenticated portals, up to 500 MB / 524,288,000 bytes)
app.post('/api/storage/upload-pdf', requireAuth, async (req, res) => {
  req.setTimeout(0);
  res.setTimeout(0);
  try {
    const defaultVisibility =
      String(req.query.visibility || req.headers['x-visibility'] || 'private').toLowerCase() === 'public'
        ? 'public'
        : 'private';
    const headerFilename =
      typeof req.headers['x-filename'] === 'string' ? req.headers['x-filename'] : undefined;

    const result = await streamPdfUploadToDisk(req, UPLOAD_DIR, {
      defaultVisibility,
      headerFilename,
    });

    const fileIsPrivate = result.visibility === 'private';
    if (isPostgresMode()) {
      await runtimeStorage.getRepositories().storageMetadata.upsertFileMetadata(
        {
          filename: result.filename,
          uploadedBy: req.user.id,
          uploaderRole: req.user.role,
          isPrivate: fileIsPrivate,
          createdAt: new Date().toISOString(),
        },
        undefined,
        { id: req.user.id, role: req.user.role }
      );
    } else {
      uploadedFiles = uploadedFiles.filter((f) => f.filename !== result.filename);
      uploadedFiles.push({
        filename: result.filename,
        uploadedBy: req.user.id,
        uploaderRole: req.user.role,
        isPrivate: fileIsPrivate,
        createdAt: new Date().toISOString(),
      });
    }

    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: 'pdf_uploaded',
      targetType: 'uploaded_file',
      targetId: result.filename,
      details: { size: result.size, visibility: result.visibility, maxBytes: MAX_PDF_UPLOAD_BYTES },
    });

    return res.status(201).json({
      message: 'PDF uploaded successfully',
      url: `/api/storage/files/${result.filename}`,
      filename: result.filename,
      size: result.size,
      contentType: 'application/pdf',
      visibility: result.visibility,
      maxAllowedBytes: MAX_PDF_UPLOAD_BYTES,
    });
  } catch (err: any) {
    if (err instanceof PdfUploadError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error('[Storage] Error during streaming PDF upload:', err);
    return res.status(500).json({ error: 'PDF upload failed: ' + (err?.message || 'Internal error') });
  }
});

// List uploaded PDFs visible to caller (own files, public files, or all for superadmin)
app.get('/api/storage/pdfs', requireAuth, async (req, res) => {
  try {
    let entries: any[] = [];
    if (isPostgresMode()) {
      const r = await pool.query(
        `SELECT filename, uploaded_by, uploader_role, is_private, created_at
         FROM uploaded_files
         WHERE LOWER(filename) LIKE '%.pdf'
         ORDER BY created_at DESC LIMIT 200`
      );
      entries = r.rows.map((row: any) => ({
        filename: row.filename,
        uploadedBy: row.uploaded_by,
        uploaderRole: row.uploader_role,
        isPrivate: Boolean(row.is_private),
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      }));
    } else {
      entries = uploadedFiles.filter((f) => String(f.filename || '').toLowerCase().endsWith('.pdf'));
    }

    const visible = entries
      .filter((f) => req.user.role === 'superadmin' || f.uploadedBy === req.user.id || !f.isPrivate)
      .map((f) => {
        const fp = path.join(UPLOAD_DIR, path.basename(f.filename));
        let size = 0;
        try {
          if (fs.existsSync(fp)) size = fs.statSync(fp).size;
        } catch {
          // ignore
        }
        return {
          ...f,
          size,
          canDelete: req.user.role === 'superadmin' || f.uploadedBy === req.user.id,
          url: `/api/storage/files/${f.filename}`,
        };
      });

    return res.json({ pdfs: visible, maxBytes: MAX_PDF_UPLOAD_BYTES });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

// Upload Image Endpoint (File upload up to 1MB, stores locally in uploads/)
app.post('/api/storage/upload', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  try {
    const { filename, contentType, visibility, isPrivate } = req.body;
    const base64Data = req.body.base64Data || req.body.dataUrl;
    if (!base64Data) {
      return res.status(400).json({ error: 'No base64 file data provided' });
    }

    // Validate size (1MB = 1048576 bytes). In base64, size is ~0.75 * string length
    const approxBytes = Math.ceil((base64Data.length * 3) / 4);
    if (approxBytes > 1048576) {
      return res.status(400).json({ error: 'File size exceeds 1MB institutional limit (Max 1MB allowed).' });
    }

    // Validate image mime type
    const validMimes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    const mime = contentType || 'image/jpeg';
    if (!validMimes.includes(mime.toLowerCase())) {
      return res.status(400).json({ error: 'Only JPG, PNG, and WebP images are allowed.' });
    }

    const cleanBase64 = base64Data.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');

    const ext = mime.includes('png') ? '.png' : mime.includes('webp') ? '.webp' : '.jpg';
    const rawClean = (filename || 'asset')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .replace(/^_+/, '')
      .slice(0, 32) || 'asset';
    const entropy = crypto.randomBytes(12).toString('hex');
    const uniqueFileName = `${rawClean}-${entropy}${ext}`;
    const destination = path.join(UPLOAD_DIR, uniqueFileName);

    fs.writeFileSync(destination, buffer);

    const fileIsPrivate = Boolean(isPrivate) || String(visibility || '').toLowerCase() === 'private';
    if (isPostgresMode()) {
      await runtimeStorage.getRepositories().storageMetadata.upsertFileMetadata(
        {
          filename: uniqueFileName,
          uploadedBy: req.user.id,
          uploaderRole: req.user.role,
          isPrivate: fileIsPrivate,
          createdAt: new Date().toISOString(),
        },
        undefined,
        { id: req.user.id, role: req.user.role }
      );
    } else {
      uploadedFiles = uploadedFiles.filter((f) => f.filename !== uniqueFileName);
      uploadedFiles.push({
        filename: uniqueFileName,
        uploadedBy: req.user.id,
        uploaderRole: req.user.role,
        isPrivate: fileIsPrivate,
        createdAt: new Date().toISOString(),
      });
    }

    const publicUrl = `/api/storage/files/${uniqueFileName}`;
    console.log(`[Storage] Uploaded image successfully: ${uniqueFileName} (${buffer.length} bytes)`);

    return res.status(201).json({
      message: 'File successfully uploaded to Storage',
      url: publicUrl,
      filename: uniqueFileName,
      size: buffer.length,
      contentType: mime,
      visibility: fileIsPrivate ? 'private' : 'public',
    });
  } catch (error: any) {
    console.error('[Storage] Error during file upload:', error);
    return res.status(500).json({ error: 'Storage upload failed: ' + error.message });
  }
});

// Serve storage files (Public asset delivery for public diagrams; private files require owner/superadmin auth)
app.get('/api/storage/files/:filename', async (req, res) => {
  const { filename } = req.params;
  if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || filename.includes('\0')) {
    return res.status(400).json({ error: 'Invalid filename.' });
  }
  const sanitized = path.basename(filename);
  const filePath = path.join(UPLOAD_DIR, sanitized);

  const meta = isPostgresMode()
    ? await runtimeStorage.getRepositories().storageMetadata.findByFilename(sanitized)
    : uploadedFiles.find((f) => f.filename === sanitized);
  const requiresPrivateAuth = Boolean(meta?.isPrivate) || sanitized.startsWith('private_') || sanitized.startsWith('private-');
  if (requiresPrivateAuth) {
    const authResult = await authenticateBearerRequest(req);
    if (!('user' in authResult)) {
      return res.status(authResult.status).json(authResult.body);
    }
    const caller = authResult.user;
    const isOwnerOrAdmin = caller.role === 'superadmin' || (meta && meta.uploadedBy === caller.id);
    if (!isOwnerOrAdmin) {
      return res.status(403).json({ error: 'Access denied: you are not authorized to access this private file.' });
    }
  }

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Requested file not found in storage bucket.' });
  }

  const ext = path.extname(sanitized).toLowerCase();
  let mime = 'image/jpeg';
  if (ext === '.png') mime = 'image/png';
  if (ext === '.webp') mime = 'image/webp';
  if (ext === '.pdf') {
    mime = 'application/pdf';
    res.setHeader('Content-Disposition', `inline; filename="${sanitized}"`);
  }

  res.setHeader('Content-Type', mime);
  return res.sendFile(filePath);
});

// Explicit delete storage file (teachers may only delete files they uploaded/own)
app.delete('/api/storage/files/:filename', requireAuth, async (req, res) => {
  const { filename } = req.params;
  if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || filename.includes('\0')) {
    return res.status(400).json({ error: 'Invalid filename.' });
  }
  const sanitized = path.basename(filename);
  const filePath = path.join(UPLOAD_DIR, sanitized);

  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const meta = await repos.storageMetadata.findByFilename(sanitized);
      if (req.user.role !== 'superadmin' && (!meta || meta.uploadedBy !== req.user.id)) {
        return res.status(403).json({ error: 'Unauthorized: you can only delete files you uploaded.' });
      }
      if (!fs.existsSync(filePath)) {
        await repos.storageMetadata.deleteFileMetadata(sanitized, undefined, { id: req.user.id, role: req.user.role }).catch(() => undefined);
        return res.json({ message: 'File removed from storage' });
      }
      fs.unlinkSync(filePath);
      await repos.storageMetadata.deleteFileMetadata(sanitized, undefined, { id: req.user.id, role: req.user.role });
      return res.json({ message: 'File deleted from storage' });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }

  if (req.user.role !== 'superadmin') {
    const meta = uploadedFiles.find((f) => f.filename === sanitized);
    const fileUrl = `/api/storage/files/${sanitized}`;
    const referencedByOtherTeacher =
      exams.some((e) => e.teacherId && e.teacherId !== req.user.id && Array.isArray(e.questions) && e.questions.some((q: any) => q.imageUrl && String(q.imageUrl).includes(fileUrl))) ||
      questionBank.some((q) => q.teacherId && q.teacherId !== req.user.id && q.imageUrl && String(q.imageUrl).includes(fileUrl)) ||
      studyMaterials.some((m) => m.teacherId && m.teacherId !== req.user.id && m.url && String(m.url).includes(fileUrl));
    const ownedViaResource =
      exams.some((e) => e.teacherId === req.user.id && Array.isArray(e.questions) && e.questions.some((q: any) => q.imageUrl && String(q.imageUrl).includes(fileUrl))) ||
      questionBank.some((q) => q.teacherId === req.user.id && q.imageUrl && String(q.imageUrl).includes(fileUrl)) ||
      studyMaterials.some((m) => m.teacherId === req.user.id && m.url && String(m.url).includes(fileUrl));
    const isOwner = meta ? meta.uploadedBy === req.user.id : ownedViaResource;
    if (!isOwner || referencedByOtherTeacher) {
      return res.status(403).json({ error: 'Unauthorized: you can only delete files you uploaded.' });
    }
  }

  if (fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
      uploadedFiles = uploadedFiles.filter((f) => f.filename !== sanitized);
      return res.json({ message: 'File deleted from storage' });
    } catch (err: any) {
      return res.status(500).json({ error: 'Failed to delete file from storage: ' + err.message });
    }
  }
  uploadedFiles = uploadedFiles.filter((f) => f.filename !== sanitized);
  return res.json({ message: 'File removed from storage' });
});

// ==========================================
// PERSISTENCE ENGINE & DISK CACHE
// ==========================================
const DATA_DIR = path.join(process.cwd(), 'data');
const STATE_FILE = process.env.DB_FILE ? path.resolve(process.env.DB_FILE) : path.join(DATA_DIR, 'nexus_school_db.json');


let examAttempts: any[] = [];
let submissionAudits: any[] = [];
let uploadedFiles: Array<{ filename: string; uploadedBy: string; uploaderRole: string; isPrivate?: boolean; createdAt: string }> = [];

function getSystemStatePayload() {
  return {
    academicYears,
    classes,
    divisions,
    subjects,
    classSubjects,
    users,
    questionBank,
    loginAudits,
    cheatingAudits,
    deletedCredentialAudits,
    schoolNotices,
    academicConfig,
    appNotifications,
    exams,
    submissions,
    submissionAudits,
    studyMaterials,
    supportTickets,
    examAttempts,
    uploadedFiles,
  };
}

function applyLoadedState(loaded: any) {
  if (!loaded || typeof loaded !== 'object') return;
  if (Array.isArray(loaded.academicYears) && loaded.academicYears.length > 0) academicYears = loaded.academicYears;
  if (Array.isArray(loaded.classes) && loaded.classes.length > 0) classes = loaded.classes;
  if (Array.isArray(loaded.divisions) && loaded.divisions.length > 0) divisions = loaded.divisions;
  if (Array.isArray(loaded.subjects) && loaded.subjects.length > 0) subjects = loaded.subjects;
  if (Array.isArray(loaded.classSubjects) && loaded.classSubjects.length > 0) classSubjects = loaded.classSubjects;
  if (Array.isArray(loaded.users) && loaded.users.length > 0) {
    users = loaded.users.filter((u: any) => u && u.username !== 'theoneandonlyking999' && u.id !== 'usr-admin-owner' && !(u.email && u.email.includes('theoneandonlyking999')));
  }
  if (Array.isArray(loaded.questionBank) && loaded.questionBank.length > 0) questionBank = loaded.questionBank;
  if (Array.isArray(loaded.loginAudits)) loginAudits = loaded.loginAudits;
  if (Array.isArray(loaded.cheatingAudits)) cheatingAudits = loaded.cheatingAudits;
  if (Array.isArray(loaded.deletedCredentialAudits)) deletedCredentialAudits = loaded.deletedCredentialAudits;
  if (Array.isArray(loaded.schoolNotices) && loaded.schoolNotices.length > 0) schoolNotices = loaded.schoolNotices;
  if (loaded.academicConfig) academicConfig = loaded.academicConfig;
  if (Array.isArray(loaded.appNotifications)) appNotifications = loaded.appNotifications;
  if (Array.isArray(loaded.exams) && loaded.exams.length > 0) exams = loaded.exams;
  if (Array.isArray(loaded.submissions) && loaded.submissions.length > 0) submissions = loaded.submissions;
  if (Array.isArray(loaded.submissionAudits)) submissionAudits = loaded.submissionAudits;
  if (Array.isArray(loaded.studyMaterials) && loaded.studyMaterials.length > 0) studyMaterials = loaded.studyMaterials;
  if (Array.isArray(loaded.supportTickets) && loaded.supportTickets.length > 0) supportTickets = loaded.supportTickets;
  if (Array.isArray(loaded.examAttempts)) examAttempts = loaded.examAttempts;
  if (Array.isArray(loaded.uploadedFiles)) uploadedFiles = loaded.uploadedFiles;
}

const runtimeStorage = new RuntimeStorageManager();

function saveStateToDisk() {
  if (runtimeStorage.isInitialized() && runtimeStorage.getMode() === 'postgres') {
    return;
  }
  const payload = getSystemStatePayload();
  const serialized = JSON.stringify(payload);
  try {
    const targetDir = path.dirname(STATE_FILE);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    const tempFile = `${STATE_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(tempFile, serialized, 'utf-8');
    fs.renameSync(tempFile, STATE_FILE);
  } catch (err: any) {
    try {
      fs.writeFileSync(STATE_FILE, serialized, 'utf-8');
    } catch (fallbackErr: any) {
      console.error('Failed to save state to disk:', fallbackErr.message || err.message);
    }
  }
}

function loadStateFromDisk() {
  const storageCfg = resolveStorageConfig(process.env);
  if (!storageCfg.ok || storageCfg.mode !== 'json') {
    return;
  }
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = fs.readFileSync(STATE_FILE, 'utf-8');
      const loaded = JSON.parse(raw);
      applyLoadedState(loaded);
      console.log('✅ Loaded state from local disk cache.');
    } else {
      saveStateToDisk();
      console.log('✅ Initialized state on local disk cache.');
    }
  } catch (err: any) {
    console.warn('Could not load persistent state from disk:', err.message);
  }
}
loadStateFromDisk();

// At startup: ensure EVERY user has a valid hashed password and purge any plaintext password from storage
function ensureHashedPasswords() {
  let modified = false;
  let hasRawStored = false;

  for (const u of users) {
    if ('rawPassword' in u) {
      hasRawStored = true;
      break;
    }
  }

  if (hasRawStored && fs.existsSync(STATE_FILE)) {
    try {
      const purgeBackup = path.join(path.dirname(STATE_FILE), `nexus_school_db.pre-plaintext-purge-${Date.now()}.json`);
      fs.copyFileSync(STATE_FILE, purgeBackup);
      console.log(`[Security] Safe backup before purging plaintext passwords created at: ${purgeBackup}`);
    } catch (e: any) {
      console.warn('[Security] Could not create pre-plaintext-purge backup:', e.message);
    }
  }

  for (const u of users) {
    if (!u.password || typeof u.password !== 'string' || u.password.trim().length === 0) {
      // Never assign a predictable default password; generate a random unguessable hash requiring reset
      u.password = bcrypt.hashSync(generateSecureTemporaryPassword(), 12);
      u.mustChangePassword = true;
      modified = true;
    } else if (!u.password.startsWith('$2a$') && !u.password.startsWith('$2b$') && !u.password.startsWith('$2y$')) {
      const plain = u.password.trim();
      u.password = bcrypt.hashSync(plain, 12);
      u.mustChangePassword = true;
      modified = true;
    }

    if ('rawPassword' in u) {
      delete u.rawPassword;
      modified = true;
    }
  }
  if (modified) {
    saveStateToDisk();
  }
}
ensureHashedPasswords();

// Middleware to save state whenever mutations occur
app.use((req, res, next) => {
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method) && req.path.startsWith('/api/')) {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        saveStateToDisk();
      }
    });
  }
  next();
});

// Helper to strip password hashes and secrets from user objects
function publicUser(u: any) {
  if (!u) return null;
  const { password, rawPassword, ...rest } = u;
  return rest;
}

// Generate cryptographically secure temporary passwords
function generateSecureTemporaryPassword(): string {
  const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%&*';
  const bytes = crypto.randomBytes(16);
  let result = '';
  for (let i = 0; i < 16; i++) {
    result += chars[bytes[i] % chars.length];
  }
  return result;
}

const ALLOWED_PORTAL_ROLES = ['student', 'parent', 'teacher', 'superadmin'] as const;
type PortalRole = (typeof ALLOWED_PORTAL_ROLES)[number];

/**
 * Normalize phone numbers deterministically without substring matching.
 * Supports Indian 10-digit mobile numbers across formats:
 *   +91 98201 11000 -> 9820111000
 *   09820111000     -> 9820111000
 *   9820111000      -> 9820111000
 * Rejects short (<10 digit) substrings and invalid/oversized values.
 */
function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const digits = String(raw).replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length === 10) return digits;
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 14 && digits.startsWith('0091')) return digits.slice(4);
  if (digits.length >= 11 && digits.length <= 15 && !digits.startsWith('0') && !digits.startsWith('91')) {
    return digits;
  }
  return null;
}

function findParentByExactPhone(rawPhone: unknown): {
  parent?: any;
  ambiguous?: boolean;
  normalizedPhone: string | null;
} {
  const normalizedPhone = normalizePhone(rawPhone);
  if (!normalizedPhone) return { normalizedPhone: null };
  const matches = users.filter((u) => u.role === 'parent' && normalizePhone(u.phone) === normalizedPhone);
  if (matches.length > 1) {
    return { ambiguous: true, normalizedPhone };
  }
  if (matches.length === 1) {
    return { parent: matches[0], normalizedPhone };
  }
  return { normalizedPhone };
}

function generateUniqueUserId(prefix: string, extraUsers: any[] = []): string {
  for (let attempt = 0; attempt < 25; attempt++) {
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const candidate = `usr-${prefix}-${suffix}`;
    const taken =
      users.some((u) => u.id === candidate) ||
      extraUsers.some((u) => u.id === candidate);
    if (!taken) return candidate;
  }
  throw new Error('Unable to generate unique user ID.');
}

function isUsernameTaken(username: string, excludeUserId?: string, extraUsers: any[] = []): boolean {
  const target = username.trim().toLowerCase();
  if (!target) return true;
  return (
    users.some((u) => u.id !== excludeUserId && u.username && u.username.toLowerCase() === target) ||
    extraUsers.some((u) => u.id !== excludeUserId && u.username && u.username.toLowerCase() === target)
  );
}

function isEmailTaken(email: string, excludeUserId?: string, extraUsers: any[] = []): boolean {
  const target = email.trim().toLowerCase();
  if (!target) return false;
  return (
    users.some((u) => u.id !== excludeUserId && u.email && u.email.toLowerCase() === target) ||
    extraUsers.some((u) => u.id !== excludeUserId && u.email && u.email.toLowerCase() === target)
  );
}

function generateUniqueUsername(prefix: string, fullName: string, extraUsers: any[] = []): string {
  const sanitized = fullName.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10) || 'user';
  const base = `${prefix}.${sanitized}`;
  if (!isUsernameTaken(base, undefined, extraUsers)) {
    return base;
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    const rand = crypto.randomInt(100, 1000);
    const candidate = `${base}${rand}`;
    if (!isUsernameTaken(candidate, undefined, extraUsers)) return candidate;
  }
  for (let attempt = 0; attempt < 15; attempt++) {
    const hex = crypto.randomBytes(4).toString('hex');
    const candidate = `${base}_${hex}`;
    if (!isUsernameTaken(candidate, undefined, extraUsers)) return candidate;
  }
  throw new Error('Unable to generate unique username after maximum attempts.');
}

// Authentication & Role Middlewares
const PASSWORD_CHANGE_EXEMPT_PATHS = new Set([
  '/api/auth/me',
  '/api/auth/change-password',
  '/api/auth/logout',
]);

const isPostgresMode = () => runtimeStorage.isInitialized() && runtimeStorage.getMode() === 'postgres';

async function hydratePgUserForAuth(u: any) {
  const repos = runtimeStorage.getRepositories();
  const hydrated: any = { ...u };
  if (u.role === 'parent') {
    hydrated.childrenIds = await repos.userAuth.getLinkedChildIds(u.id);
  } else if (u.role === 'teacher') {
    hydrated.assignedSubjects = await repos.userAuth.getTeacherAssignments(u.id);
  }
  return hydrated;
}

async function authenticateBearerRequest(req: express.Request): Promise<{ ok: true; user: any } | { ok: false; status: number; body: any }> {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    return { ok: false, status: 401, body: { error: 'Authentication required' } };
  }
  try {
    const payload = jwt.verify(token, JWT_SECRET) as { sub?: string; role?: string; tv?: number };
    if (!payload || typeof payload.sub !== 'string' || payload.sub.length === 0) {
      return { ok: false, status: 401, body: { error: 'Authentication required' } };
    }
    let user: any = null;
    if (isPostgresMode()) {
      const pgUser = await runtimeStorage.getRepositories().userAuth.findById(payload.sub);
      if (pgUser) user = await hydratePgUserForAuth(pgUser);
    } else {
      user = users.find((u) => u.id === payload.sub);
    }
    if (!user) {
      return { ok: false, status: 401, body: { error: 'Authentication required' } };
    }
    if (typeof payload.role !== 'string' || payload.role.length === 0 || payload.role !== user.role) {
      return { ok: false, status: 401, body: { error: 'Authentication required' } };
    }
    const ctrl = await getUserControlMeta(user.id);
    if (ctrl.accountStatus !== 'active') {
      return {
        ok: false,
        status: 401,
        body: {
          error: `Account is currently ${ctrl.accountStatus}. Please contact school administration.`,
          code: 'ACCOUNT_INACTIVE',
        },
      };
    }
    const tokenTv = typeof payload.tv === 'number' ? payload.tv : 1;
    if (tokenTv < ctrl.tokenVersion) {
      return {
        ok: false,
        status: 401,
        body: {
          error: 'Your session was terminated by an administrator. Please sign in again.',
          code: 'SESSION_REVOKED',
        },
      };
    }
    if (user.mustChangePassword === true && !PASSWORD_CHANGE_EXEMPT_PATHS.has(req.path)) {
      return {
        ok: false,
        status: 403,
        body: {
          error: 'Password change required before accessing portal resources.',
          code: 'PASSWORD_CHANGE_REQUIRED',
        },
      };
    }
    return { ok: true, user };
  } catch {
    return { ok: false, status: 401, body: { error: 'Authentication required' } };
  }
}

async function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authResult = await authenticateBearerRequest(req);
  if (!('user' in authResult)) {
    opsMetrics.recordSecurityEvent('auth_401');
    opsLogger.security({
      event: 'AUTH_REJECTED',
      requestId: (req as any).requestId || null,
      method: req.method,
      path: req.path,
      status: authResult.status,
    });
    return res.status(authResult.status).json(authResult.body);
  }
  req.user = authResult.user;
  return next();
}

async function hydratePgExams(examRows: any[]): Promise<any[]> {
  if (!Array.isArray(examRows) || examRows.length === 0) return [];
  const repos = runtimeStorage.getRepositories();
  const [pgClasses, pgDivisions, pgSubjects, teachersRes] = await Promise.all([
    repos.academicStructure.listClasses(true),
    repos.academicStructure.listDivisions(undefined, true),
    repos.academicStructure.listSubjects(),
    repos.userAuth.listUsers({ role: 'teacher' }, { page: 1, limit: 1000 }),
  ]);
  const clsMap = new Map(pgClasses.map((c) => [c.id, c.name]));
  const divMap = new Map(pgDivisions.map((d) => [d.id, d.name]));
  const subMap = new Map(pgSubjects.map((s) => [s.id, s.name]));
  const tchMap = new Map(teachersRes.items.map((t) => [t.id, t.name]));
  return examRows.map((e) => ({
    ...e,
    targetClassId: e.classId,
    targetDivisionId: e.isAllDivisions ? 'all' : (e.divisionId || 'all'),
    subjectName: e.subjectName || subMap.get(e.subjectId) || null,
    className: e.className || clsMap.get(e.classId) || null,
    divisionName: e.divisionName || (e.isAllDivisions ? 'All Divisions' : (e.divisionId ? divMap.get(e.divisionId) || null : null)),
    teacherName: e.teacherName || (e.teacherId ? tchMap.get(e.teacherId) || null : null),
    questionCount: Array.isArray(e.questions) ? e.questions.length : Number(e.questionCount || 0),
  }));
}

async function hydratePgMaterials(materialRows: any[]): Promise<any[]> {
  if (!Array.isArray(materialRows) || materialRows.length === 0) return [];
  const repos = runtimeStorage.getRepositories();
  const [pgClasses, pgDivisions, pgSubjects, teachersRes, adminsRes] = await Promise.all([
    repos.academicStructure.listClasses(true),
    repos.academicStructure.listDivisions(undefined, true),
    repos.academicStructure.listSubjects(),
    repos.userAuth.listUsers({ role: 'teacher' }, { page: 1, limit: 1000 }),
    repos.userAuth.listUsers({ role: 'superadmin' }, { page: 1, limit: 100 }),
  ]);
  const clsMap = new Map(pgClasses.map((c) => [c.id, c.name]));
  const divMap = new Map(pgDivisions.map((d) => [d.id, d.name]));
  const subMap = new Map(pgSubjects.map((s) => [s.id, s.name]));
  const userMap = new Map([...teachersRes.items, ...adminsRes.items].map((u) => [u.id, u.name]));
  return materialRows.map((m) => ({
    ...m,
    subjectName: m.subjectName || subMap.get(m.subjectId) || null,
    className: m.className || clsMap.get(m.classId) || null,
    divisionName: m.divisionName || (m.divisionId === 'all' ? 'All Divisions' : (m.divisionId ? divMap.get(m.divisionId) || null : null)),
    teacherName: m.teacherName || (m.teacherId ? userMap.get(m.teacherId) || null : null),
  }));
}

async function hydratePgSubmissions(subRows: any[]): Promise<any[]> {
  if (!Array.isArray(subRows) || subRows.length === 0) return [];
  const repos = runtimeStorage.getRepositories();
  const [examsRes, pgSubjects, pgClasses, pgDivisions, studentsRes] = await Promise.all([
    repos.exams.listExams({}, { page: 1, limit: 5000 }),
    repos.academicStructure.listSubjects(),
    repos.academicStructure.listClasses(true),
    repos.academicStructure.listDivisions(undefined, true),
    repos.userAuth.listUsers({ role: 'student' }, { page: 1, limit: 5000 }),
  ]);
  const examMap = new Map(examsRes.items.map((e) => [e.id, e]));
  const subMap = new Map(pgSubjects.map((s) => [s.id, s.name]));
  const clsMap = new Map(pgClasses.map((c) => [c.id, c.name]));
  const divMap = new Map(pgDivisions.map((d) => [d.id, d.name]));
  const stuMap = new Map(studentsRes.items.map((s) => [s.id, s]));
  return subRows.map((sub) => {
    const ex = examMap.get(sub.examId);
    const stu = stuMap.get(sub.studentId);
    return {
      ...sub,
      examTitle: sub.examTitle || ex?.title || null,
      subjectId: sub.subjectId || ex?.subjectId || null,
      subjectName: sub.subjectName || (ex?.subjectId ? subMap.get(ex.subjectId) || null : null),
      studentName: sub.studentName || stu?.name || null,
      studentRollNo: sub.studentRollNo || stu?.rollNo || null,
      className: sub.className || clsMap.get(sub.classId) || null,
      divisionName: sub.divisionName || (sub.divisionId ? divMap.get(sub.divisionId) || null : null),
    };
  });
}

function requireRole(...roles: string[]) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!req.user) {
      opsMetrics.recordSecurityEvent('auth_401');
      opsLogger.security({
        event: 'AUTH_REQUIRED_MISSING_USER',
        requestId: (req as any).requestId || null,
        method: req.method,
        path: req.path,
        status: 401,
      });
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!roles.includes(req.user.role)) {
      opsMetrics.recordSecurityEvent('forbidden_403');
      opsLogger.security({
        event: 'RBAC_FORBIDDEN',
        requestId: (req as any).requestId || null,
        method: req.method,
        path: req.path,
        status: 403,
        userId: req.user.id,
        role: req.user.role,
        requiredRoles: roles,
      });
      return res.status(403).json({ error: 'Forbidden: Insufficient privileges' });
    }
    next();
  };
}

// Reusable Permission & Policy Helpers (Modularized for Task 2 & Task 3 DB migration)
function getTeacherAssignedClassIds(teacher: any): Set<string> {
  const assigned = new Set<string>();
  if (teacher && Array.isArray(teacher.assignedSubjects)) {
    teacher.assignedSubjects.forEach((asg: any) => {
      if (asg.classId) assigned.add(asg.classId);
    });
  }
  return assigned;
}

function canTeacherAccessClass(user: any, classId: string): boolean {
  if (!user) return false;
  if (user.role === 'superadmin') return true;
  if (user.role !== 'teacher') return false;
  const assigned = getTeacherAssignedClassIds(user);
  if (assigned.size === 0) return false; // Fail-closed: unassigned teachers have no class access
  return Boolean(classId) && assigned.has(classId);
}

function canTeacherAccessSubject(user: any, classId: string, subjectId: string): boolean {
  if (!user) return false;
  if (user.role === 'superadmin') return true;
  if (!canTeacherAccessClass(user, classId)) return false;
  if (!subjectId) return false;
  const assignments = Array.isArray(user.assignedSubjects) ? user.assignedSubjects : [];
  return assignments.some((asg: any) => asg.classId === classId && (!asg.subjectId || asg.subjectId === subjectId));
}

const EXAM_SUBMIT_GRACE_MS = 60 * 1000; // Explicit 60-second transmission grace window

function getActiveSubmissions() {
  return (submissions || []).filter((s) => s && !s.rescheduled && !s.deleted);
}

function getActiveExamAttempt(examId: string, studentId: string) {
  return (examAttempts || []).find(
    (a) => a && a.examId === examId && a.studentId === studentId && !a.rescheduled && a.status !== 'rescheduled'
  );
}

function getExamCheatingAuditsForAttempt(studentId: string, examId: string, attemptId?: string | null) {
  return (cheatingAudits || []).filter((c) => {
    if (!c || c.studentId !== studentId || c.examId !== examId || c.superseded) return false;
    if (attemptId && c.attemptId && c.attemptId !== attemptId) return false;
    return true;
  });
}

function reverseSubmissionBonusPointsOnce(submission: any, targetStudent?: any) {
  if (!submission || submission.bonusPointsReversed) return;
  const student =
    targetStudent ||
    users.find((u) => u.id === submission.studentId && u.role === 'student');
  const awarded = Math.max(0, Number(submission.bonusPointsAwarded) || 0);
  if (student && awarded > 0) {
    student.bonusPoints = Math.max(0, (Number(student.bonusPoints) || 0) - awarded);
  }
  submission.bonusPointsReversed = true;
}

function getQuestionPoints(q: any, fallback = 10): number {
  return normalizeQuestionPoints(q, fallback);
}

function normalizeAndValidateExamQuestionsList(
  questionsList: any[],
  defaultPoints = 10
): { ok: true; questions: any[] } | { ok: false; error: string } {
  if (!Array.isArray(questionsList)) {
    return { ok: false, error: 'questions must be an array.' };
  }
  const normalized: any[] = [];
  for (let i = 0; i < questionsList.length; i++) {
    const res = validateAndNormalizeQuestionInput(questionsList[i], { defaultPoints });
    if ('error' in res) {
      return { ok: false, error: `Question #${i + 1}: ${res.error}` };
    }
    normalized.push(res.question);
  }
  return { ok: true, questions: normalized };
}

function doesExamMatchStudent(exam: any, student: any): { matchesClass: boolean; matchesDiv: boolean } {
  const effectiveClassId = String(exam?.classId || exam?.targetClassId || '').trim();
  const matchesClass = Boolean(effectiveClassId) && Boolean(student?.classId) && effectiveClassId === student.classId;
  const effectiveDivId = String(exam?.divisionId || exam?.targetDivisionId || '').trim();
  const matchesDiv =
    Boolean(exam?.isAllDivisions) ||
    effectiveDivId === 'all' ||
    (Boolean(effectiveDivId) && Boolean(student?.divisionId) && effectiveDivId === student.divisionId);
  return { matchesClass, matchesDiv };
}

function computeQuestionsTotalMarks(questionsList: any[], defaultPoints = 1): number {
  return (Array.isArray(questionsList) ? questionsList : []).reduce(
    (sum: number, q: any) => sum + getQuestionPoints(q, defaultPoints),
    0
  );
}

function getAttemptTiming(exam: any, attempt: any, nowMs: number = Date.now()) {
  const rawDur = Number(exam?.durationMinutes);
  const validDurationMin = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 30;
  const totalDurationMs = validDurationMin * 60 * 1000;

  const windowEndMs = exam?.endTime ? new Date(exam.endTime).getTime() : NaN;
  const hasWindowEnd = Number.isFinite(windowEndMs);

  let personalDeadlineMs = hasWindowEnd ? windowEndMs : nowMs + totalDurationMs;
  if (attempt?.startedAt) {
    const startedMs = new Date(attempt.startedAt).getTime();
    if (Number.isFinite(startedMs)) {
      const personalOnlyMs = startedMs + totalDurationMs;
      personalDeadlineMs = hasWindowEnd ? Math.min(personalOnlyMs, windowEndMs) : personalOnlyMs;
    }
  }

  const remainingSeconds = Math.max(0, Math.floor((personalDeadlineMs - nowMs) / 1000));
  const isExpired = nowMs > personalDeadlineMs;
  const isBeyondGrace = nowMs > personalDeadlineMs + EXAM_SUBMIT_GRACE_MS;
  return {
    durationMinutes: validDurationMin,
    totalDurationMs,
    personalDeadlineMs,
    remainingSeconds,
    isExpired,
    isBeyondGrace,
  };
}

function validateAndNormalizeExamConfig(params: {
  title: any;
  classId: any;
  divisionId: any;
  subjectId: any;
  startTime: any;
  endTime: any;
  durationMinutes: any;
  passingScore: any;
  status?: any;
  user: any;
  defaultDuration?: number;
}) {
  const examTitle = typeof params.title === 'string' ? params.title.trim() : '';
  if (!examTitle) {
    return { errorStatus: 400, error: 'Exam title is required and cannot be empty.' };
  }

  const classId = typeof params.classId === 'string' ? params.classId.trim() : '';
  if (!classId) {
    return { errorStatus: 400, error: 'classId is required and cannot be empty.' };
  }

  const cls = classes.find((c) => c.id === classId && !c.archived);
  if (!cls) {
    return { errorStatus: 400, error: `Invalid or nonexistent class "${classId}".` };
  }

  const subjectId = typeof params.subjectId === 'string' ? params.subjectId.trim() : '';
  if (!subjectId) {
    return { errorStatus: 400, error: 'subjectId is required and cannot be empty.' };
  }

  const subj = subjects.find((s) => s.id === subjectId);
  if (!subj) {
    return { errorStatus: 400, error: `Invalid or nonexistent subject "${subjectId}".` };
  }

  const classSubjMappings = (classSubjects || []).filter((cs) => cs.classId === classId);
  if (classSubjMappings.length > 0 && !classSubjMappings.some((cs) => cs.subjectId === subjectId)) {
    return { errorStatus: 400, error: `Subject "${subjectId}" is not offered for class "${cls.name}".` };
  }

  if (params.user?.role === 'teacher') {
    if (!canTeacherAccessClass(params.user, classId)) {
      return { errorStatus: 403, error: 'You are only authorized to manage exams for classes assigned to your faculty profile.' };
    }
    if (!canTeacherAccessSubject(params.user, classId, subjectId)) {
      return { errorStatus: 403, error: 'You are not authorized to assign exams for subjects outside your faculty profile.' };
    }
  }

  const divisionId =
    params.divisionId !== undefined && params.divisionId !== null && String(params.divisionId).trim() !== ''
      ? String(params.divisionId).trim()
      : 'all';
  const div = divisionId === 'all'
    ? null
    : divisions.find((d) => d.id === divisionId && d.classId === classId && !d.archived);
  if (divisionId !== 'all' && !div) {
    return { errorStatus: 400, error: `Invalid division "${divisionId}" for class "${cls.name}".` };
  }

  if (params.status !== undefined && !['draft', 'published', 'completed', 'cancelled'].includes(String(params.status))) {
    return { errorStatus: 400, error: 'Invalid exam status. Must be draft, published, completed, or cancelled.' };
  }

  const rawDuration = params.durationMinutes !== undefined ? params.durationMinutes : (params.defaultDuration ?? 30);
  if (
    rawDuration === null ||
    rawDuration === '' ||
    typeof rawDuration === 'boolean' ||
    !Number.isFinite(Number(rawDuration)) ||
    Number(rawDuration) <= 0
  ) {
    return { errorStatus: 400, error: 'durationMinutes must be a positive number greater than 0.' };
  }
  const durationMinutes = Number(rawDuration);

  const rawPassing = params.passingScore !== undefined ? params.passingScore : 40;
  if (
    rawPassing === null ||
    rawPassing === '' ||
    typeof rawPassing === 'boolean' ||
    !Number.isFinite(Number(rawPassing)) ||
    Number(rawPassing) < 0 ||
    Number(rawPassing) > 100
  ) {
    return { errorStatus: 400, error: 'passingScore must be a number between 0 and 100.' };
  }
  const passingScore = Number(rawPassing);

  const startRaw = params.startTime !== undefined ? params.startTime : new Date().toISOString();
  const endRaw = params.endTime !== undefined ? params.endTime : new Date(Date.now() + Math.max(durationMinutes + 120, 120) * 60 * 1000).toISOString();
  const startDate = new Date(startRaw);
  const endDate = new Date(endRaw);
  if (!startRaw || isNaN(startDate.getTime()) || !endRaw || isNaN(endDate.getTime())) {
    return { errorStatus: 400, error: 'Invalid startTime or endTime date format.' };
  }
  if (startDate.getTime() >= endDate.getTime()) {
    return { errorStatus: 400, error: 'startTime must be strictly earlier than endTime.' };
  }

  return {
    ok: true as const,
    examTitle,
    classId,
    subjectId,
    divisionId,
    cls,
    subj,
    div,
    durationMinutes,
    passingScore,
    startTime: startDate.toISOString(),
    endTime: endDate.toISOString(),
    status: params.status !== undefined ? String(params.status) : 'draft',
  };
}

function canParentAccessStudent(user: any, student: any): boolean {
  if (!user || !student || student.role !== 'student') return false;
  if (user.role === 'superadmin') return true;
  if (user.role === 'teacher') return canTeacherAccessClass(user, student.classId);
  if (user.role !== 'parent') return false;
  return student.parentId === user.id || (Array.isArray(user.childrenIds) && user.childrenIds.includes(student.id));
}

function getParentLinkedChildIds(parentUser: any): Set<string> {
  const ids = new Set<string>();
  if (!parentUser || parentUser.role !== 'parent') return ids;
  users.forEach((u) => {
    if (u.role === 'student' && canParentAccessStudent(parentUser, u)) {
      ids.add(u.id);
    }
  });
  return ids;
}

function isNotificationVisibleToUser(user: any, n: any, linkedChildIds: Set<string>): boolean {
  if (!user || !n) return false;
  const targetUid = typeof n.targetUserId === 'string' ? n.targetUserId.trim() : '';
  if (targetUid) {
    if (n.targetRole === 'parent') {
      return user.role === 'parent' && (targetUid === user.id || linkedChildIds.has(targetUid));
    }
    if (user.role === 'parent' && n.targetRole === 'student' && linkedChildIds.has(targetUid)) {
      return true;
    }
    if (n.targetRole && n.targetRole !== 'all' && n.targetRole !== user.role) {
      return false;
    }
    return targetUid === user.id;
  }
  if (!n.targetRole || n.targetRole === 'all') return true;
  if (n.targetRole === user.role) return true;
  if (user.role === 'parent' && n.targetRole === 'student') return true;
  return false;
}

function isNotificationReadByUser(n: any, userId: string): boolean {
  if (n?.read === true) {
    return true;
  }
  if (Array.isArray(n?.readBy)) {
    return n.readBy.includes(userId);
  }
  return false;
}

function markNotificationReadForUser(n: any, userId: string) {
  if (!Array.isArray(n.readBy)) {
    n.readBy = [];
  }
  if (!n.readBy.includes(userId)) {
    n.readBy.push(userId);
  }
}

const noticeReadsStore: Record<string, string[]> = {};
const facultySchoolNoticePermissionStore: Record<string, boolean> = {};

function createNotificationSafe(params: {
  title: string;
  message: string;
  category?: string;
  targetRole: string;
  targetUserId?: string;
  linkTab?: string;
  linkId?: string;
  metadata?: Record<string, any>;
  eventKey?: string;
}): boolean {
  try {
    if (!params.title || !params.message) return false;
    if (!Array.isArray(appNotifications)) {
      appNotifications = [];
    }
    if (params.eventKey) {
      const exists = appNotifications.some(
        (n) =>
          n &&
          n.eventKey === params.eventKey &&
          n.targetRole === params.targetRole &&
          (n.targetUserId || '') === (params.targetUserId || '')
      );
      if (exists) return false;
    }
    const newNotif = {
      id: `notif-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      title: params.title,
      message: params.message,
      category: params.category || 'exam',
      targetRole: params.targetRole,
      ...(params.targetUserId ? { targetUserId: params.targetUserId } : {}),
      linkTab: params.linkTab || 'exams',
      ...(params.linkId ? { linkId: params.linkId } : {}),
      metadata: params.metadata || {},
      ...(params.eventKey ? { eventKey: params.eventKey } : {}),
      timestamp: new Date().toISOString(),
      read: false,
      readBy: [],
    };
    appNotifications.unshift(newNotif);
    return true;
  } catch (err) {
    console.error('Notification creation error (non-fatal):', err);
    return false;
  }
}

async function persistNotification(params: {
  title: string;
  message: string;
  category?: string;
  targetRole: string;
  targetUserId?: string;
  linkTab?: string;
  linkId?: string;
  metadata?: Record<string, any>;
  eventKey?: string;
}): Promise<boolean> {
  try {
    if (!params.title || !params.message) return false;
    if (isPostgresMode()) {
      const repos = runtimeStorage.getRepositories();
      return await repos.notifications.createIfNotExists({
        id: `notif-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        title: params.title,
        message: params.message,
        category: params.category || 'announcement',
        targetRole: params.targetRole || 'all',
        targetUserId: params.targetUserId || null,
        linkTab: params.linkTab || 'exams',
        linkId: params.linkId || null,
        metadata: params.metadata || {},
        eventKey: params.eventKey || null,
        legacyReadAll: false,
        createdAt: new Date().toISOString(),
      });
    }
    return createNotificationSafe(params);
  } catch (err) {
    console.error('Notification persistence error (non-fatal):', err);
    return false;
  }
}

async function loadAllUsersForNotifications(): Promise<any[]> {
  if (isPostgresMode()) {
    const repos = runtimeStorage.getRepositories();
    const res = await repos.userAuth.listUsers({}, { page: 1, limit: 5000 });
    const hydrated = await Promise.all(res.items.map((u) => hydratePgUserForAuth(u)));
    const statusRes = await pool.query(`SELECT id, COALESCE(account_status, 'active') AS account_status FROM users`).catch(() => ({ rows: [] }));
    const statusMap = new Map((statusRes.rows || []).map((r: any) => [r.id, r.account_status]));
    return hydrated.map((u) => ({
      ...u,
      accountStatus: statusMap.get(u.id) || 'active',
    }));
  }
  return (users || []).map((u) => ({
    ...u,
    accountStatus: u.accountStatus || userControlMetaStore[u.id]?.accountStatus || 'active',
  }));
}

function getLinkedParentsForStudentFromList(studentId: string, allUsers: any[]): any[] {
  return allUsers.filter((u) => {
    if (!u || u.role !== 'parent') return false;
    if (u.accountStatus && u.accountStatus !== 'active') return false;
    const childIds = Array.isArray(u.childrenIds) ? u.childrenIds : [];
    const stu = allUsers.find((s) => s.id === studentId);
    return childIds.includes(studentId) || (stu && stu.parentId === u.id);
  });
}

function getEligibleStudentsFromList(exam: any, allUsers: any[]): any[] {
  if (!exam) return [];
  return allUsers.filter((u) => {
    if (!u || u.role !== 'student') return false;
    if (u.accountStatus && u.accountStatus !== 'active') return false;
    const { matchesClass, matchesDiv } = doesExamMatchStudent(exam, u);
    return matchesClass && matchesDiv;
  });
}

function getEligibleStudentsForExam(exam: any): any[] {
  return getEligibleStudentsFromList(exam, users || []);
}

async function notifyExamLifecycleEvent(
  exam: any,
  eventType: 'published' | 'schedule_changed' | 'cancelled' | 'deleted' | 'approaching' | 'reminder_24h' | 'reminder_15m' | 'starting_now'
): Promise<number> {
  if (!exam || !exam.id) return 0;
  let created = 0;
  const safeTitle = String(exam.title || 'Examination').trim();
  const scheduleSig = `${exam.startTime || ''}|${exam.endTime || ''}|${exam.durationMinutes || ''}`;
  const startLabel = formatSchoolDateTime(exam.startTime);

  let title = '';
  let message = '';
  let keyPrefix = '';
  let category = 'exam';
  let actionHint: string | undefined;

  if (eventType === 'published') {
    title = `New Exam Scheduled: ${safeTitle}`;
    message = `New ${safeTitle} has been scheduled (${startLabel}).`;
    keyPrefix = `exam_published:${exam.id}`;
  } else if (eventType === 'schedule_changed') {
    title = `Exam Schedule Updated: ${safeTitle}`;
    message = `Your examination schedule for "${safeTitle}" has been updated (${startLabel}).`;
    keyPrefix = `exam_schedule:${exam.id}:${scheduleSig}`;
  } else if (eventType === 'cancelled') {
    title = `Exam Cancelled: ${safeTitle}`;
    message = `The examination "${safeTitle}" has been cancelled or postponed.`;
    keyPrefix = `exam_cancelled:${exam.id}`;
  } else if (eventType === 'deleted') {
    title = `Exam Removed: ${safeTitle}`;
    message = `The examination "${safeTitle}" has been removed from the schedule.`;
    keyPrefix = `exam_deleted:${exam.id}`;
  } else if (eventType === 'reminder_24h' || eventType === 'approaching') {
    title = `Upcoming Exam Reminder: ${safeTitle}`;
    message = `Reminder: "${safeTitle}" is scheduled within 24 hours (${startLabel}).`;
    keyPrefix = `exam_reminder_24h:${exam.id}`;
    category = 'deadline';
  } else if (eventType === 'reminder_15m') {
    title = `Exam Starts in 15 Minutes: ${safeTitle}`;
    message = `Your ${safeTitle} starts in 15 minutes (${startLabel}).`;
    keyPrefix = `exam_reminder_15m:${exam.id}`;
    category = 'deadline';
  } else if (eventType === 'starting_now') {
    title = `Test Starting Now: ${safeTitle}`;
    message = `Your examination "${safeTitle}" is starting now. Click here to begin.`;
    keyPrefix = `exam_starting_now:${exam.id}`;
    category = 'exam';
    actionHint = 'start_test';
  }

  const allUsers = await loadAllUsersForNotifications();
  const eligibleStudents = getEligibleStudentsFromList(exam, allUsers);

  for (const stu of eligibleStudents) {
    if (
      await persistNotification({
        title,
        message,
        category,
        targetRole: 'student',
        targetUserId: stu.id,
        linkTab: 'exams',
        linkId: exam.id,
        metadata: {
          examId: exam.id,
          eventType,
          classId: exam.classId,
          divisionId: exam.divisionId,
          ...(actionHint ? { action: actionHint } : {}),
        },
        eventKey: `${keyPrefix}:${stu.id}`,
      })
    ) {
      created++;
    }

    // Parents receive scheduled, reminder, updated, and cancelled exam notifications (not Start Test button)
    if (eventType !== 'starting_now') {
      const parents = getLinkedParentsForStudentFromList(stu.id, allUsers);
      for (const par of parents) {
        const parentMsg =
          eventType === 'published'
            ? `New examination scheduled for ${stu.name}: ${safeTitle} (${startLabel}).`
            : eventType === 'reminder_15m'
            ? `${stu.name}'s "${safeTitle}" starts in 15 minutes (${startLabel}).`
            : eventType === 'reminder_24h' || eventType === 'approaching'
            ? `Reminder for ${stu.name}: "${safeTitle}" is scheduled at ${startLabel}.`
            : eventType === 'schedule_changed'
            ? `Schedule updated for ${stu.name}'s "${safeTitle}" (${startLabel}).`
            : `${stu.name}'s "${safeTitle}" has been cancelled or removed.`;
        if (
          await persistNotification({
            title: `${title} (${stu.name})`,
            message: parentMsg,
            category,
            targetRole: 'parent',
            targetUserId: par.id,
            linkTab: 'exams',
            linkId: exam.id,
            metadata: {
              examId: exam.id,
              eventType,
              childId: stu.id,
              childName: stu.name,
              classId: exam.classId,
              divisionId: exam.divisionId,
            },
            eventKey: `${keyPrefix}:parent:${par.id}:child:${stu.id}`,
          })
        ) {
          created++;
        }
      }
    }
  }

  // Faculty & Admin receive lifecycle changes (published, schedule_changed, cancelled, deleted)
  if (eventType === 'published' || eventType === 'schedule_changed' || eventType === 'cancelled' || eventType === 'deleted') {
    if (exam.teacherId) {
      const teacherUser = allUsers.find((u) => u.id === exam.teacherId && u.role === 'teacher');
      if (
        teacherUser &&
        (await persistNotification({
          title,
          message,
          category,
          targetRole: 'teacher',
          targetUserId: teacherUser.id,
          linkTab: 'exams',
          linkId: exam.id,
          metadata: { examId: exam.id, eventType, classId: exam.classId, divisionId: exam.divisionId },
          eventKey: `${keyPrefix}:${teacherUser.id}`,
        }))
      ) {
        created++;
      }
    }

    const admins = allUsers.filter((u) => u && u.role === 'superadmin');
    for (const adm of admins) {
      if (
        await persistNotification({
          title,
          message,
          category,
          targetRole: 'superadmin',
          targetUserId: adm.id,
          linkTab: 'exams',
          linkId: exam.id,
          metadata: { examId: exam.id, eventType, classId: exam.classId, divisionId: exam.divisionId },
          eventKey: `${keyPrefix}:${adm.id}`,
        })
      ) {
        created++;
      }
    }
  }

  if (!isPostgresMode() && created > 0) saveStateToDisk();
  return created;
}

async function notifyStudentExamEvent(
  exam: any,
  student: any,
  eventType: 'rescheduled' | 'submitted' | 'results_published',
  uniqueRef?: string
): Promise<number> {
  if (!exam || !student) return 0;
  let created = 0;
  const safeTitle = String(exam.title || 'Examination').trim();
  const ref = uniqueRef || `${Date.now()}`;
  const allUsers = await loadAllUsersForNotifications();
  const linkedParents = getLinkedParentsForStudentFromList(student.id, allUsers);

  if (eventType === 'rescheduled') {
    if (
      await persistNotification({
        title: `Exam Rescheduled: ${safeTitle}`,
        message: `Your attempt for "${safeTitle}" has been rescheduled. You may retake the examination within the active window.`,
        category: 'exam',
        targetRole: 'student',
        targetUserId: student.id,
        linkTab: 'exams',
        linkId: exam.id,
        metadata: { examId: exam.id, eventType },
        eventKey: `exam_rescheduled:${exam.id}:${student.id}:${ref}`,
      })
    ) {
      created++;
    }
    if (exam.teacherId) {
      if (
        await persistNotification({
          title: `Exam Rescheduled: ${safeTitle}`,
          message: `${student.name}'s attempt for "${safeTitle}" was rescheduled.`,
          category: 'exam',
          targetRole: 'teacher',
          targetUserId: exam.teacherId,
          linkTab: 'submissions',
          linkId: exam.id,
          metadata: { examId: exam.id, eventType, studentId: student.id },
          eventKey: `exam_rescheduled:${exam.id}:${student.id}:${ref}:${exam.teacherId}`,
        })
      ) {
        created++;
      }
    }
  } else if (eventType === 'submitted') {
    if (
      await persistNotification({
        title: `Exam Submitted: ${safeTitle}`,
        message: `Your submission for "${safeTitle}" has been recorded successfully.`,
        category: 'exam',
        targetRole: 'student',
        targetUserId: student.id,
        linkTab: 'exams',
        linkId: exam.id,
        metadata: { examId: exam.id, eventType },
        eventKey: `exam_submitted:${exam.id}:${student.id}:${ref}`,
      })
    ) {
      created++;
    }
    if (exam.teacherId) {
      if (
        await persistNotification({
          title: `New Submission / Evaluation Pending: ${safeTitle}`,
          message: `${student.name} submitted "${safeTitle}". Review or evaluate the submission.`,
          category: 'exam',
          targetRole: 'teacher',
          targetUserId: exam.teacherId,
          linkTab: 'submissions',
          linkId: exam.id,
          metadata: { examId: exam.id, eventType, studentId: student.id },
          eventKey: `exam_submitted:${exam.id}:${student.id}:${ref}:${exam.teacherId}`,
        })
      ) {
        created++;
      }
    }
    for (const par of linkedParents) {
      if (
        await persistNotification({
          title: `Exam Completed: ${safeTitle} (${student.name})`,
          message: `${student.name} has completed and submitted "${safeTitle}".`,
          category: 'exam',
          targetRole: 'parent',
          targetUserId: par.id,
          linkTab: 'exams',
          linkId: exam.id,
          metadata: { examId: exam.id, eventType, childId: student.id, childName: student.name },
          eventKey: `exam_submitted:${exam.id}:${student.id}:${ref}:parent:${par.id}`,
        })
      ) {
        created++;
      }
    }
  } else if (eventType === 'results_published') {
    if (
      await persistNotification({
        title: `Results Available: ${safeTitle}`,
        message: `Your examination result for "${safeTitle}" is now available.`,
        category: 'result',
        targetRole: 'student',
        targetUserId: student.id,
        linkTab: 'results',
        linkId: exam.id,
        metadata: { examId: exam.id, eventType },
        eventKey: `exam_results:${exam.id}:${student.id}:${ref}`,
      })
    ) {
      created++;
    }
    for (const par of linkedParents) {
      if (
        await persistNotification({
          title: `Result Published: ${safeTitle} (${student.name})`,
          message: `${student.name}'s examination result for "${safeTitle}" is now available.`,
          category: 'result',
          targetRole: 'parent',
          targetUserId: par.id,
          linkTab: 'results',
          linkId: exam.id,
          metadata: { examId: exam.id, eventType, childId: student.id, childName: student.name },
          eventKey: `exam_results:${exam.id}:${student.id}:${ref}:parent:${par.id}`,
        })
      ) {
        created++;
      }
    }
  }

  if (!isPostgresMode() && created > 0) saveStateToDisk();
  return created;
}

async function emitApproachingExamNotifications(): Promise<number> {
  try {
    const nowMs = Date.now();
    const horizon24hMs = nowMs + 24 * 60 * 60 * 1000;
    const horizon15mMs = nowMs + 15 * 60 * 1000;
    let totalCreated = 0;

    let allExamsList: any[] = [];
    if (isPostgresMode()) {
      const exRes = await runtimeStorage.getRepositories().exams.listExams({ status: 'published' }, { page: 1, limit: 1000 });
      allExamsList = exRes.items || [];
    } else {
      allExamsList = (exams || []).filter((e) => e && e.status === 'published');
    }

    for (const exam of allExamsList) {
      if (!exam || exam.status !== 'published' || !exam.startTime) continue;
      const startMs = new Date(exam.startTime).getTime();
      const endMs = exam.endTime ? new Date(exam.endTime).getTime() : startMs + (Number(exam.durationMinutes) || 60) * 60 * 1000;
      if (!Number.isFinite(startMs)) continue;

      if (startMs <= nowMs && (!Number.isFinite(endMs) || nowMs <= endMs)) {
        totalCreated += await notifyExamLifecycleEvent(exam, 'starting_now');
      } else if (startMs > nowMs && startMs <= horizon15mMs) {
        totalCreated += await notifyExamLifecycleEvent(exam, 'reminder_15m');
      } else if (startMs > nowMs && startMs <= horizon24hMs) {
        totalCreated += await notifyExamLifecycleEvent(exam, 'reminder_24h');
      }
    }
    return totalCreated;
  } catch (err) {
    console.error('Approaching exam notification check error (non-fatal):', err);
    return 0;
  }
}

async function notifyNoticeLifecycleEvent(
  notice: any,
  eventType: 'published' | 'pending_approval' | 'approved' | 'rejected' | 'updated' | 'withdrawn'
): Promise<number> {
  if (!notice || !notice.id) return 0;
  let created = 0;
  const allUsers = await loadAllUsersForNotifications();
  const safeTitle = String(notice.title || 'School Notice').trim();
  const isUrgent = notice.priority === 'urgent' || notice.category === 'Urgent Alert';

  if (eventType === 'pending_approval') {
    const admins = allUsers.filter((u) => u && u.role === 'superadmin');
    for (const adm of admins) {
      if (
        await persistNotification({
          title: `Faculty Notice Pending Approval: ${safeTitle}`,
          message: `${notice.authorName || 'Faculty'} submitted a class notice "${safeTitle}" for Admin review.`,
          category: 'announcement',
          targetRole: 'superadmin',
          targetUserId: adm.id,
          linkTab: 'notices',
          linkId: notice.id,
          metadata: { noticeId: notice.id, eventType, classId: notice.classId, divisionId: notice.divisionId },
          eventKey: `notice_pending:${notice.id}:${adm.id}`,
        })
      ) {
        created++;
      }
    }
    return created;
  }

  if (eventType === 'rejected') {
    if (notice.authorId) {
      if (
        await persistNotification({
          title: `Notice Not Approved: ${safeTitle}`,
          message: `Your notice "${safeTitle}" was rejected by Admin.${notice.reviewNote ? ` Note: ${notice.reviewNote}` : ''}`,
          category: 'announcement',
          targetRole: 'teacher',
          targetUserId: notice.authorId,
          linkTab: 'notices',
          linkId: notice.id,
          metadata: { noticeId: notice.id, eventType },
          eventKey: `notice_rejected:${notice.id}:${notice.authorId}`,
        })
      ) {
        created++;
      }
    }
    return created;
  }

  if (eventType === 'approved' && notice.authorId) {
    if (
      await persistNotification({
        title: `Notice Approved & Published: ${safeTitle}`,
        message: `Your notice "${safeTitle}" has been approved by Admin and published to the target audience.`,
        category: 'announcement',
        targetRole: 'teacher',
        targetUserId: notice.authorId,
        linkTab: 'notices',
        linkId: notice.id,
        metadata: { noticeId: notice.id, eventType },
        eventKey: `notice_approved_author:${notice.id}:${notice.authorId}`,
      })
    ) {
      created++;
    }
  }

  const aud = String(notice.targetAudience || 'All').toLowerCase();
  const targetClassId = notice.classId || '';
  const targetDivId = notice.divisionId || '';
  const actionLabel =
    eventType === 'withdrawn'
      ? `Notice Withdrawn: ${safeTitle}`
      : eventType === 'updated'
      ? `Notice Updated: ${safeTitle}`
      : isUrgent
      ? `Urgent Notice: ${safeTitle}`
      : `New Notice: ${safeTitle}`;
  const bodyMsg =
    eventType === 'withdrawn'
      ? `The notice "${safeTitle}" has been withdrawn.`
      : eventType === 'updated'
      ? `The notice "${safeTitle}" has been updated.`
      : String(notice.content || '').slice(0, 160);
  const sig = eventType === 'updated' ? `${Date.now()}` : eventType;

  for (const u of allUsers) {
    if (!u || u.role === 'superadmin') continue;
    if (u.accountStatus && u.accountStatus !== 'active') continue;
    if (u.id === notice.authorId) continue;

    let matches = false;
    if (u.role === 'teacher') {
      if (aud === 'all' || aud.includes('faculty') || aud.includes('teacher') || aud.includes('staff')) {
        matches = !targetClassId || canTeacherAccessClass(u, targetClassId);
      }
    } else if (u.role === 'student') {
      if (aud === 'all' || aud.includes('student')) {
        matches =
          (!targetClassId || u.classId === targetClassId) &&
          (!targetDivId || targetDivId === 'all' || u.divisionId === targetDivId);
      }
    } else if (u.role === 'parent') {
      if (aud === 'all' || aud.includes('parent')) {
        if (!targetClassId) {
          matches = true;
        } else {
          const children = allUsers.filter(
            (c) => c.role === 'student' && ((Array.isArray(u.childrenIds) && u.childrenIds.includes(c.id)) || c.parentId === u.id)
          );
          matches = children.some(
            (c) => c.classId === targetClassId && (!targetDivId || targetDivId === 'all' || c.divisionId === targetDivId)
          );
        }
      }
    }

    if (matches) {
      if (
        await persistNotification({
          title: actionLabel,
          message: bodyMsg,
          category: 'announcement',
          targetRole: u.role,
          targetUserId: u.id,
          linkTab: 'notices',
          linkId: notice.id,
          metadata: { noticeId: notice.id, eventType, urgent: isUrgent, classId: targetClassId || undefined },
          eventKey: `notice_${sig}:${notice.id}:${u.id}`,
        })
      ) {
        created++;
      }
    }
  }
  return created;
}

function isNoticeVisibleToUser(user: any, notice: any, allUsersList?: any[]): boolean {
  if (!user || !notice) return false;
  if (user.role === 'superadmin') return true;
  const status = notice.status || 'approved';
  if (notice.authorId && notice.authorId === user.id) return true;
  if (status !== 'approved') return false;
  if (notice.expiresAt) {
    const expMs = new Date(notice.expiresAt).getTime();
    if (Number.isFinite(expMs) && expMs < Date.now()) return false;
  }

  const rawAud = String(notice.targetAudience || 'All').trim().toLowerCase();
  const targetClassId = notice.classId || '';
  const targetDivId = notice.divisionId || '';

  if (user.role === 'teacher') {
    const roleMatch = !rawAud || rawAud === 'all' || rawAud.includes('faculty') || rawAud.includes('teacher') || rawAud.includes('staff');
    if (!roleMatch) return false;
    return !targetClassId || canTeacherAccessClass(user, targetClassId);
  }
  if (user.role === 'student') {
    const roleMatch = !rawAud || rawAud === 'all' || rawAud.includes('student');
    if (!roleMatch) return false;
    if (targetClassId && user.classId !== targetClassId) return false;
    if (targetDivId && targetDivId !== 'all' && user.divisionId !== targetDivId) return false;
    return true;
  }
  if (user.role === 'parent') {
    const roleMatch = !rawAud || rawAud === 'all' || rawAud.includes('parent');
    if (!roleMatch) return false;
    if (!targetClassId) return true;
    const poolUsers = allUsersList || users || [];
    const childIds = Array.isArray(user.childrenIds) ? user.childrenIds : [];
    const children = poolUsers.filter((c) => c.role === 'student' && (childIds.includes(c.id) || c.parentId === user.id));
    return children.some(
      (c) => c.classId === targetClassId && (!targetDivId || targetDivId === 'all' || c.divisionId === targetDivId)
    );
  }
  return false;
}

function canStudentTakeExam(student: any, exam: any): { allowed: boolean; status: number; error?: string } {
  if (!student || student.role !== 'student') {
    return { allowed: false, status: 403, error: 'Only enrolled students can take examinations' };
  }
  if (!exam) {
    return { allowed: false, status: 404, error: 'Exam not found' };
  }
  if (exam.status !== 'published') {
    return { allowed: false, status: 403, error: 'Exam is not published or is still in draft state' };
  }

  const now = new Date();
  if (exam.startTime && now < new Date(exam.startTime)) {
    return { allowed: false, status: 403, error: 'Exam time window has not opened yet' };
  }
  if (exam.endTime && now > new Date(exam.endTime)) {
    return { allowed: false, status: 403, error: 'Exam time window has expired' };
  }

  const { matchesClass, matchesDiv } = doesExamMatchStudent(exam, student);

  if (!matchesClass || !matchesDiv) {
    return { allowed: false, status: 403, error: 'Exam is not assigned to your class and division' };
  }

  const alreadySubmitted = submissions.some((s) => s.examId === exam.id && s.studentId === student.id && !s.rescheduled && !s.deleted);
  if (alreadySubmitted) {
    return { allowed: false, status: 403, error: 'You have already submitted this exam' };
  }

  return { allowed: true, status: 200 };
}

// In-Memory Login Rate Limiter (5 failed attempts per username+IP per 15 min -> 429)
interface LoginAttemptRecord {
  count: number;
  resetAt: number;
}
const loginRateLimits = new Map<string, LoginAttemptRecord>();

function isLoginRateLimited(key: string): boolean {
  const now = Date.now();
  const record = loginRateLimits.get(key);
  if (!record) return false;
  if (now > record.resetAt) {
    loginRateLimits.delete(key);
    return false;
  }
  return record.count >= 5;
}

function recordFailedLoginAttempt(key: string) {
  const now = Date.now();
  const record = loginRateLimits.get(key);
  if (!record || now > record.resetAt) {
    loginRateLimits.set(key, { count: 1, resetAt: now + 15 * 60 * 1000 });
  } else {
    record.count += 1;
  }
}

function clearLoginRateLimit(key: string) {
  loginRateLimits.delete(key);
}

// Hardened Login Handler
async function checkUserPassword(u: any, plainPassword: string): Promise<boolean> {
  if (!u || !plainPassword || typeof plainPassword !== 'string') return false;

  const trimmed = plainPassword.trim();

  // 1. Standard bcrypt hash comparison (non-blocking)
  if (u.password && typeof u.password === 'string') {
    if (u.password.startsWith('$2a$') || u.password.startsWith('$2b$') || u.password.startsWith('$2y$')) {
      try {
        if (await comparePasswordAsync(plainPassword, u.password)) {
          return true;
        }
        if (trimmed !== plainPassword && (await comparePasswordAsync(trimmed, u.password))) {
          return true;
        }
      } catch {
        // ignore
      }
      return false;
    }
  }

  // 2. Direct plaintext match (legacy) — upgrade to bcrypt hash immediately
  if (u.password && (u.password === plainPassword || u.password === trimmed)) {
    u.password = await bcrypt.hash(trimmed, 12);
    delete u.rawPassword;
    saveStateToDisk();
    return true;
  }

  return false;
}

const handleLoginCore = async (req: express.Request, res: express.Response, forcedRole?: PortalRole) => {
  const { username, email, identifier, password, expectedRole } = req.body || {};

  // Portal-role validation BEFORE any password verification
  let effectiveRole: PortalRole;
  if (forcedRole) {
    if (expectedRole !== undefined) {
      if (typeof expectedRole !== 'string' || !ALLOWED_PORTAL_ROLES.includes(expectedRole as PortalRole)) {
        return res.status(400).json({ error: 'Invalid expectedRole specified.' });
      }
      if (expectedRole !== forcedRole) {
        return res.status(400).json({ error: `This endpoint only accepts "${forcedRole}" portal logins.` });
      }
    }
    effectiveRole = forcedRole;
  } else {
    if (typeof expectedRole !== 'string' || !ALLOWED_PORTAL_ROLES.includes(expectedRole as PortalRole)) {
      return res.status(400).json({ error: 'A valid expectedRole (student, parent, teacher, superadmin) is required.' });
    }
    effectiveRole = expectedRole as PortalRole;
  }

  let lookup = (username || email || identifier || '').trim().toLowerCase();
  const clientIp = req.ip || req.socket.remoteAddress || '127.0.0.1';

  // Resolve shorthand aliases and canonical phone BEFORE rate-limit keying
  if (lookup === 'student' || lookup === 'rohan' || lookup === 'aarav') lookup = 'student.demo';
  else if (lookup === 'teacher' || lookup === 'sharma') lookup = 'teacher.demo';
  else if (lookup === 'admin' || lookup === 'principal' || lookup === 'director') lookup = 'admin';
  else if (lookup === 'parent') lookup = 'parent.demo';

  const normalizedPhone = normalizePhone(lookup);
  const canonicalRateLookup = normalizedPhone ? `phone:${normalizedPhone}` : lookup;
  const rateLimitKey = `${effectiveRole}:${canonicalRateLookup}:${clientIp}`;

  if (isLoginRateLimited(rateLimitKey)) {
    opsMetrics.recordSecurityEvent('rate_limit_429');
    opsLogger.security({
      event: 'LOGIN_RATE_LIMITED',
      requestId: (req as any).requestId || null,
      portal: effectiveRole,
      status: 429,
    });
    return res.status(429).json({ error: 'Too many failed login attempts. Please try again after 15 minutes.' });
  }

  // Same error message for unknown user, wrong password, and wrong portal
  const genericError = 'Invalid institutional credentials';

  if (!lookup || !password || typeof password !== 'string' || password.trim().length === 0) {
    recordFailedLoginAttempt(rateLimitKey);
    return res.status(401).json({ error: genericError });
  }

  // Enforce standard email syntax (user@domain.tld) when email is expected or supplied
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const isExplicitEmail = Boolean(email && typeof email === 'string' && email.trim().length > 0);
  if (isExplicitEmail || lookup.includes('@')) {
    if (!emailRegex.test(lookup)) {
      return res.status(400).json({ error: 'Invalid email format. Please provide a valid email address (e.g. user@domain.tld)' });
    }
  }

  if (isPostgresMode()) {
    try {
      const { userAuth } = runtimeStorage.getRepositories();
      const creds = await userAuth.findAuthCredentialsByIdentifier(lookup, effectiveRole as any);
      const canonicalUserRateKey = creds ? `${effectiveRole}:uid:${creds.id}:${clientIp}` : null;
      if (canonicalUserRateKey && isLoginRateLimited(canonicalUserRateKey)) {
        opsMetrics.recordSecurityEvent('rate_limit_429');
        opsLogger.security({
          event: 'LOGIN_RATE_LIMITED',
          requestId: (req as any).requestId || null,
          portal: effectiveRole,
          status: 429,
        });
        return res.status(429).json({ error: 'Too many failed login attempts. Please try again after 15 minutes.' });
      }
      const passwordOk = creds ? await comparePasswordAsync(password, creds.passwordHash) : false;
      if (!creds || !passwordOk) {
        recordFailedLoginAttempt(rateLimitKey);
        if (canonicalUserRateKey) recordFailedLoginAttempt(canonicalUserRateKey);
        opsMetrics.recordSecurityEvent('auth_401');
        opsLogger.security({
          event: 'LOGIN_FAILED',
          requestId: (req as any).requestId || null,
          portal: effectiveRole,
          userId: creds?.id || null,
          status: 401,
        });
        await userAuth.recordLoginAudit({
          id: `log-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
          userId: creds?.id ?? null,
          userName: creds?.username ?? lookup,
          role: creds ? creds.role : 'unauthenticated',
          identifier: lookup,
          ipAddress: clientIp,
          userAgent: String(req.headers['user-agent'] || 'Browser Client'),
          status: 'Failed',
          failureReason: `Invalid credentials for "${effectiveRole}" portal`,
        });
        return res.status(401).json({ error: genericError });
      }
      clearLoginRateLimit(rateLimitKey);
      if (canonicalUserRateKey) clearLoginRateLimit(canonicalUserRateKey);
      const pgUser = await userAuth.findById(creds.id);
      if (!pgUser) return res.status(401).json({ error: genericError });
      const ctrl = await getUserControlMeta(pgUser.id);
      if (ctrl.accountStatus !== 'active') {
        const statusMsg =
          ctrl.accountStatus === 'pending'
            ? 'Your account registration is pending Admin approval.'
            : ctrl.accountStatus === 'rejected'
            ? 'Your account registration was rejected by school administration.'
            : `Your account is currently ${ctrl.accountStatus}. Please contact school administration.`;
        return res.status(403).json({ error: statusMsg, accountStatus: ctrl.accountStatus });
      }
      const hydrated = await hydratePgUserForAuth(pgUser);
      await userAuth.recordLoginAudit({
        id: `log-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
        userId: hydrated.id,
        userName: hydrated.name,
        role: hydrated.role,
        identifier: hydrated.username || hydrated.email || hydrated.id,
        ipAddress: clientIp,
        userAgent: String(req.headers['user-agent'] || 'Browser Client'),
        status: 'Success',
      });
      const token = jwt.sign({ sub: hydrated.id, role: hydrated.role, tv: ctrl.tokenVersion }, JWT_SECRET, { expiresIn: '8h' });
      return res.json({
        success: true,
        token,
        user: hydrated,
        customClaims: {
          role: hydrated.role,
          school: 'Nexus Ranaji English School',
          classId: hydrated.classId || null,
          divisionId: hydrated.divisionId || null,
        },
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }

  const cleanDigits = lookup.replace(/\D/g, '');
  const cleanAlphanum = lookup.replace(/[^a-z0-9]/g, '');

  // Scope candidate accounts strictly to the requested effective portal role BEFORE password verification
  const portalUsers = users.filter((u) => u.role === effectiveRole);

  const candidateUsers = portalUsers.filter((u) => {
    // 1. Username exact or role-scoped prefix match
    if (u.username) {
      const uLower = u.username.toLowerCase();
      if (uLower === lookup) return true;
      if (uLower === `${effectiveRole}.${lookup}`) return true;
      if (uLower.replace(new RegExp(`^${effectiveRole}\\.`), '') === lookup) return true;
    }
    // 2. Email exact match
    if (u.email && u.email.toLowerCase() === lookup) return true;
    // 3. Roll number exact/alphanumeric match (digits-only fallback only when lookup itself is purely numeric)
    if (u.rollNo) {
      const rLower = u.rollNo.toLowerCase();
      if (rLower === lookup) return true;
      if (/^\d+$/.test(lookup) && rLower.replace(/\D/g, '') === lookup && !normalizedPhone) return true;
      if (rLower.replace(/[^a-z0-9]/g, '') === cleanAlphanum && cleanAlphanum.length > 0) return true;
    }
    // 4. Employee ID exact/alphanumeric match
    if (u.employeeId) {
      const eLower = u.employeeId.toLowerCase();
      if (eLower === lookup) return true;
      if (eLower.replace(/[^a-z0-9]/g, '') === cleanAlphanum && cleanAlphanum.length > 0) return true;
    }
    // 5. System ID exact match
    if (u.id && u.id.toLowerCase() === lookup) return true;
    // 6. Exact normalized phone match (no substring matching)
    if (normalizedPhone && normalizePhone(u.phone) === normalizedPhone) return true;
    // 7. Exact full name match (no ambiguous partial substring matching)
    if (u.name && u.name.toLowerCase() === lookup) return true;
    return false;
  });

  // Also enforce rate limit per canonical resolved user within this portal so identifier rotation cannot bypass limits
  const canonicalUserRateKey =
    candidateUsers.length === 1 ? `${effectiveRole}:uid:${candidateUsers[0].id}:${clientIp}` : null;
  if (canonicalUserRateKey && isLoginRateLimited(canonicalUserRateKey)) {
    opsMetrics.recordSecurityEvent('rate_limit_429');
    opsLogger.security({
      event: 'LOGIN_RATE_LIMITED',
      requestId: (req as any).requestId || null,
      portal: effectiveRole,
      status: 429,
    });
    return res.status(429).json({ error: 'Too many failed login attempts. Please try again after 15 minutes.' });
  }

  // Verify password ONCE per candidate within the requested portal only
  let matchedUser: any = undefined;
  for (const c of candidateUsers) {
    if (await checkUserPassword(c, password)) {
      matchedUser = c;
      break;
    }
  }

  if (!matchedUser) {
    recordFailedLoginAttempt(rateLimitKey);
    if (canonicalUserRateKey) {
      recordFailedLoginAttempt(canonicalUserRateKey);
    }
    opsMetrics.recordSecurityEvent('auth_401');
    opsLogger.security({
      event: 'LOGIN_FAILED',
      requestId: (req as any).requestId || null,
      portal: effectiveRole,
      userId: candidateUsers.length === 1 ? candidateUsers[0].id : null,
      status: 401,
    });
    loginAudits.unshift({
      id: `log-${Date.now()}`,
      timestamp: new Date().toISOString(),
      userId: candidateUsers.length === 1 ? candidateUsers[0].id : undefined,
      userName: candidateUsers.length === 1 ? candidateUsers[0].name : lookup,
      role: candidateUsers.length === 1 ? candidateUsers[0].role : 'unauthenticated',
      identifier: lookup,
      ipAddress: clientIp,
      userAgent: req.headers['user-agent'] || 'Browser Client',
      status: 'Failed',
      failureReason: `Invalid credentials for "${effectiveRole}" portal`,
    });
    return res.status(401).json({ error: genericError });
  }

  clearLoginRateLimit(rateLimitKey);
  if (canonicalUserRateKey) {
    clearLoginRateLimit(canonicalUserRateKey);
  }

  const jsonCtrl = await getUserControlMeta(matchedUser.id);
  if (jsonCtrl.accountStatus !== 'active') {
    const statusMsg =
      jsonCtrl.accountStatus === 'pending'
        ? 'Your account registration is pending Admin approval.'
        : jsonCtrl.accountStatus === 'rejected'
        ? 'Your account registration was rejected by school administration.'
        : `Your account is currently ${jsonCtrl.accountStatus}. Please contact school administration.`;
    return res.status(403).json({ error: statusMsg, accountStatus: jsonCtrl.accountStatus });
  }

  loginAudits.unshift({
    id: `log-${Date.now()}`,
    timestamp: new Date().toISOString(),
    userId: matchedUser.id,
    userName: matchedUser.name,
    role: matchedUser.role,
    identifier: matchedUser.username || matchedUser.rollNo || matchedUser.employeeId || matchedUser.email,
    ipAddress: clientIp,
    userAgent: req.headers['user-agent'] || 'Browser Client',
    status: 'Success',
  });

  const token = jwt.sign({ sub: matchedUser.id, role: matchedUser.role, tv: jsonCtrl.tokenVersion }, JWT_SECRET, { expiresIn: '8h' });

  return res.json({
    success: true,
    token,
    user: publicUser(matchedUser),
    customClaims: {
      role: matchedUser.role,
      school: 'Nexus Ranaji English School',
      classId: matchedUser.classId || null,
      divisionId: matchedUser.divisionId || null,
    },
  });
};

app.post('/api/auth/login', (req, res) => handleLoginCore(req, res));
app.post('/api/auth/student/login', (req, res) => handleLoginCore(req, res, 'student'));
app.post('/api/auth/faculty/login', (req, res) => handleLoginCore(req, res, 'teacher'));

// ==========================================
// SELF-REGISTRATION & ADMIN ACCOUNT CONTROL
// ==========================================
app.get('/api/auth/registration-options', async (req, res) => {
  try {
    if (isPostgresMode()) {
      const ac = runtimeStorage.getRepositories().academicStructure;
      const [pgClasses, pgDivisions] = await Promise.all([ac.listClasses(), ac.listDivisions()]);
      return res.json({ classes: pgClasses, divisions: pgDivisions });
    }
    return res.json({ classes, divisions });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

async function handleSelfRegistration(req: express.Request, res: express.Response, forcedRole?: 'student' | 'teacher' | 'parent') {
  try {
    const rawRole = String(forcedRole || req.body?.role || '').trim().toLowerCase();
    const role = rawRole === 'faculty' ? 'teacher' : rawRole;
    if (!['student', 'teacher', 'parent'].includes(role)) {
      return res.status(403).json({
        error: 'Only Student, Faculty, and Parent accounts can be self-registered. Privileged roles are forbidden.',
      });
    }

    const name = String(req.body?.name || '').trim();
    const email = req.body?.email ? String(req.body.email).trim().toLowerCase() : null;
    const phone = req.body?.phone ? String(req.body.phone).trim() : null;
    const password = String(req.body?.password || '');
    const verificationCode = String(req.body?.verificationCode || '').trim();

    if (!name || name.length < 2) {
      return res.status(400).json({ error: 'Full name is required.' });
    }
    if (!email && !phone) {
      return res.status(400).json({ error: 'Email or mobile number is required.' });
    }
    if (!password || password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }

    const admissionNumber = req.body?.admissionNumber ? String(req.body.admissionNumber).trim() : '';
    const employeeId = req.body?.employeeId ? String(req.body.employeeId).trim() : '';
    const classId = req.body?.classId ? String(req.body.classId).trim() : null;
    const divisionId = req.body?.divisionId ? String(req.body.divisionId).trim() : null;
    const rawChildAdm = req.body?.childAdmissionNumbers ?? req.body?.childAdmissionNumber;
    const childAdmissionNumbers: string[] = Array.isArray(rawChildAdm)
      ? rawChildAdm.map((s) => String(s).trim()).filter(Boolean)
      : typeof rawChildAdm === 'string'
      ? rawChildAdm.split(',').map((s) => s.trim()).filter(Boolean)
      : [];

    const usernameBase = String(
      req.body?.username ||
        (role === 'student'
          ? admissionNumber.toLowerCase()
          : role === 'teacher'
          ? employeeId.toLowerCase()
          : (email || phone || name).toLowerCase())
    )
      .replace(/[^a-z0-9._-]/g, '')
      .slice(0, 40);
    if (!usernameBase || usernameBase.length < 3) {
      return res.status(400).json({ error: 'Valid username or institutional identifier is required.' });
    }

    // Load existing users and authorized school records
    let existingUsers: any[] = [];
    let authRecords: any[] = [];
    if (isPostgresMode()) {
      await ensurePhase9Schema();
      const [uRes, recRes] = await Promise.all([
        runtimeStorage.getRepositories().userAuth.listUsers({}, { page: 1, limit: 5000 }),
        pool.query(
          `SELECT id, record_type, identifier, expected_name, class_id, division_id, verification_hint, created_at
           FROM authorized_school_records`
        ),
      ]);
      existingUsers = uRes.items;
      authRecords = recRes.rows.map((r: any) => ({
        id: r.id,
        recordType: r.record_type,
        identifier: r.identifier,
        expectedName: r.expected_name,
        classId: r.class_id,
        divisionId: r.division_id,
        verificationHint: r.verification_hint,
      }));
    } else {
      existingUsers = users;
      authRecords = authorizedSchoolRecordsStore;
    }

    // Duplicate prevention across username, email, phone, rollNo, employeeId
    const dupUser = existingUsers.find(
      (u) =>
        (u.username && u.username.toLowerCase() === usernameBase.toLowerCase()) ||
        (email && u.email && u.email.toLowerCase() === email) ||
        (phone && u.phone && u.phone.replace(/\D/g, '') === phone.replace(/\D/g, '') && phone.replace(/\D/g, '').length >= 8) ||
        (role === 'student' && admissionNumber && u.rollNo && u.rollNo.toLowerCase() === admissionNumber.toLowerCase()) ||
        (role === 'teacher' && employeeId && u.employeeId && u.employeeId.toLowerCase() === employeeId.toLowerCase())
    );
    if (dupUser) {
      return res.status(409).json({
        error: 'Duplicate account detected: an account with this username, contact, admission number, or employee ID already exists.',
      });
    }

    let linkedChildrenIds: string[] = [];

    if (role === 'student') {
      if (!admissionNumber || !classId || !divisionId) {
        return res.status(400).json({ error: 'Student registration requires admission number, class, and division.' });
      }
      // Student self-registration does not block on pre-existing authorized school records;
      // Admin reviews and compares submitted details against official records before approval.
    } else if (role === 'teacher') {
      if (!employeeId) {
        return res.status(400).json({ error: 'Faculty registration requires an authorized employee ID.' });
      }
      const matchedRecord = authRecords.find(
        (r) => r.recordType === 'teacher' && r.identifier.toLowerCase() === employeeId.toLowerCase()
      );
      if (!matchedRecord) {
        return res.status(403).json({
          error: 'Employee ID not found in authorized school faculty records. Unknown persons cannot register as faculty.',
        });
      }
      if (matchedRecord.verificationHint && matchedRecord.verificationHint !== verificationCode) {
        return res.status(403).json({ error: 'Faculty verification code does not match school records.' });
      }
    } else if (role === 'parent') {
      if (childAdmissionNumbers.length === 0) {
        return res.status(400).json({ error: 'Parent registration requires at least one student admission number.' });
      }
      for (const adm of childAdmissionNumbers) {
        const studentMatch = existingUsers.find(
          (u) => u.role === 'student' && u.rollNo && u.rollNo.toLowerCase() === adm.toLowerCase()
        );
        const recMatch = authRecords.find(
          (r) => r.recordType === 'student' && r.identifier.toLowerCase() === adm.toLowerCase()
        );
        if (!studentMatch && !recMatch) {
          return res.status(403).json({
            error: `Student admission number "${adm}" could not be verified for parent linking.`,
          });
        }
        if (recMatch?.verificationHint && recMatch.verificationHint !== verificationCode) {
          return res.status(403).json({
            error: `Verification details for student "${adm}" do not match school records.`,
          });
        }
        if (studentMatch) {
          linkedChildrenIds.push(studentMatch.id);
        }
      }
    }

    const newId = `usr-${role.slice(0, 3)}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    const passwordHash = bcrypt.hashSync(password, 12);
    const createdAt = new Date().toISOString();

    if (isPostgresMode()) {
      const repos = runtimeStorage.getRepositories();
      await repos.userAuth.createUser({
        id: newId,
        name,
        username: usernameBase,
        email,
        phone,
        role: role as any,
        passwordHash,
        mustChangePassword: false,
        rollNo: role === 'student' ? admissionNumber : null,
        employeeId: role === 'teacher' ? employeeId : null,
        classId: role === 'student' ? classId : null,
        divisionId: role === 'student' ? divisionId : null,
        bonusPoints: 0,
        createdAt,
      });
      if (role === 'parent' && linkedChildrenIds.length > 0) {
        await repos.userAuth.replaceParentChildren(newId, linkedChildrenIds);
      }
      await updateUserControlMeta(newId, {
        accountStatus: 'pending',
        statusReason: 'Self-registered; pending Admin approval',
      });
    } else {
      const newUser: any = {
        id: newId,
        name,
        username: usernameBase,
        email,
        phone,
        role,
        password: passwordHash,
        mustChangePassword: false,
        accountStatus: 'pending',
        statusReason: 'Self-registered; pending Admin approval',
        tokenVersion: 1,
        rollNo: role === 'student' ? admissionNumber : undefined,
        employeeId: role === 'teacher' ? employeeId : undefined,
        classId: role === 'student' ? classId : undefined,
        divisionId: role === 'student' ? divisionId : undefined,
        childrenIds: role === 'parent' ? linkedChildrenIds : undefined,
        assignedSubjects: role === 'teacher' ? [] : undefined,
        bonusPoints: 0,
        createdAt,
      };
      users.push(newUser);
      if (role === 'parent' && linkedChildrenIds.length > 0) {
        for (const cid of linkedChildrenIds) {
          const child = users.find((u) => u.id === cid);
          if (child) child.parentId = newId;
        }
      }
      saveStateToDisk();
    }

    await recordPlatformAudit({
      actorId: newId,
      actorRole: role,
      action: 'self_registration_submitted',
      targetType: 'user',
      targetId: newId,
      details: { role, username: usernameBase, accountStatus: 'pending', linkedChildrenCount: linkedChildrenIds.length },
    });

    const allAdmins = (await loadAllUsersForNotifications()).filter((u) => u && u.role === 'superadmin');
    for (const adm of allAdmins) {
      await persistNotification({
        title: `New ${role === 'teacher' ? 'Faculty' : role === 'parent' ? 'Parent' : 'Student'} Registration Pending`,
        message: `${name} (${usernameBase}) submitted a ${role} registration awaiting Admin verification.`,
        category: 'admin',
        targetRole: 'superadmin',
        targetUserId: adm.id,
        linkTab: 'accounts',
        linkId: newId,
        metadata: { userId: newId, role, eventType: 'registration_submitted' },
        eventKey: `reg_submitted:${newId}:${adm.id}`,
      });
    }

    return res.status(201).json({
      message:
        role === 'student'
          ? 'Registration submitted successfully. Your account is waiting for Admin verification.'
          : 'Registration submitted successfully and is Pending Admin Approval.',
      account: {
        id: newId,
        name,
        username: usernameBase,
        role,
        accountStatus: 'pending',
      },
    });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
}

app.post('/api/auth/register', (req, res) => handleSelfRegistration(req, res));
app.post('/api/auth/register/student', (req, res) => handleSelfRegistration(req, res, 'student'));
app.post('/api/auth/register/faculty', (req, res) => handleSelfRegistration(req, res, 'teacher'));
app.post('/api/auth/register/parent', (req, res) => handleSelfRegistration(req, res, 'parent'));

// Admin: Manage authorized school records for self-registration verification
app.get('/api/admin/authorized-records', requireAuth, requireRole('superadmin'), async (req, res) => {
  try {
    if (isPostgresMode()) {
      await ensurePhase9Schema();
      const r = await pool.query(
        `SELECT id, record_type, identifier, expected_name, class_id, division_id, verification_hint, created_at
         FROM authorized_school_records ORDER BY created_at DESC LIMIT 500`
      );
      return res.json({
        records: r.rows.map((row: any) => ({
          id: row.id,
          recordType: row.record_type,
          identifier: row.identifier,
          expectedName: row.expected_name,
          classId: row.class_id,
          divisionId: row.division_id,
          verificationHint: row.verification_hint,
          createdAt: row.created_at,
        })),
      });
    }
    return res.json({ records: authorizedSchoolRecordsStore });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

app.post('/api/admin/authorized-records', requireAuth, requireRole('superadmin'), async (req, res) => {
  try {
    const recordType = String(req.body?.recordType || '').trim();
    const identifier = String(req.body?.identifier || '').trim();
    const expectedName = req.body?.expectedName ? String(req.body.expectedName).trim() : null;
    const classId = req.body?.classId ? String(req.body.classId).trim() : null;
    const divisionId = req.body?.divisionId ? String(req.body.divisionId).trim() : null;
    const verificationHint = req.body?.verificationHint ? String(req.body.verificationHint).trim() : null;

    if (!['student', 'teacher'].includes(recordType) || !identifier) {
      return res.status(400).json({ error: 'recordType ("student" or "teacher") and identifier are required.' });
    }
    const id = `authrec-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    if (isPostgresMode()) {
      await ensurePhase9Schema();
      await pool.query(
        `INSERT INTO authorized_school_records (id, record_type, identifier, expected_name, class_id, division_id, verification_hint)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (record_type, identifier) DO UPDATE
         SET expected_name = EXCLUDED.expected_name, class_id = EXCLUDED.class_id, division_id = EXCLUDED.division_id, verification_hint = EXCLUDED.verification_hint`,
        [id, recordType, identifier, expectedName, classId, divisionId, verificationHint]
      );
    } else {
      authorizedSchoolRecordsStore = authorizedSchoolRecordsStore.filter(
        (r) => !(r.recordType === recordType && r.identifier.toLowerCase() === identifier.toLowerCase())
      );
      authorizedSchoolRecordsStore.push({
        id,
        recordType: recordType as any,
        identifier,
        expectedName,
        classId,
        divisionId,
        verificationHint,
        createdAt: new Date().toISOString(),
      });
    }
    return res.status(201).json({ message: 'Authorized school record saved', record: { id, recordType, identifier, classId, divisionId } });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

// Admin: Unified Account Management List (never exposes passwords)
app.get('/api/admin/accounts', requireAuth, requireRole('superadmin'), async (req, res) => {
  try {
    const roleFilter = typeof req.query.role === 'string' ? req.query.role.trim() : '';
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';

    let allUsersList: any[] = [];
    let recentLogins: any[] = [];
    let schoolRecords: any[] = [];
    if (isPostgresMode()) {
      await ensurePhase9Schema();
      const repos = runtimeStorage.getRepositories();
      const [uRes, lRes, recRes] = await Promise.all([
        repos.userAuth.listUsers({}, { page: 1, limit: 5000 }),
        repos.audits.listLoginAudits({}, { page: 1, limit: 200 }, { id: req.user.id, role: 'superadmin' }),
        pool.query(
          `SELECT id, record_type, identifier, expected_name, class_id, division_id
           FROM authorized_school_records`
        ),
      ]);
      const hydrated = await Promise.all(uRes.items.map((u) => hydratePgUserForAuth(u)));
      const metaRes = await pool.query(
        `SELECT id, COALESCE(account_status, 'active') AS account_status, status_reason, COALESCE(token_version, 1) AS token_version FROM users`
      );
      const metaMap = new Map(metaRes.rows.map((r: any) => [r.id, r]));
      allUsersList = hydrated.map((u) => {
        const m: any = metaMap.get(u.id);
        return {
          ...u,
          accountStatus: m?.account_status || 'active',
          statusReason: m?.status_reason || null,
          tokenVersion: Number(m?.token_version ?? 1) || 1,
        };
      });
      recentLogins = lRes.items;
      schoolRecords = recRes.rows.map((r: any) => ({
        id: r.id,
        recordType: r.record_type,
        identifier: r.identifier,
        expectedName: r.expected_name,
        classId: r.class_id,
        divisionId: r.division_id,
      }));
    } else {
      allUsersList = users.map((u) => ({
        ...publicUser(u),
        accountStatus: u.accountStatus || userControlMetaStore[u.id]?.accountStatus || 'active',
        statusReason: u.statusReason ?? userControlMetaStore[u.id]?.statusReason ?? null,
        tokenVersion: Number(u.tokenVersion ?? userControlMetaStore[u.id]?.tokenVersion ?? 1) || 1,
      }));
      recentLogins = loginAudits.slice(0, 200);
      schoolRecords = authorizedSchoolRecordsStore;
    }

    const filtered = allUsersList
      .filter((u) => u.role !== 'superadmin')
      .filter((u) => !roleFilter || roleFilter === 'all' || u.role === roleFilter)
      .filter((u) => !statusFilter || statusFilter === 'all' || u.accountStatus === statusFilter)
      .filter((u) => {
        if (!search) return true;
        return (
          String(u.name || '').toLowerCase().includes(search) ||
          String(u.username || '').toLowerCase().includes(search) ||
          String(u.rollNo || '').toLowerCase().includes(search) ||
          String(u.employeeId || '').toLowerCase().includes(search) ||
          String(u.classId || '').toLowerCase().includes(search) ||
          String(u.role || '').toLowerCase().includes(search)
        );
      })
      .map((u) => {
        const lastLogin = recentLogins.find((l) => l.userId === u.id && l.status === 'Success');
        let officialRecord: any = null;
        let officialRecordMatch: 'matched' | 'mismatch' | 'not_in_records' | null = null;
        if (u.role === 'student' && u.rollNo) {
          const rec = schoolRecords.find(
            (r) => r.recordType === 'student' && String(r.identifier || '').toLowerCase() === String(u.rollNo).toLowerCase()
          );
          if (!rec) {
            officialRecordMatch = 'not_in_records';
          } else {
            officialRecord = {
              identifier: rec.identifier,
              expectedName: rec.expectedName,
              classId: rec.classId,
              divisionId: rec.divisionId,
            };
            const classMatches = !rec.classId || rec.classId === u.classId;
            const divMatches = !rec.divisionId || rec.divisionId === u.divisionId;
            officialRecordMatch = classMatches && divMatches ? 'matched' : 'mismatch';
          }
        }
        return {
          ...u,
          lastLoginAt: lastLogin?.occurredAt || lastLogin?.timestamp || null,
          officialRecord,
          officialRecordMatch,
        };
      });

    return res.json({ accounts: filtered, total: filtered.length });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

// Admin: Approve pending account (and optionally assign faculty subjects or link parent children)
app.post('/api/admin/accounts/:id/approve', requireAuth, requireRole('superadmin'), async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || 'Approved by school administrator').trim();
    const { assignedSubjects, childrenIds } = req.body || {};

    let target: any = null;
    if (isPostgresMode()) {
      const repos = runtimeStorage.getRepositories();
      target = await repos.userAuth.findById(id);
      if (!target) return res.status(404).json({ error: 'Account not found.' });
      if (target.role === 'superadmin') return res.status(403).json({ error: 'Cannot alter Superadmin status.' });
      if (target.role === 'teacher' && Array.isArray(assignedSubjects)) {
        await repos.userAuth.replaceTeacherAssignments(id, assignedSubjects);
      }
      if (target.role === 'parent' && Array.isArray(childrenIds)) {
        await repos.userAuth.replaceParentChildren(id, childrenIds);
      }
    } else {
      target = users.find((u) => u.id === id);
      if (!target) return res.status(404).json({ error: 'Account not found.' });
      if (target.role === 'superadmin') return res.status(403).json({ error: 'Cannot alter Superadmin status.' });
      if (target.role === 'teacher' && Array.isArray(assignedSubjects)) {
        target.assignedSubjects = assignedSubjects;
      }
      if (target.role === 'parent' && Array.isArray(childrenIds)) {
        target.childrenIds = childrenIds;
        for (const cid of childrenIds) {
          const child = users.find((u) => u.id === cid);
          if (child) child.parentId = id;
        }
      }
    }

    const updatedCtrl = await updateUserControlMeta(id, { accountStatus: 'active', statusReason: reason });
    await persistNotification({
      title: 'Account Registration Approved',
      message: `Your ${target.role} account has been approved by Admin. Welcome to Nexus Ranaji Examination System.`,
      category: 'admin',
      targetRole: target.role,
      targetUserId: id,
      linkTab: 'exams',
      linkId: id,
      metadata: { userId: id, eventType: 'account_approved' },
      eventKey: `account_approved:${id}`,
    });
    if (target.role === 'teacher' && Array.isArray(assignedSubjects) && assignedSubjects.length > 0) {
      await persistNotification({
        title: 'Assigned Classes & Subjects Updated',
        message: `Admin assigned ${assignedSubjects.length} class/subject allocation(s) to your faculty account.`,
        category: 'admin',
        targetRole: 'teacher',
        targetUserId: id,
        linkTab: 'exams',
        linkId: id,
        metadata: { userId: id, eventType: 'faculty_assignment_changed', count: assignedSubjects.length },
        eventKey: `faculty_assign_approve:${id}:${Date.now()}`,
      });
    }
    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: 'superadmin',
      action: 'account_approved',
      targetType: 'user',
      targetId: id,
      details: { targetRole: target.role, reason },
    });

    return res.json({ message: 'Account approved and activated.', accountStatus: updatedCtrl.accountStatus, reason });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

// Admin: Reject pending account
app.post('/api/admin/accounts/:id/reject', requireAuth, requireRole('superadmin'), async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'A reason is required to reject an account.' });

    const target = isPostgresMode()
      ? await runtimeStorage.getRepositories().userAuth.findById(id)
      : users.find((u) => u.id === id);
    if (!target) return res.status(404).json({ error: 'Account not found.' });
    if (target.role === 'superadmin') return res.status(403).json({ error: 'Cannot reject Superadmin.' });

    const updatedCtrl = await updateUserControlMeta(id, {
      accountStatus: 'rejected',
      statusReason: reason,
      incrementTokenVersion: true,
    });
    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: 'superadmin',
      action: 'account_rejected',
      targetType: 'user',
      targetId: id,
      details: { targetRole: target.role, reason },
    });
    return res.json({ message: 'Account registration rejected.', accountStatus: updatedCtrl.accountStatus, reason });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

// Admin: Activate, Deactivate, or Suspend individual account
app.post('/api/admin/accounts/:id/status', requireAuth, requireRole('superadmin'), async (req, res) => {
  try {
    const { id } = req.params;
    const status = String(req.body?.status || '').trim() as 'active' | 'suspended' | 'inactive';
    const reason = String(req.body?.reason || '').trim();
    if (!['active', 'suspended', 'inactive'].includes(status)) {
      return res.status(400).json({ error: 'status must be active, suspended, or inactive.' });
    }
    if (!reason) {
      return res.status(400).json({ error: 'A reason is required for every account status change.' });
    }

    const target = isPostgresMode()
      ? await runtimeStorage.getRepositories().userAuth.findById(id)
      : users.find((u) => u.id === id);
    if (!target) return res.status(404).json({ error: 'Account not found.' });
    if (target.role === 'superadmin') return res.status(403).json({ error: 'Cannot suspend or deactivate Superadmin.' });

    const updatedCtrl = await updateUserControlMeta(id, {
      accountStatus: status,
      statusReason: reason,
      incrementTokenVersion: status !== 'active',
    });

    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: 'superadmin',
      action: `account_status_${status}`,
      targetType: 'user',
      targetId: id,
      details: { targetRole: target.role, status, reason },
    });

    return res.json({
      message: `Account status updated to ${status}.`,
      accountStatus: updatedCtrl.accountStatus,
      tokenVersion: updatedCtrl.tokenVersion,
      reason,
    });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

// Admin: Individual Force Logout (revokes ALL active sessions for that account ONLY)
app.post('/api/admin/accounts/:id/force-logout', requireAuth, requireRole('superadmin'), async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ error: 'A reason is required for Force Logout.' });
    }
    if (id === req.user.id) {
      return res.status(400).json({ error: 'Use standard Sign Out to end your own Admin session.' });
    }

    const target = isPostgresMode()
      ? await runtimeStorage.getRepositories().userAuth.findById(id)
      : users.find((u) => u.id === id);
    if (!target) return res.status(404).json({ error: 'Account not found.' });
    if (target.role === 'superadmin') {
      return res.status(403).json({ error: 'Force Logout is restricted to Student, Faculty, and Parent accounts.' });
    }

    const updatedCtrl = await updateUserControlMeta(id, {
      incrementTokenVersion: true,
      statusReason: `Force Logout: ${reason}`,
    });

    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: 'superadmin',
      action: 'individual_force_logout',
      targetType: 'user',
      targetId: id,
      details: {
        adminId: req.user.id,
        affectedAccountId: id,
        affectedRole: target.role,
        newTokenVersion: updatedCtrl.tokenVersion,
        reason,
      },
    });

    return res.json({
      message: 'All active sessions for the selected account have been revoked.',
      affectedAccountId: id,
      tokenVersion: updatedCtrl.tokenVersion,
      reason,
    });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  return res.json({ user: publicUser(req.user) });
});

// Public directory: disabled in production deployment to prevent user enumeration
app.get(['/api/auth/public-users', '/api/users/public'], (req, res) => {
  return res.json({
    users: [],
  });
});

app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  const { currentPassword, oldPassword, newPassword } = req.body || {};
  const effectiveCurrent = (currentPassword || oldPassword || '').trim();

  if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters long.' });
  }
  if (req.user.username && newPassword.toLowerCase() === req.user.username.toLowerCase()) {
    return res.status(400).json({ error: 'New password cannot be equal to your username.' });
  }

  if (isPostgresMode()) {
    try {
      const { userAuth } = runtimeStorage.getRepositories();
      const creds = await userAuth.findAuthCredentialsByIdentifier(req.user.username, req.user.role);
      if (!creds || !effectiveCurrent || !(await comparePasswordAsync(effectiveCurrent, creds.passwordHash))) {
        return res.status(401).json({ error: 'Current password is incorrect.' });
      }
      const newHash = await hashPasswordAsync(newPassword, 12);
      await userAuth.updatePasswordHash(req.user.id, newHash, false);
      const updated = await userAuth.findById(req.user.id);
      return res.json({ success: true, message: 'Password updated successfully.', user: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  if (!effectiveCurrent || !(await checkUserPassword(req.user, effectiveCurrent))) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }
  const newHash = await bcrypt.hash(newPassword, 12);
  const now = new Date().toISOString();
  req.user.password = newHash;
  delete req.user.rawPassword;
  req.user.mustChangePassword = false;
  req.user.passwordChangedAt = now;

  const targetIdx = users.findIndex((u) => u.id === req.user.id);
  if (targetIdx !== -1) {
    users[targetIdx].password = newHash;
    delete users[targetIdx].rawPassword;
    users[targetIdx].mustChangePassword = false;
    users[targetIdx].passwordChangedAt = now;
  }

  saveStateToDisk();
  return res.json({ success: true, message: 'Password updated successfully.', user: publicUser(req.user) });
});

app.get('/api/auth/users', requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const result = await runtimeStorage.getRepositories().userAuth.listUsers({}, { page: 1, limit: 5000 });
      const hydrated = await Promise.all(result.items.map((u) => hydratePgUserForAuth(u)));
      const { items, pagination } = paginateArray(hydrated, req, 2000, 5000);
      return res.json({ users: items, pagination, total: pagination.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const sanitizedUsers = users.map((u) => publicUser(u));
  // Admin directory needs the full roster; raise limits significantly for real-world school sizes
  const { items, pagination } = paginateArray(sanitizedUsers, req, 2000, 5000);
  return res.json({ users: items, pagination, total: pagination.total });
});

app.get('/api/admin/credentials', requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const result = await runtimeStorage.getRepositories().userAuth.listUsers({}, { page: 1, limit: 5000 });
      const hydrated = await Promise.all(result.items.map((u) => hydratePgUserForAuth(u)));
      const { items, pagination } = paginateArray(hydrated, req, 2000, 5000);
      return res.json({ users: items, pagination, total: pagination.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const sanitizedUsers = users.map((u) => publicUser(u));
  // Admin directory needs the full roster; raise limits significantly for real-world school sizes
  const { items, pagination } = paginateArray(sanitizedUsers, req, 2000, 5000);
  return res.json({ users: items, pagination, total: pagination.total });
});

// Helper to normalize and ensure full data integrity across audit consumers
const getNormalizedLogins = () => loginAudits.map((l) => ({
  ...l,
  status: l.status ? l.status.toLowerCase() : 'success',
  email: l.email || l.identifier || `${(l.userName || 'user').replace(/\s+/g, '.').toLowerCase()}@nexusrana.edu`,
  userName: l.userName || l.name || 'Institutional User',
}));

const getNormalizedDeletions = () => deletedCredentialAudits.map((d) => ({
  ...d,
  deletedUserName: d.deletedUserName || d.name || 'Institutional Account',
  deletedRole: d.deletedRole || d.role || 'user',
  deletedUserEmail: d.deletedUserEmail || d.identifier || 'Removed Identifier',
  deletedByAdminName: d.deletedByAdminName || d.deletedBy || 'System Administrator',
  reason: d.reason || 'Institutional compliance purge',
}));

// Rolling Audit Queues Endpoints (Supports both /audits and /audit, returns both keys for 100% compatibility)
app.get(['/api/admin/audits', '/api/admin/audit'], requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const actor = { id: req.user.id, role: req.user.role };
      const auditsRepo = runtimeStorage.getRepositories().audits;
      const [loginsRes, cheatingRes, deletionsRes] = await Promise.all([
        auditsRepo.listLoginAudits({}, { page: 1, limit: 200 }, actor),
        auditsRepo.listCheatingAudits({ includeSuperseded: true }, { page: 1, limit: 200 }, actor),
        auditsRepo.listDeletedCredentialAudits({}, { page: 1, limit: 200 }, actor),
      ]);
      const combined = [
        ...loginsRes.items.map((l: any) => ({ ...l, timestamp: l.occurredAt, auditType: 'login' })),
        ...cheatingRes.items.map((c: any) => ({ ...c, timestamp: c.occurredAt || c.timestamp, auditType: 'cheating' })),
        ...deletionsRes.items.map((d: any) => ({ ...d, timestamp: d.deletedAt, auditType: 'deletion' })),
      ].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      const { items, pagination } = paginateArray(combined, req);
      return res.json({ audits: items, items, pagination, total: pagination.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const combined = [
    ...getNormalizedLogins().map((l) => ({ ...l, auditType: 'login' })),
    ...cheatingAudits.map((c) => ({ ...c, auditType: 'cheating' })),
    ...getNormalizedDeletions().map((d) => ({ ...d, auditType: 'deletion' })),
  ].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  const { items, pagination } = paginateArray(combined, req);
  res.json({ audits: items, items, pagination, total: pagination.total });
});

app.get(['/api/admin/audits/logins', '/api/admin/audit/logins'], requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
      const resPg = await runtimeStorage.getRepositories().audits.listLoginAudits(
        {},
        { page, limit },
        { id: req.user.id, role: req.user.role }
      );
      const normalizedLogins = resPg.items.map((l: any) => ({
        ...l,
        timestamp: l.timestamp || l.occurredAt,
        status: String(l.status || 'success').toLowerCase(),
        email: l.email || l.identifier || null,
        userName: l.userName || l.name || 'Institutional User',
      }));
      return res.json({
        logins: normalizedLogins,
        audits: normalizedLogins,
        pagination: { page: resPg.page, limit: resPg.limit, total: resPg.total, totalPages: resPg.totalPages },
        total: resPg.total,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { items, pagination } = paginateArray(getNormalizedLogins(), req);
  res.json({ logins: items, audits: items, pagination, total: pagination.total });
});

app.get(['/api/admin/audits/cheating', '/api/admin/audit/cheating'], requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
      const resPg = await runtimeStorage.getRepositories().audits.listCheatingAudits(
        { includeSuperseded: true },
        { page, limit },
        { id: req.user.id, role: req.user.role }
      );
      return res.json({
        cheatingAudits: resPg.items,
        audits: resPg.items,
        cheatingEvents: resPg.items,
        pagination: { page: resPg.page, limit: resPg.limit, total: resPg.total, totalPages: resPg.totalPages },
        total: resPg.total,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { items, pagination } = paginateArray(cheatingAudits, req);
  res.json({ cheatingAudits: items, audits: items, cheatingEvents: items, pagination, total: pagination.total });
});

app.get(['/api/admin/audits/deleted-credentials', '/api/admin/audit/deletions'], requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
      const resPg = await runtimeStorage.getRepositories().audits.listDeletedCredentialAudits(
        {},
        { page, limit },
        { id: req.user.id, role: req.user.role }
      );
      return res.json({
        deletedAudits: resPg.items,
        audits: resPg.items,
        deletions: resPg.items,
        pagination: { page: resPg.page, limit: resPg.limit, total: resPg.total, totalPages: resPg.totalPages },
        total: resPg.total,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { items, pagination } = paginateArray(getNormalizedDeletions(), req);
  res.json({ deletedAudits: items, audits: items, deletions: items, pagination, total: pagination.total });
});

// Gemini Multi-Key Pool Health & Status Audit
app.get('/api/admin/audits/key-health', requireAuth, requireRole('superadmin'), (req, res) => {
  res.json({
    poolStatus: geminiPool.getPoolStatus(),
    healthLogs: geminiPool.getKeyHealthLogs(),
  });
});

// Admin: Programmatic Credential Creation (Super Admins, Teachers, Students, Parents)
app.post(['/api/admin/create-credential', '/api/auth/users', '/api/admin/credentials'], requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const {
        name,
        phone,
        email,
        role,
        username,
        password,
        classId,
        divisionId,
        rollNo,
        parentId,
        parentName,
        parentPhone,
        employeeId,
        assignedSubjects,
      } = req.body;

      if (!name || !role) {
        return res.status(400).json({ error: 'Full Name and Role are required.' });
      }
      const validRoles = ['superadmin', 'teacher', 'student', 'parent'];
      if (!validRoles.includes(role)) {
        return res.status(400).json({ error: 'Invalid user role specified' });
      }
      const finalPhone = (phone || '').trim();
      const explicitUsername = (username || '').trim();
      const repos = runtimeStorage.getRepositories();
      if (explicitUsername) {
        const existingByUsername = await repos.userAuth.findByIdentifier(explicitUsername);
        if (existingByUsername && existingByUsername.username.toLowerCase() === explicitUsername.toLowerCase()) {
          return res.status(409).json({ error: `Username "${explicitUsername}" is already taken.` });
        }
      }
      if (password !== undefined && password !== null && String(password).trim().length > 0 && String(password).trim().length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
      }
      if (role === 'student' && (!classId || !divisionId || !rollNo)) {
        return res.status(400).json({ error: 'Class, Division, and Roll Number are compulsory for students.' });
      }
      const finalEmail = (email || '').trim();
      if (finalEmail) {
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(finalEmail)) {
          return res.status(400).json({ error: 'Invalid email format. Please provide a valid email address.' });
        }
        const existingByEmail = await repos.userAuth.findByIdentifier(finalEmail);
        if (existingByEmail && existingByEmail.email?.toLowerCase() === finalEmail.toLowerCase()) {
          return res.status(409).json({ error: `A user with email ${finalEmail} already exists` });
        }
      }

      const cleanUsername = explicitUsername || `${role.slice(0, 3)}.${String(name).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10)}.${crypto.randomBytes(2).toString('hex')}`;
      const hasCustomPassword = Boolean(password && typeof password === 'string' && password.trim().length > 0);
      const rawPassword = hasCustomPassword ? String(password).trim() : generateSecureTemporaryPassword();
      const hashedPassword = bcrypt.hashSync(rawPassword, 12);
      const finalEmployeeId =
        employeeId && String(employeeId).trim()
          ? String(employeeId).trim()
          : role === 'teacher' || role === 'superadmin'
          ? `NRES-${role === 'superadmin' ? 'ADM' : 'FAC'}-${crypto.randomInt(100, 1000)}`
          : undefined;

      const newId = `usr-${role.slice(0, 3)}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
      const nowIso = new Date().toISOString();

      const txResult = await runtimeStorage.withTransaction(async (tx) => {
        let linkedParent: any = null;
        let createdParent: any = null;
        let parentTempPassword: string | undefined;

        if (role === 'student') {
          const rawParentId = typeof parentId === 'string' ? parentId.trim() : '';
          const pName = ((req.body.parentName || parentName || '') as string).trim();
          const pPhoneRaw = ((req.body.parentPhone || parentPhone || '') as string).trim();
          if (rawParentId) {
            const targetParent = await repos.userAuth.findById(rawParentId, tx);
            if (!targetParent) {
              throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: 'Selected parent account was not found.' });
            }
            if (targetParent.role !== 'parent') {
              throw new AppDatabaseError({ code: 'VALIDATION_ERROR', httpStatus: 400, message: 'Selected user ID is not a parent account.' });
            }
            linkedParent = targetParent;
          } else if (pName || pPhoneRaw) {
            if (!pName || !pPhoneRaw) {
              throw new AppDatabaseError({ code: 'VALIDATION_ERROR', httpStatus: 400, message: 'Both Parent Name and Parent Mobile Number are required when auto-creating a parent account.' });
            }
            const pNorm = normalizePhone(pPhoneRaw);
            if (!pNorm) {
              throw new AppDatabaseError({ code: 'VALIDATION_ERROR', httpStatus: 400, message: 'Invalid parent mobile number.' });
            }
            const existingParent = await repos.userAuth.findByIdentifier(pNorm, tx);
            if (existingParent && existingParent.role === 'parent') {
              linkedParent = existingParent;
            } else {
              parentTempPassword = generateSecureTemporaryPassword();
              const parentUsername = `par.${pName.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10)}.${crypto.randomBytes(2).toString('hex')}`;
              createdParent = await repos.userAuth.createUser(
                {
                  id: `usr-par-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
                  name: pName,
                  username: parentUsername,
                  phone: pNorm,
                  role: 'parent',
                  passwordHash: bcrypt.hashSync(parentTempPassword, 12),
                  mustChangePassword: true,
                  bonusPoints: 0,
                  createdAt: nowIso,
                },
                tx
              );
            }
          }
        }

        const createdUser = await repos.userAuth.createUser(
          {
            id: newId,
            name: name.trim(),
            username: cleanUsername,
            email: finalEmail || undefined,
            phone: finalPhone || undefined,
            role,
            passwordHash: hashedPassword,
            mustChangePassword: !hasCustomPassword,
            rollNo: role === 'student' ? String(rollNo).trim() : undefined,
            employeeId: finalEmployeeId,
            classId: role === 'student' ? classId : undefined,
            divisionId: role === 'student' ? divisionId : undefined,
            bonusPoints: role === 'student' ? 100 : 0,
            createdAt: nowIso,
          },
          tx
        );

        const effectiveParentId = createdParent?.id || linkedParent?.id;
        if (role === 'student' && effectiveParentId) {
          await repos.userAuth.linkParentChild(effectiveParentId, newId, tx);
        }
        if (role === 'teacher' && Array.isArray(assignedSubjects) && assignedSubjects.length > 0) {
          await repos.userAuth.replaceTeacherAssignments(
            newId,
            assignedSubjects.map((a: any) => ({
              teacherId: newId,
              classId: a.classId,
              divisionId: a.divisionId || 'all',
              subjectId: a.subjectId,
            })),
            tx
          );
        }

        return { createdUser, createdParent, linkedParent, parentTempPassword };
      });

      const hydrated = await hydratePgUserForAuth(txResult.createdUser);
      return res.status(201).json({
        message: 'User credential generated successfully',
        user: hydrated,
        temporaryPassword: rawPassword,
        username: cleanUsername,
        ...(txResult.createdParent
          ? { parent: await hydratePgUserForAuth(txResult.createdParent), parentTemporaryPassword: txResult.parentTempPassword }
          : txResult.linkedParent
          ? { parent: await hydratePgUserForAuth(txResult.linkedParent) }
          : {}),
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const {
    name,
    phone,
    email,
    role,
    username,
    password,
    classId,
    divisionId,
    rollNo,
    parentId,
    parentName,
    parentPhone,
    employeeId,
    assignedSubjects,
  } = req.body;

  if (!name || !role) {
    return res.status(400).json({ error: 'Full Name and Role are required.' });
  }

  // Validate role
  const validRoles = ['superadmin', 'teacher', 'student', 'parent'];
  if (!validRoles.includes(role)) {
    return res.status(400).json({ error: 'Invalid user role specified' });
  }

  const finalPhone = (phone || '').trim();
  const explicitUsername = (username || '').trim();
  if (explicitUsername && isUsernameTaken(explicitUsername)) {
    return res.status(409).json({ error: `Username "${explicitUsername}" is already taken.` });
  }
  const cleanUsername = explicitUsername || generateUniqueUsername(role.slice(0, 3), name);

  if (password !== undefined && password !== null && String(password).trim().length > 0 && String(password).trim().length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
  }

  const hasCustomPassword = Boolean(password && typeof password === 'string' && password.trim().length > 0);
  const rawPassword = hasCustomPassword ? String(password).trim() : generateSecureTemporaryPassword();
  const hashedPassword = bcrypt.hashSync(rawPassword, 12);

  // Student-specific compulsory fields
  if (role === 'student') {
    if (!classId || !divisionId || !rollNo) {
      return res.status(400).json({ error: 'Class, Division, and Roll Number are compulsory for students.' });
    }
  }

  // Staff-specific employee ID auto-generation if not supplied
  const finalEmployeeId = employeeId && String(employeeId).trim()
    ? String(employeeId).trim()
    : (role === 'teacher' || role === 'superadmin' ? `NRES-${role === 'superadmin' ? 'ADM' : 'FAC'}-${crypto.randomInt(100, 1000)}` : undefined);

  // Email is strictly OPTIONAL
  const finalEmail = (email || '').trim();
  if (finalEmail) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(finalEmail)) {
      return res.status(400).json({ error: 'Invalid email format. Please provide a valid email address.' });
    }
    if (isEmailTaken(finalEmail)) {
      return res.status(409).json({ error: `A user with email ${finalEmail} already exists` });
    }
  }

  // Validate parent linking/creation inputs BEFORE mutating users[]
  let resolvedParentId: string | undefined;
  let linkedParent: any = null;
  let createdParent: any = null;
  let parentTempPassword: string | undefined;

  if (role === 'student') {
    const rawParentId = typeof parentId === 'string' ? parentId.trim() : '';
    const pName = ((req.body.parentName || parentName || '') as string).trim();
    const pPhoneRaw = ((req.body.parentPhone || parentPhone || '') as string).trim();

    if (rawParentId) {
      const targetParent = users.find((u) => u.id === rawParentId);
      if (!targetParent) {
        return res.status(404).json({ error: 'Selected parent account was not found.' });
      }
      if (targetParent.role !== 'parent') {
        return res.status(400).json({ error: 'Selected user ID is not a parent account.' });
      }
      resolvedParentId = targetParent.id;
      linkedParent = targetParent;
    } else if (pName || pPhoneRaw) {
      if (!pName || !pPhoneRaw) {
        return res.status(400).json({
          error: 'Both Parent Name and Parent Mobile Number are required to link or create a parent.',
        });
      }
      const phoneLookup = findParentByExactPhone(pPhoneRaw);
      if (!phoneLookup.normalizedPhone) {
        return res.status(400).json({
          error: 'Invalid parent mobile number. Please provide a valid 10-digit mobile number.',
        });
      }
      if (phoneLookup.ambiguous) {
        return res.status(409).json({
          error: 'Multiple parent accounts match this mobile number. Please select the exact parent account.',
        });
      }
      if (phoneLookup.parent) {
        resolvedParentId = phoneLookup.parent.id;
        linkedParent = phoneLookup.parent;
      } else {
        const parentUsername = generateUniqueUsername('parent', pName);
        parentTempPassword = generateSecureTemporaryPassword();
        const parentHashed = bcrypt.hashSync(parentTempPassword, 12);
        const parentNewId = generateUniqueUserId('parent');
        createdParent = {
          id: parentNewId,
          name: pName,
          role: 'parent',
          phone: pPhoneRaw,
          username: parentUsername,
          password: parentHashed,
          mustChangePassword: true,
          createdAt: new Date().toISOString(),
          childrenIds: [],
        };
        resolvedParentId = parentNewId;
      }
    }
  }

  // Generate collision-resistant unique ID
  const prefix = role === 'superadmin' ? 'admin' : role === 'teacher' ? 'teach' : role === 'student' ? 'stud' : 'parent';
  const newId = generateUniqueUserId(prefix, createdParent ? [createdParent] : []);

  const newUser: any = {
    id: newId,
    name: name.trim(),
    email: finalEmail || undefined,
    role,
    phone: finalPhone || undefined,
    username: cleanUsername,
    password: hashedPassword,
    mustChangePassword: !hasCustomPassword,
    createdAt: new Date().toISOString(),
    bonusPoints: role === 'student' ? 100 : undefined,
  };

  if (role === 'superadmin') {
    newUser.employeeId = finalEmployeeId;
  } else if (role === 'student') {
    newUser.classId = classId;
    newUser.divisionId = divisionId;
    newUser.rollNo = rollNo.trim();
    newUser.parentId = resolvedParentId;

    if (createdParent) {
      createdParent.childrenIds = [newId];
      users.push(createdParent);
    } else if (linkedParent) {
      linkedParent.childrenIds = linkedParent.childrenIds || [];
      if (!linkedParent.childrenIds.includes(newId)) {
        linkedParent.childrenIds.push(newId);
      }
    }
  } else if (role === 'teacher') {
    newUser.employeeId = finalEmployeeId;
    newUser.assignedSubjects = assignedSubjects || [];
  } else if (role === 'parent') {
    newUser.childrenIds = [];
  }

  users.push(newUser);
  saveStateToDisk();

  return res.status(201).json({
    message: 'User credential generated successfully',
    user: publicUser(newUser),
    temporaryPassword: rawPassword,
    username: cleanUsername,
    ...(createdParent
      ? {
          parent: publicUser(createdParent),
          parentTemporaryPassword: parentTempPassword,
        }
      : linkedParent
        ? {
            parent: publicUser(linkedParent),
          }
        : {}),
  });
});

// Admin: Bulk Upload & Credential Generator via Excel/JSON
app.post('/api/admin/credentials/bulk', requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const rawUsers = req.body.users || req.body.credentials;
      if (!Array.isArray(rawUsers) || rawUsers.length === 0) {
        return res.status(400).json({ error: 'Users or credentials array is required and must not be empty' });
      }
      const repos = runtimeStorage.getRepositories();
      const [pgClasses, pgDivisions] = await Promise.all([
        repos.academicStructure.listClasses(false),
        repos.academicStructure.listDivisions(undefined, false),
      ]);
      const resolvePgClassId = (rawClassId?: string, rawClassName?: string): string | null => {
        if (rawClassId) {
          const byId = pgClasses.find((c) => c.id === rawClassId);
          if (byId) return byId.id;
        }
        if (rawClassName) {
          const n = String(rawClassName).toLowerCase().trim();
          const exact = pgClasses.find(
            (c) => c.name.toLowerCase() === n || c.id.toLowerCase() === n || c.name.toLowerCase().replace(/\s*\(.*\)\s*/g, '').trim() === n
          );
          if (exact) return exact.id;
          const numMatch = n.match(/^(?:class|std|standard)?\s*(\d{1,2})$/i);
          if (numMatch) {
            const tokenRx = new RegExp(`\\b${numMatch[1]}\\b`);
            const byNum = pgClasses.find((c) => tokenRx.test(c.name.toLowerCase()) || Number(c.level) === Number(numMatch[1]));
            if (byNum) return byNum.id;
          }
        }
        return null;
      };
      const resolvePgDivId = (rawDivId?: string, rawDivName?: string, cId?: string | null): string | null => {
        if (rawDivId) {
          const byId = pgDivisions.find((d) => d.id === rawDivId);
          if (byId) return byId.id;
        }
        if (rawDivName) {
          const n = String(rawDivName).toLowerCase().trim();
          const candidates = cId ? pgDivisions.filter((d) => d.classId === cId) : pgDivisions;
          const exact = candidates.find((d) => d.name.toLowerCase() === n || d.id.toLowerCase() === n);
          if (exact) return exact.id;
          const stripped = n.replace(/^(?:division|div|section|sec)\s+/i, '').trim();
          const byToken = candidates.find((d) => d.name.toLowerCase().replace(/^(?:division|div|section|sec)\s+/i, '').trim() === stripped);
          if (byToken) return byToken.id;
        }
        return null;
      };

      const skippedDuplicates: any[] = [];
      const seenBatchUsernames = new Set<string>();
      const seenBatchEmails = new Set<string>();
      const stagedUsers: Array<{
        u: any;
        newId: string;
        role: 'superadmin' | 'teacher' | 'student' | 'parent';
        cleanName: string;
        cleanEmail: string;
        cleanUsername: string;
        passwordHash: string;
        hasCustomPass: boolean;
        rawPass: string;
        rollNo?: string;
        employeeId?: string;
        classId?: string;
        divisionId?: string;
        validatedParentId: string | null;
        createdAt: string;
      }> = [];

      // Phase A: Validate rows and compute cost-12 hashes asynchronously outside the DB transaction
      // so the event loop stays responsive and no DB transaction is held open during bcrypt work.
      for (const u of rawUsers) {
        const role = (u.role || 'student').toLowerCase();
        const validRoles = ['superadmin', 'teacher', 'student', 'parent'];
        const cleanName = (u.name || '').trim();
        if (!cleanName) {
          skippedDuplicates.push({ name: u.name || '(empty)', username: u.username || '', reason: 'Full Name is required' });
          continue;
        }
        if (!validRoles.includes(role)) {
          skippedDuplicates.push({ name: cleanName, username: u.username || '', reason: `Invalid role: ${role}` });
          continue;
        }
        const classId = role === 'student' ? resolvePgClassId(u.classId, u.className || u['Class Name'] || u.class) : null;
        const divisionId = role === 'student' ? resolvePgDivId(u.divisionId, u.divisionName || u['Division Name'] || u.division, classId) : null;
        const rollNo = (u.rollNo || u['Roll Number'] || '').toString().trim();
        if (role === 'student' && (!classId || !rollNo)) {
          skippedDuplicates.push({ name: cleanName, username: u.username || '', reason: 'Students require a valid class and rollNo' });
          continue;
        }
        let validatedParentId: string | null = null;
        if (role === 'student') {
          const rawParentRef = (u.parentId || u.parentUsername || '').toString().trim();
          if (rawParentRef) {
            const foundParent =
              (await repos.userAuth.findById(rawParentRef)) ||
              (await repos.userAuth.findByIdentifier(rawParentRef));
            const stagedParent = stagedUsers.find(
              (s) =>
                s.role === 'parent' &&
                (s.newId === rawParentRef || s.cleanUsername.toLowerCase() === rawParentRef.toLowerCase())
            );
            if (foundParent && foundParent.role === 'parent') {
              validatedParentId = foundParent.id;
            } else if (stagedParent) {
              validatedParentId = stagedParent.newId;
            } else {
              skippedDuplicates.push({
                name: cleanName,
                username: u.username || '',
                reason: `Referenced parent "${rawParentRef}" was not found or is not a parent account`,
              });
              continue;
            }
          }
        }
        const employeeId =
          role === 'superadmin' || role === 'teacher'
            ? (u.employeeId || u['Employee ID'] || '').toString().trim() ||
              `NRES-${role === 'superadmin' ? 'ADM' : 'FAC'}-${crypto.randomInt(100, 1000)}`
            : undefined;
        const cleanEmail = (u.email || '').trim();
        if (cleanEmail) {
          const lowerEmail = cleanEmail.toLowerCase();
          const dupEmail = seenBatchEmails.has(lowerEmail) ? { email: cleanEmail } : await repos.userAuth.findByIdentifier(cleanEmail);
          if (dupEmail && dupEmail.email?.toLowerCase() === lowerEmail) {
            skippedDuplicates.push({ name: cleanName, username: u.username || '', reason: 'Duplicate email' });
            continue;
          }
        }
        const preferredU = (u.username || '').trim();
        const cleanUsername = preferredU || `${role.slice(0, 3)}.${cleanName.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10)}.${crypto.randomBytes(2).toString('hex')}`;
        const lowerUsername = cleanUsername.toLowerCase();
        const dupUser = seenBatchUsernames.has(lowerUsername) ? { username: cleanUsername } : await repos.userAuth.findByIdentifier(cleanUsername);
        if (dupUser && dupUser.username.toLowerCase() === lowerUsername) {
          skippedDuplicates.push({ name: cleanName, username: cleanUsername, reason: 'Duplicate username' });
          continue;
        }
        const rawCustomPassword = u.password !== undefined && u.password !== null ? String(u.password).trim() : '';
        if (rawCustomPassword.length > 0 && rawCustomPassword.length < 8) {
          skippedDuplicates.push({
            name: cleanName,
            username: cleanUsername,
            reason: 'Custom password must be at least 8 characters long',
          });
          continue;
        }
        const hasCustomPass = rawCustomPassword.length >= 8;
        const rawPass = hasCustomPass ? rawCustomPassword : generateSecureTemporaryPassword();
        const passwordHash = await hashPasswordAsync(rawPass, 12);
        const newId = `usr-${role.slice(0, 3)}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

        seenBatchUsernames.add(lowerUsername);
        if (cleanEmail) seenBatchEmails.add(cleanEmail.toLowerCase());

        stagedUsers.push({
          u,
          newId,
          role: role as any,
          cleanName,
          cleanEmail,
          cleanUsername,
          passwordHash,
          hasCustomPass,
          rawPass,
          rollNo: role === 'student' ? rollNo : undefined,
          employeeId,
          classId: role === 'student' ? classId || undefined : undefined,
          divisionId: role === 'student' ? divisionId || undefined : undefined,
          validatedParentId,
          createdAt: new Date().toISOString(),
        });
      }

      // Phase B: Persist all staged accounts & links inside a single atomic PostgreSQL transaction.
      const createdRecords = await runtimeStorage.withTransaction(async (tx) => {
        const txCreated: Array<{ record: any; temporaryPassword: string }> = [];
        let cachedPgStudents: any[] | null = null;

        for (const item of stagedUsers) {
          const created = await repos.userAuth.createUser(
            {
              id: item.newId,
              name: item.cleanName,
              email: item.cleanEmail || undefined,
              role: item.role,
              phone: (item.u.phone || item.u['Phone Number'] || '').trim() || undefined,
              username: item.cleanUsername,
              passwordHash: item.passwordHash,
              mustChangePassword: !item.hasCustomPass,
              rollNo: item.rollNo,
              employeeId: item.employeeId,
              classId: item.classId,
              divisionId: item.divisionId,
              bonusPoints: item.role === 'student' ? 100 : 0,
              createdAt: item.createdAt,
            },
            tx
          );

          if (item.role === 'student' && item.validatedParentId) {
            await repos.userAuth.linkParentChild(item.validatedParentId, created.id, tx);
          }

          if (item.role === 'parent') {
            const refs: string[] = [];
            if (Array.isArray(item.u.childrenIds)) {
              refs.push(...item.u.childrenIds.map((x: any) => String(x).trim()).filter(Boolean));
            }
            for (const rawList of [
              item.u.linkedStudentId,
              item.u.linkedStudentUsername,
              item.u.linkedStudentRollNo,
              item.u['Linked Student Username'],
              item.u['Linked Student Roll No'],
            ]) {
              if (typeof rawList === 'string' && rawList.trim()) {
                refs.push(...rawList.split(',').map((s) => s.trim()).filter(Boolean));
              }
            }
            if (refs.length > 0) {
              const resolvedStudentIds: string[] = [];
              for (const ref of refs) {
                const byId = await repos.userAuth.findById(ref, tx);
                if (byId && byId.role === 'student') {
                  resolvedStudentIds.push(byId.id);
                  continue;
                }
                const byIdent = await repos.userAuth.findByIdentifier(ref, tx);
                if (byIdent && byIdent.role === 'student') {
                  resolvedStudentIds.push(byIdent.id);
                  continue;
                }
                if (!cachedPgStudents) {
                  const pgStudents = await repos.userAuth.listUsers({ role: 'student' }, { page: 1, limit: 5000 }, tx);
                  cachedPgStudents = pgStudents.items;
                }
                const byRoll = cachedPgStudents.find(
                  (s) => s.rollNo && s.rollNo.toLowerCase() === ref.toLowerCase()
                );
                if (byRoll) {
                  resolvedStudentIds.push(byRoll.id);
                }
              }
              const uniqueChildIds = Array.from(new Set(resolvedStudentIds));
              if (uniqueChildIds.length > 0) {
                await repos.userAuth.replaceParentChildren(created.id, uniqueChildIds, tx);
              }
            }
          }

          if (item.role === 'teacher' && Array.isArray(item.u.assignedSubjects) && item.u.assignedSubjects.length > 0) {
            await repos.userAuth.replaceTeacherAssignments(
              created.id,
              item.u.assignedSubjects
                .filter((asg: any) => asg && asg.classId && asg.subjectId)
                .map((asg: any) => ({
                  teacherId: created.id,
                  classId: String(asg.classId),
                  divisionId: asg.divisionId ? String(asg.divisionId) : null,
                  subjectId: String(asg.subjectId),
                })),
              tx
            );
          }

          txCreated.push({ record: created, temporaryPassword: item.rawPass });
        }

        return txCreated;
      });

      const createdList = await Promise.all(
        createdRecords.map(async (entry) => ({
          user: await hydratePgUserForAuth(entry.record),
          temporaryPassword: entry.temporaryPassword,
        }))
      );

      return res.status(201).json({
        message: `Processed bulk credentials: ${createdList.length} created, ${skippedDuplicates.length} skipped`,
        importedCount: createdList.length,
        users: createdList.map((entry) => ({
          ...entry.user,
          temporaryPassword: entry.temporaryPassword,
        })),
        skippedDuplicates,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const rawUsers = req.body.users || req.body.credentials;
  if (!Array.isArray(rawUsers) || rawUsers.length === 0) {
    return res.status(400).json({ error: 'Users or credentials array is required and must not be empty' });
  }

  const createdList: any[] = [];
  const skippedDuplicates: any[] = [];

  // Helper: safe class name match (handles "Standard 10" vs "Standard 10 (SSC)" without matching "1" to "10")
  const resolveClassId = (rawClassId?: string, rawClassName?: string): string | null => {
    if (rawClassId) {
      const byId = classes.find((c) => c.id === rawClassId);
      if (byId) return byId.id;
    }
    if (rawClassName) {
      const name = String(rawClassName).toLowerCase().trim();
      // Exact match first
      let found = classes.find(
        (c) => c.name.toLowerCase() === name || c.id.toLowerCase() === name || c.name.toLowerCase().replace(/\s*\(.*\)\s*/g, '').trim() === name
      );
      if (found) return found.id;
      const numMatch = name.match(/^(?:class|std|standard)?\s*(\d{1,2})$/i);
      if (numMatch) {
        const tokenRx = new RegExp(`\\b${numMatch[1]}\\b`);
        found = classes.find((c) => tokenRx.test(c.name.toLowerCase()));
        if (found) return found.id;
      }
    }
    return null;
  };

  const resolveDivisionId = (rawDivId?: string, rawDivName?: string, classId?: string | null): string | null => {
    if (rawDivId) {
      const byId = divisions.find((d) => d.id === rawDivId);
      if (byId) return byId.id;
    }
    if (rawDivName) {
      const name = String(rawDivName).toLowerCase().trim();
      let candidates = divisions;
      if (classId) candidates = divisions.filter((d) => d.classId === classId);
      let found = candidates.find((d) => d.name.toLowerCase() === name || d.id === name);
      if (found) return found.id;
      found = candidates.find((d) => d.name.toLowerCase().includes(name) || name.includes(d.name.toLowerCase()));
      if (found) return found.id;
    }
    return null;
  };

  const resolveUniqueBulkUsername = (role: string, cleanName: string, preferred?: string): string => {
    const batchUsers = createdList.map((e) => e.user);
    const trimmedPreferred = (preferred || '').trim();
    if (trimmedPreferred) {
      if (!isUsernameTaken(trimmedPreferred, undefined, batchUsers)) {
        return trimmedPreferred;
      }
      return generateUniqueUsername(role, trimmedPreferred, batchUsers);
    }
    return generateUniqueUsername(role, cleanName, batchUsers);
  };

  const stagedNewUsers: any[] = [];
  const stagedParentLinkPairs: Array<{ parent: any; childId: string }> = [];
  const stagedStudentParentPairs: Array<{ student: any; parentId: string }> = [];

  for (const u of rawUsers) {
    const role = (u.role || 'student').toLowerCase();
    const validRoles = ['superadmin', 'teacher', 'student', 'parent'];
    const cleanName = (u.name || '').trim();

    if (!cleanName) {
      skippedDuplicates.push({ name: u.name || '(empty)', username: u.username || '', reason: 'Full Name is required' });
      continue;
    }
    if (!validRoles.includes(role)) {
      skippedDuplicates.push({ name: cleanName, username: u.username || '', reason: `Invalid role: ${role}` });
      continue;
    }

    const batchUsers = createdList.map((e) => e.user);
    const explicitUsername = (u.username || '').trim();
    if (explicitUsername && isUsernameTaken(explicitUsername, undefined, batchUsers)) {
      skippedDuplicates.push({ name: cleanName, username: explicitUsername, reason: `Username "${explicitUsername}" already exists` });
      continue;
    }
    const cleanEmail = (u.email || '').trim();
    if (cleanEmail && isEmailTaken(cleanEmail, undefined, batchUsers)) {
      skippedDuplicates.push({ name: cleanName, username: explicitUsername || '', reason: `Email "${cleanEmail}" already exists` });
      continue;
    }

    const rawCustomPassword = u.password !== undefined && u.password !== null ? String(u.password).trim() : '';
    if (rawCustomPassword.length > 0 && rawCustomPassword.length < 8) {
      skippedDuplicates.push({
        name: cleanName,
        username: explicitUsername || '',
        reason: 'Custom password must be at least 8 characters long',
      });
      continue;
    }

    const cleanUsername = resolveUniqueBulkUsername(role, cleanName, u.username);

    // Strict validation matching single-create rules
    let classId: string | null = null;
    let divisionId: string | null = null;
    let rollNo: string | undefined;
    let employeeId: string | undefined;
    let validatedParent: any = null;

    if (role === 'student') {
      classId = resolveClassId(u.classId, u.className || u['Class Name']);
      divisionId = resolveDivisionId(u.divisionId, u.divisionName || u['Division Name'], classId);
      rollNo = (u.rollNo || u['Roll Number'] || '').trim() || undefined;

      if (!classId) {
        skippedDuplicates.push({ name: cleanName, username: cleanUsername, reason: 'Class could not be resolved (provide Class Name or classId matching existing classes)' });
        continue;
      }
      if (!divisionId) {
        skippedDuplicates.push({ name: cleanName, username: cleanUsername, reason: 'Division could not be resolved (provide Division Name or divisionId matching existing divisions)' });
        continue;
      }
      if (!rollNo) {
        skippedDuplicates.push({ name: cleanName, username: cleanUsername, reason: 'Roll Number is compulsory for students' });
        continue;
      }

      const suppliedParentId = u.parentId !== undefined && u.parentId !== null ? String(u.parentId).trim() : '';
      if (suppliedParentId) {
        validatedParent =
          users.find((existing) => existing.id === suppliedParentId) ||
          stagedNewUsers.find((staged) => staged.id === suppliedParentId);
        if (!validatedParent) {
          skippedDuplicates.push({
            name: cleanName,
            username: cleanUsername,
            reason: `Selected parent account "${suppliedParentId}" was not found`,
          });
          continue;
        }
        if (validatedParent.role !== 'parent') {
          skippedDuplicates.push({
            name: cleanName,
            username: cleanUsername,
            reason: `Referenced user "${suppliedParentId}" is not a parent account`,
          });
          continue;
        }
      }
    }

    if (role === 'teacher' || role === 'superadmin') {
      employeeId = (u.employeeId || u['Employee ID'] || '').trim() || `NRES-${role === 'superadmin' ? 'ADM' : 'FAC'}-${crypto.randomInt(100, 1000)}`;
    }

    const prefix = role === 'superadmin' ? 'admin' : role === 'teacher' ? 'teach' : role === 'student' ? 'stud' : 'parent';
    const newId = generateUniqueUserId(prefix, batchUsers);
    const hasCustomPass = rawCustomPassword.length >= 8;
    const rawPass = hasCustomPass ? rawCustomPassword : generateSecureTemporaryPassword();
    const defaultPassword = await hashPasswordAsync(rawPass, 12);

    const newUser: any = {
      id: newId,
      name: cleanName,
      email: cleanEmail || undefined,
      role,
      phone: (u.phone || u['Phone Number'] || '').trim() || undefined,
      username: cleanUsername,
      password: defaultPassword,
      mustChangePassword: !hasCustomPass,
      createdAt: new Date().toISOString(),
      bonusPoints: role === 'student' ? 100 : undefined,
    };

    if (role === 'superadmin' || role === 'teacher') {
      newUser.employeeId = employeeId;
      if (role === 'teacher') newUser.assignedSubjects = u.assignedSubjects || [];
    } else if (role === 'student') {
      newUser.classId = classId;
      newUser.divisionId = divisionId;
      newUser.rollNo = rollNo;
      if (validatedParent) {
        newUser.parentId = validatedParent.id;
        stagedParentLinkPairs.push({ parent: validatedParent, childId: newId });
      }
    } else if (role === 'parent') {
      const resolvedChildIds: string[] = Array.isArray(u.childrenIds) ? [...u.childrenIds] : [];
      const refs: string[] = [];
      for (const rawList of [u.linkedStudentId, u.linkedStudentUsername, u.linkedStudentRollNo, u['Linked Student Username'], u['Linked Student Roll No']]) {
        if (typeof rawList === 'string' && rawList.trim()) {
          refs.push(...rawList.split(',').map((s) => s.trim()).filter(Boolean));
        }
      }
      const allCandidateStudents = [...users, ...stagedNewUsers];
      for (const ref of refs) {
        const match = allCandidateStudents.find(
          (existing) =>
            existing.role === 'student' &&
            (existing.id === ref ||
              existing.username?.toLowerCase() === ref.toLowerCase() ||
              existing.rollNo?.toLowerCase() === ref.toLowerCase())
        );
        if (match && !resolvedChildIds.includes(match.id)) {
          resolvedChildIds.push(match.id);
          stagedStudentParentPairs.push({ student: match, parentId: newId });
        }
      }
      newUser.childrenIds = resolvedChildIds;
    }

    stagedNewUsers.push(newUser);
    createdList.push({ user: newUser, temporaryPassword: rawPass });
  }

  for (const { parent, childId } of stagedParentLinkPairs) {
    parent.childrenIds = Array.isArray(parent.childrenIds) ? parent.childrenIds : [];
    if (!parent.childrenIds.includes(childId)) {
      parent.childrenIds.push(childId);
    }
  }
  for (const { student, parentId } of stagedStudentParentPairs) {
    student.parentId = parentId;
  }
  users.push(...stagedNewUsers);
  saveStateToDisk();

  res.status(201).json({
    message: `Processed bulk credentials: ${createdList.length} created, ${skippedDuplicates.length} skipped`,
    importedCount: createdList.length,
    users: createdList.map((entry) => ({
      ...publicUser(entry.user),
      temporaryPassword: entry.temporaryPassword,
    })),
    skippedDuplicates,
  });
});

// Admin: Edit User Credential
app.put(['/api/admin/credentials/:id', '/api/auth/users/:id'], requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const repos = runtimeStorage.getRepositories();
      const current = await repos.userAuth.findById(id);
      if (!current) {
        return res.status(404).json({ error: 'User credential not found' });
      }
      const { name, phone, email, password, rollNo, employeeId, classId, divisionId, assignedSubjects, parentId, childrenIds } = req.body;
      if (password !== undefined && password !== null && String(password).trim().length > 0) {
        return res.status(400).json({ error: 'Password cannot be modified via profile edit. Use the explicit password reset action.' });
      }
      if (email !== undefined) {
        const trimmedEmail = String(email).trim();
        if (trimmedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
          return res.status(400).json({ error: 'Invalid email format. Please provide a valid email address.' });
        }
      }
      const updated = await runtimeStorage.withTransaction(async (tx) => {
        const u = await repos.userAuth.updateUser(
          id,
          {
            ...(name !== undefined ? { name: String(name).trim() } : {}),
            ...(phone !== undefined ? { phone: String(phone).trim() || undefined } : {}),
            ...(email !== undefined ? { email: String(email).trim() || undefined } : {}),
            ...(rollNo !== undefined ? { rollNo: String(rollNo).trim() || undefined } : {}),
            ...(employeeId !== undefined ? { employeeId: String(employeeId).trim() || undefined } : {}),
            ...(classId !== undefined ? { classId: classId || undefined } : {}),
            ...(divisionId !== undefined ? { divisionId: divisionId || undefined } : {}),
          },
          tx
        );
        if (current.role === 'teacher' && Array.isArray(assignedSubjects)) {
          await repos.userAuth.replaceTeacherAssignments(
            id,
            assignedSubjects.map((a: any) => ({
              teacherId: id,
              classId: a.classId,
              divisionId: a.divisionId || 'all',
              subjectId: a.subjectId,
            })),
            tx
          );
        }
        if (current.role === 'parent' && Array.isArray(childrenIds)) {
          await repos.userAuth.replaceParentChildren(id, childrenIds, tx);
        }
        if (current.role === 'student' && parentId !== undefined) {
          const prevParents = await repos.userAuth.getLinkedParentIds(id, tx);
          for (const pp of prevParents) {
            if (pp !== parentId) await repos.userAuth.unlinkParentChild(pp, id, tx);
          }
          if (parentId && String(parentId).trim()) {
            await repos.userAuth.linkParentChild(String(parentId).trim(), id, tx);
          }
        }
        return u;
      });
      return res.json({
        message: 'User credential updated successfully',
        user: updated ? await hydratePgUserForAuth(updated) : null,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: 'User credential not found' });
  }

  const current = users[index];
  const { 
    name, 
    phone, 
    email, 
    username, 
    password, 
    role,
    rollNo, 
    employeeId, 
    classId, 
    divisionId, 
    assignedSubjects,
    parentId,
    childrenIds,
    bonusPoints,
  } = req.body;

  if (password !== undefined && password !== null && String(password).trim().length > 0) {
    return res.status(400).json({
      error: 'Password cannot be modified via profile edit. Use the explicit password reset action.',
    });
  }

  if (role !== undefined) {
    if (typeof role !== 'string' || !ALLOWED_PORTAL_ROLES.includes(role as PortalRole)) {
      return res.status(400).json({ error: 'Invalid user role specified.' });
    }
    if (
      current.role === 'superadmin' &&
      role !== 'superadmin' &&
      users.filter((u) => u.role === 'superadmin').length <= 1
    ) {
      return res.status(400).json({ error: 'Cannot change the role of the only remaining superadmin account' });
    }
  }

  if (username !== undefined) {
    const trimmedUsername = String(username).trim();
    if (!trimmedUsername) {
      return res.status(400).json({ error: 'Username cannot be empty.' });
    }
    if (isUsernameTaken(trimmedUsername, id)) {
      return res.status(409).json({ error: `Username "${trimmedUsername}" is already taken.` });
    }
  }

  if (email !== undefined) {
    const trimmedEmail = String(email).trim();
    if (trimmedEmail) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(trimmedEmail)) {
        return res.status(400).json({ error: 'Invalid email format. Please provide a valid email address.' });
      }
      if (isEmailTaken(trimmedEmail, id)) {
        return res.status(409).json({ error: `Email "${trimmedEmail}" is already assigned to another account.` });
      }
    }
  }

  if (parentId !== undefined && parentId !== null && String(parentId).trim().length > 0) {
    const targetParent = users.find((u) => u.id === String(parentId).trim());
    if (!targetParent) {
      return res.status(404).json({ error: 'Selected parent account was not found.' });
    }
    if (targetParent.role !== 'parent') {
      return res.status(400).json({ error: 'Selected user ID is not a parent account.' });
    }
  }

  const updatedUser: any = {
    ...current,
    ...(name !== undefined && { name: name.trim() }),
    ...(phone !== undefined && { phone: phone.trim() }),
    ...(email !== undefined && { email: email.trim() || undefined }),
    ...(username !== undefined && { username: username.trim() }),
    ...(role !== undefined && { role }),
    ...(rollNo !== undefined && { rollNo: rollNo.trim() }),
    ...(employeeId !== undefined && { employeeId: employeeId.trim() }),
    ...(classId !== undefined && { classId }),
    ...(divisionId !== undefined && { divisionId }),
    ...(assignedSubjects !== undefined && { assignedSubjects }),
    ...(parentId !== undefined && { parentId: parentId ? String(parentId).trim() : undefined }),
    ...(childrenIds !== undefined && { childrenIds }),
    ...(bonusPoints !== undefined && { bonusPoints: Number(bonusPoints) }),
  };

  delete updatedUser.rawPassword;
  delete updatedUser.avatarUrl;

  // Sync parent-child relationships if changed
  if (updatedUser.role === 'student' && parentId !== undefined) {
    if (current.parentId && current.parentId !== parentId) {
      const prevParent = users.find((u) => u.id === current.parentId);
      if (prevParent && prevParent.childrenIds) {
        prevParent.childrenIds = prevParent.childrenIds.filter((cid: string) => cid !== id);
      }
    }
    if (parentId) {
      const newParent = users.find((u) => u.id === parentId);
      if (newParent) {
        newParent.childrenIds = newParent.childrenIds || [];
        if (!newParent.childrenIds.includes(id)) {
          newParent.childrenIds.push(id);
        }
      }
    }
  }

  users[index] = updatedUser;
  saveStateToDisk();

  return res.json({
    message: 'User credential updated successfully',
    user: publicUser(updatedUser),
  });
});

// Admin: Explicit Password Reset (Never invoked silently by profile edit)
app.post(['/api/admin/credentials/:id/reset-password', '/api/auth/users/:id/reset-password'], requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const repos = runtimeStorage.getRepositories();
      const target = await repos.userAuth.findById(id);
      if (!target) {
        return res.status(404).json({ error: 'User credential not found' });
      }
      const { newPassword } = req.body || {};
      let clearPwd: string;
      if (newPassword !== undefined && newPassword !== null && String(newPassword).trim().length > 0) {
        clearPwd = String(newPassword).trim();
        if (clearPwd.length < 8) {
          return res.status(400).json({ error: 'New password must be at least 8 characters long.' });
        }
      } else {
        clearPwd = generateSecureTemporaryPassword();
      }
      await repos.userAuth.updatePasswordHash(id, bcrypt.hashSync(clearPwd, 12), true);
      const updated = await repos.userAuth.findById(id);
      return res.json({
        message: 'User password reset successfully',
        user: updated ? await hydratePgUserForAuth(updated) : null,
        temporaryPassword: clearPwd,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: 'User credential not found' });
  }

  const { newPassword } = req.body || {};
  let clearPwd: string;
  if (newPassword !== undefined && newPassword !== null && String(newPassword).trim().length > 0) {
    clearPwd = String(newPassword).trim();
    if (clearPwd.length < 8) {
      return res.status(400).json({ error: 'New password must be at least 8 characters long.' });
    }
  } else {
    clearPwd = generateSecureTemporaryPassword();
  }

  const target = users[index];
  target.password = bcrypt.hashSync(clearPwd, 12);
  delete target.rawPassword;
  target.mustChangePassword = true;
  target.passwordChangedAt = new Date().toISOString();
  saveStateToDisk();

  return res.json({
    message: 'User password reset successfully',
    user: publicUser(target),
    temporaryPassword: clearPwd,
  });
});

// Admin: Permanently Delete User Credential (adds to Last 50 Deleted queue)
app.delete(['/api/admin/credentials/:id', '/api/auth/users/:id'], requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      if (id === req.user.id) {
        return res.status(400).json({ error: 'Cannot delete your own administrative account' });
      }
      const repos = runtimeStorage.getRepositories();
      const target = await repos.userAuth.findById(id);
      if (!target) {
        return res.status(404).json({ error: 'User not found' });
      }
      if (target.role === 'superadmin') {
        const admins = await repos.userAuth.listUsers({ role: 'superadmin' }, { page: 1, limit: 10 });
        if (admins.total <= 1) {
          return res.status(400).json({ error: 'Cannot delete the only remaining superadmin account' });
        }
      }
      await repos.userAuth.deleteUser(id, {
        id: `del-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
        deletedUserName: target.name,
        role: target.role,
        identifier: target.rollNo || target.employeeId || target.phone || target.username || target.email || target.id,
        deletedBy: `${req.user.name} (${req.user.role})`,
        reason: req.body?.reason || 'Super Admin management action',
      });
      return res.json({ message: 'User credential permanently deleted from the institution', deletedUserId: id });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: 'User not found' });
  }

  if (id === req.user.id) {
    return res.status(400).json({ error: 'Cannot delete your own administrative account' });
  }

  const user = users[index];
  if (user.role === 'superadmin' && users.filter((u) => u.role === 'superadmin').length <= 1) {
    return res.status(400).json({ error: 'Cannot delete the only remaining superadmin account' });
  }

  // Record into rolling 50 deleted credentials audit
  deletedCredentialAudits.unshift({
    id: `del-${Date.now()}`,
    timestamp: new Date().toISOString(),
    deletedUserId: user.id,
    deletedUserName: user.name,
    role: user.role,
    identifier: user.rollNo || user.employeeId || user.phone || user.username || user.email,
    deletedBy: `${req.user.name} (${req.user.role})`,
    reason: req.body?.reason || 'Super Admin management action',
  });
  if (deletedCredentialAudits.length > 50) deletedCredentialAudits.pop();

  // If student was linked to a parent, clean up reference
  if (user.role === 'student' && user.parentId) {
    const parent = users.find((u) => u.id === user.parentId);
    if (parent && parent.childrenIds) {
      parent.childrenIds = parent.childrenIds.filter((cid: string) => cid !== user.id);
    }
  }

  // If parent is deleted, clear parentId on all linked children (prevent orphans)
  if (user.role === 'parent' && Array.isArray(user.childrenIds)) {
    for (const childId of user.childrenIds) {
      const child = users.find((u) => u.id === childId);
      if (child) {
        child.parentId = undefined;
      }
    }
  }

  users.splice(index, 1);
  return res.json({ message: 'User credential permanently deleted from the institution', deletedUserId: id });
});

// Academic Structure & Classes / Divisions Management (Accessible to Admins, Teachers, and Portals)
const handleGetClasses = async (req: express.Request, res: express.Response) => {
  if (isPostgresMode()) {
    try {
      const ac = runtimeStorage.getRepositories().academicStructure;
      const [pgClasses, pgDivisions, pgSubjects, pgYears] = await Promise.all([
        ac.listClasses(true),
        ac.listDivisions(undefined, true),
        ac.listSubjects(),
        ac.listAcademicYears(),
      ]);
      const csLists = await Promise.all(pgClasses.map((c) => ac.listClassSubjects(c.id)));
      const pgClassSubjects = pgClasses.flatMap((c, idx) =>
        csLists[idx].map((subjectId) => ({ classId: c.id, subjectId }))
      );
      return res.json({
        classes: pgClasses,
        divisions: pgDivisions,
        subjects: pgSubjects,
        classSubjects: pgClassSubjects,
        academicYears: pgYears,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  res.json({ classes, divisions, subjects, classSubjects, academicYears });
};

app.get('/api/teacher/classes', handleGetClasses);
app.get('/api/teacher/classes/', handleGetClasses);
app.get('/api/classes', handleGetClasses);
app.get('/api/classes/', handleGetClasses);
app.get('/api/admin/classes', handleGetClasses);
app.get('/api/admin/classes/', handleGetClasses);

app.post('/api/admin/classes', requireAuth, requireRole('superadmin'), async (req, res) => {
  const { name, level } = req.body;
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Class name is required' });
  }
  const trimmedName = name.trim();
  const parsedLevel = Number(level);
  if (isNaN(parsedLevel) || parsedLevel < 1 || parsedLevel > 12) {
    return res.status(400).json({ error: 'Valid standard/grade level between 1 and 12 is required' });
  }

  if (isPostgresMode()) {
    try {
      const created = await runtimeStorage.getRepositories().academicStructure.createClass({
        id: `cls-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        name: trimmedName,
        level: parsedLevel,
        archived: false,
      });
      return res.status(201).json({ message: `Class "${trimmedName}" created successfully!`, class: created });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }

  // Prevent duplicate active class by name (case-insensitive)
  const duplicate = classes.find(
    (c) => !c.archived && c.name.toLowerCase() === trimmedName.toLowerCase()
  );
  if (duplicate) {
    return res.status(409).json({ error: `A class named "${trimmedName}" already exists.` });
  }

  const newClass = {
    id: `cls-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    name: trimmedName,
    level: parsedLevel,
    archived: false,
  };
  classes.push(newClass);
  res.status(201).json({ message: `Class "${trimmedName}" created successfully!`, class: newClass });
});

app.put('/api/admin/classes/:id', requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const { name, level, archived } = req.body;
      const patch: any = {};
      if (name !== undefined) {
        const trimmed = String(name).trim();
        if (!trimmed) return res.status(400).json({ error: 'Class name cannot be empty' });
        patch.name = trimmed;
      }
      if (level !== undefined) {
        const parsedLevel = Number(level);
        if (!isNaN(parsedLevel) && parsedLevel >= 1 && parsedLevel <= 12) {
          patch.level = parsedLevel;
        }
      }
      if (archived !== undefined) patch.archived = Boolean(archived);
      const updated = await runtimeStorage.getRepositories().academicStructure.updateClass(id, patch);
      if (!updated) return res.status(404).json({ error: 'Class not found' });
      return res.json({ message: 'Class updated successfully', class: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const { name, level, archived } = req.body;
  const c = classes.find((item) => item.id === id);
  if (!c) return res.status(404).json({ error: 'Class not found' });

  if (name !== undefined) {
    const trimmed = name.trim();
    if (!trimmed) return res.status(400).json({ error: 'Class name cannot be empty' });
    const duplicate = classes.find(
      (other) => other.id !== id && !other.archived && other.name.toLowerCase() === trimmed.toLowerCase()
    );
    if (duplicate) return res.status(409).json({ error: `A class named "${trimmed}" already exists.` });
    c.name = trimmed;
  }
  if (level !== undefined) {
    const parsedLevel = Number(level);
    if (!isNaN(parsedLevel) && parsedLevel >= 1 && parsedLevel <= 12) {
      c.level = parsedLevel;
    }
  }
  if (archived !== undefined) c.archived = Boolean(archived);

  res.json({ message: 'Class updated successfully', class: c });
});

// Safe deletion check for Class
app.delete('/api/admin/classes/:id', requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const repos = runtimeStorage.getRepositories();
      const targetClass = await repos.academicStructure.getClassById(id);
      if (!targetClass) return res.status(404).json({ error: 'Class not found' });

      const [studentsRes, examsRes, subsRes, divsRes] = await Promise.all([
        repos.userAuth.listUsers({ role: 'student', classId: id }, { page: 1, limit: 1 }),
        repos.exams.listExams({ classId: id }, { page: 1, limit: 1 }),
        repos.attemptsAndSubmissions.listSubmissions({ classId: id }, { page: 1, limit: 1 }),
        repos.academicStructure.listDivisions(id, true),
      ]);
      const hasHistoricalData = studentsRes.total > 0 || examsRes.total > 0 || subsRes.total > 0 || divsRes.length > 0;
      if (hasHistoricalData) {
        const archivedClass = await repos.academicStructure.updateClass(id, { archived: true });
        return res.json({
          message: `Class "${targetClass.name}" safely archived. Historical academic records remain preserved.`,
          archived: true,
          class: archivedClass,
          dependencies: {
            students: studentsRes.total,
            exams: examsRes.total,
            submissions: subsRes.total,
            divisions: divsRes.length,
          },
        });
      }
      await repos.academicStructure.deleteClass(id);
      return res.json({ message: `Class "${targetClass.name}" removed completely.`, deletedId: id });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const classIndex = classes.findIndex((c) => c.id === id);
  if (classIndex === -1) return res.status(404).json({ error: 'Class not found' });

  const targetClass = classes[classIndex];
  const dependentStudents = users.filter((u) => u.role === 'student' && u.classId === id);
  const dependentExams = exams.filter((e) => e.classId === id);
  const dependentSubmissions = submissions.filter((s) => s.classId === id);
  const dependentDivisions = divisions.filter((d) => d.classId === id);

  const hasHistoricalData =
    dependentStudents.length > 0 ||
    dependentExams.length > 0 ||
    dependentSubmissions.length > 0 ||
    dependentDivisions.length > 0;

  // Safe Deletion: If historical data exists, prevent accidental destruction and soft-delete/archive
  if (hasHistoricalData) {
    targetClass.archived = true;
    return res.json({
      message: `Class "${targetClass.name}" safely archived. It contains ${dependentStudents.length} students, ${dependentExams.length} exams, ${dependentSubmissions.length} submissions, and ${dependentDivisions.length} divisions. Historical academic records remain preserved.`,
      archived: true,
      class: targetClass,
      dependencies: {
        students: dependentStudents.length,
        exams: dependentExams.length,
        submissions: dependentSubmissions.length,
        divisions: dependentDivisions.length,
      },
    });
  }

  // If no dependencies whatsoever, remove completely
  classes.splice(classIndex, 1);
  res.json({ message: `Class "${targetClass.name}" removed completely.`, deletedId: id });
});

app.post('/api/admin/divisions', requireAuth, requireRole('superadmin'), async (req, res) => {
  const { classId, name, roomNumber } = req.body;
  if (!classId || typeof classId !== 'string' || !classId.trim()) {
    return res.status(400).json({ error: 'Target Class is required' });
  }
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Division name is required' });
  }

  if (isPostgresMode()) {
    try {
      const created = await runtimeStorage.getRepositories().academicStructure.createDivision({
        id: `div-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        classId: classId.trim(),
        name: name.trim(),
        roomNumber: (roomNumber || '').trim() || null,
        archived: false,
      });
      return res.status(201).json({ message: `Division "${created.name}" added successfully!`, division: created });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }

  // Validate that the parent class exists and is not archived
  const targetClass = classes.find((c) => c.id === classId.trim() && !c.archived);
  if (!targetClass) {
    return res.status(404).json({ error: 'Target Class does not exist or has been archived' });
  }

  const trimmedName = name.trim();
  // Prevent duplicate division within the same class (case-insensitive)
  const duplicate = divisions.find(
    (d) => !d.archived && d.classId === targetClass.id && d.name.toLowerCase() === trimmedName.toLowerCase()
  );
  if (duplicate) {
    return res.status(409).json({ error: `Division "${trimmedName}" already exists in ${targetClass.name}.` });
  }

  const newDiv = {
    id: `div-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    classId: targetClass.id,
    name: trimmedName,
    roomNumber: (roomNumber || '').trim(),
    archived: false,
  };
  divisions.push(newDiv);
  res.status(201).json({ message: `Division "${trimmedName}" added to ${targetClass.name} successfully!`, division: newDiv });
});

app.put('/api/admin/divisions/:id', requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const { name, roomNumber, archived } = req.body;
      const patch: any = {};
      if (name !== undefined) {
        const trimmed = String(name).trim();
        if (!trimmed) return res.status(400).json({ error: 'Division name cannot be empty' });
        patch.name = trimmed;
      }
      if (roomNumber !== undefined) patch.roomNumber = String(roomNumber).trim();
      if (archived !== undefined) patch.archived = Boolean(archived);
      const updated = await runtimeStorage.getRepositories().academicStructure.updateDivision(id, patch);
      if (!updated) return res.status(404).json({ error: 'Division not found' });
      return res.json({ message: 'Division updated successfully', division: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const { name, roomNumber, archived } = req.body;
  const div = divisions.find((d) => d.id === id);
  if (!div) return res.status(404).json({ error: 'Division not found' });

  if (name !== undefined) {
    const trimmed = name.trim();
    if (!trimmed) return res.status(400).json({ error: 'Division name cannot be empty' });
    const duplicate = divisions.find(
      (other) => other.id !== id && !other.archived && other.classId === div.classId && other.name.toLowerCase() === trimmed.toLowerCase()
    );
    if (duplicate) return res.status(409).json({ error: `Division "${trimmed}" already exists in this class.` });
    div.name = trimmed;
  }
  if (roomNumber !== undefined) div.roomNumber = roomNumber.trim();
  if (archived !== undefined) div.archived = Boolean(archived);

  res.json({ message: 'Division updated successfully', division: div });
});

// Safe deletion check for Division
app.delete('/api/admin/divisions/:id', requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const repos = runtimeStorage.getRepositories();
      const targetDiv = await repos.academicStructure.getDivisionById(id);
      if (!targetDiv) return res.status(404).json({ error: 'Division not found' });
      const [studentsRes, subsRes] = await Promise.all([
        repos.userAuth.listUsers({ role: 'student', divisionId: id }, { page: 1, limit: 1 }),
        repos.attemptsAndSubmissions.listSubmissions({}, { page: 1, limit: 1000 }),
      ]);
      const depSubs = subsRes.items.filter((s) => s.divisionId === id);
      if (studentsRes.total > 0 || depSubs.length > 0) {
        const archivedDiv = await repos.academicStructure.updateDivision(id, { archived: true });
        return res.json({
          message: `Division "${targetDiv.name}" safely archived. Historical records are preserved.`,
          archived: true,
          division: archivedDiv,
        });
      }
      await repos.academicStructure.deleteDivision(id);
      return res.json({ message: `Division "${targetDiv.name}" removed completely.`, deletedId: id });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const divIndex = divisions.findIndex((d) => d.id === id);
  if (divIndex === -1) return res.status(404).json({ error: 'Division not found' });

  const targetDiv = divisions[divIndex];
  const dependentStudents = users.filter((u) => u.role === 'student' && u.divisionId === id);
  const dependentSubmissions = submissions.filter((s) => s.divisionId === id);

  const hasHistoricalData = dependentStudents.length > 0 || dependentSubmissions.length > 0;

  if (hasHistoricalData) {
    targetDiv.archived = true;
    return res.json({
      message: `Division "${targetDiv.name}" safely archived. It contains ${dependentStudents.length} students and ${dependentSubmissions.length} submissions. Historical records are preserved.`,
      archived: true,
      division: targetDiv,
    });
  }

  divisions.splice(divIndex, 1);
  res.json({ message: `Division "${targetDiv.name}" removed completely.`, deletedId: id });
});

app.post('/api/admin/subjects', requireAuth, requireRole('superadmin'), async (req, res) => {
  const { name, code, icon } = req.body;
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Subject name is required' });
  }
  if (!code || typeof code !== 'string' || !code.trim()) {
    return res.status(400).json({ error: 'Subject code is required' });
  }

  const trimmedName = name.trim();
  const trimmedCode = code.trim().toUpperCase();

  if (isPostgresMode()) {
    try {
      const created = await runtimeStorage.getRepositories().academicStructure.createSubject({
        id: `sub-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        name: trimmedName,
        code: trimmedCode,
        icon: (icon && typeof icon === 'string' ? icon.trim() : 'BookOpen'),
      });
      return res.status(201).json({ message: `Subject "${trimmedName}" (${trimmedCode}) created successfully!`, subject: created });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }

  // Prevent duplicate subject code (e.g. SCI-101)
  const existingCode = subjects.find((s) => s.code.toUpperCase() === trimmedCode);
  if (existingCode) {
    return res.status(409).json({ error: `Subject code "${trimmedCode}" is already assigned to "${existingCode.name}".` });
  }

  // Prevent duplicate subject name (case-insensitive)
  const existingName = subjects.find((s) => s.name.toLowerCase() === trimmedName.toLowerCase());
  if (existingName) {
    return res.status(409).json({ error: `A subject named "${trimmedName}" already exists with code ${existingName.code}.` });
  }

  const newSub = {
    id: `sub-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    name: trimmedName,
    code: trimmedCode,
    icon: (icon && typeof icon === 'string' ? icon.trim() : 'BookOpen'),
  };
  subjects.push(newSub);
  res.status(201).json({ message: `Subject "${trimmedName}" (${trimmedCode}) created successfully!`, subject: newSub });
});

// Safe deletion check for Subject
app.delete('/api/admin/subjects/:id', requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const repos = runtimeStorage.getRepositories();
      const targetSub = await repos.academicStructure.getSubjectById(id);
      if (!targetSub) return res.status(404).json({ error: 'Subject not found' });
      const [examsRes, qbRes] = await Promise.all([
        repos.exams.listExams({ subjectId: id }, { page: 1, limit: 1 }),
        repos.questionBank.listQuestions({ subjectId: id }, { page: 1, limit: 1 }),
      ]);
      if (examsRes.total > 0 || qbRes.total > 0) {
        return res.status(400).json({
          error: `Cannot delete Subject "${targetSub.name}": It has active dependencies (${examsRes.total} exams, ${qbRes.total} questions).`,
        });
      }
      await repos.academicStructure.deleteSubject(id);
      return res.json({ message: `Subject "${targetSub.name}" removed successfully.`, deletedId: id });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const subIndex = subjects.findIndex((s) => s.id === id);
  if (subIndex === -1) return res.status(404).json({ error: 'Subject not found' });

  const targetSub = subjects[subIndex];
  const dependentExams = exams.filter((e) => e.subjectId === id || (e.subject && e.subject.toLowerCase() === targetSub.name.toLowerCase()));
  const dependentQuestions = questionBank.filter((q) => q.subjectId === id || (q.subject && q.subject.toLowerCase() === targetSub.name.toLowerCase()));
  const dependentTeachers = users.filter((u) => u.role === 'teacher' && Array.isArray(u.assignedSubjects) && u.assignedSubjects.some((a: any) => a.subjectId === id));

  if (dependentExams.length > 0 || dependentQuestions.length > 0 || dependentTeachers.length > 0) {
    return res.status(400).json({
      error: `Cannot delete Subject "${targetSub.name}": It has active dependencies (${dependentExams.length} exams, ${dependentQuestions.length} questions, ${dependentTeachers.length} teacher assignments).`,
    });
  }

  subjects.splice(subIndex, 1);
  // Also clean up any classSubjects mapping
  classSubjects = classSubjects.filter((cs) => cs.subjectId !== id);
  res.json({ message: `Subject "${targetSub.name}" removed successfully.`, deletedId: id });
});

app.post('/api/admin/teachers/assign', requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { teacherId, assignments } = req.body;
      if (!teacherId) return res.status(400).json({ error: 'Teacher ID is required' });
      const repos = runtimeStorage.getRepositories();
      const teacher = await repos.userAuth.findById(teacherId);
      if (!teacher || teacher.role !== 'teacher') {
        return res.status(404).json({ error: 'Teacher not found or is not a faculty member' });
      }
      if (!Array.isArray(assignments)) {
        return res.status(400).json({ error: 'Assignments must be provided as an array' });
      }
      const [pgClasses, pgDivisions, pgSubjects] = await Promise.all([
        repos.academicStructure.listClasses(false),
        repos.academicStructure.listDivisions(undefined, false),
        repos.academicStructure.listSubjects(),
      ]);
      const validatedAssignments: Array<{ teacherId: string; classId: string; divisionId: string; subjectId: string }> = [];
      const seenKeys = new Set<string>();
      for (const item of assignments) {
        if (!item.classId || !item.divisionId || !item.subjectId) {
          return res.status(400).json({ error: 'Each assignment requires a valid class, division, and subject' });
        }
        const c = pgClasses.find((cls) => cls.id === item.classId && !cls.archived);
        if (!c) return res.status(400).json({ error: `Invalid class specified in assignment (ID: ${item.classId})` });
        if (item.divisionId !== 'all') {
          const d = pgDivisions.find((div) => div.id === item.divisionId && div.classId === item.classId && !div.archived);
          if (!d) return res.status(400).json({ error: `Division does not exist or does not belong to ${c.name}` });
        }
        const s = pgSubjects.find((subj) => subj.id === item.subjectId);
        if (!s) return res.status(400).json({ error: `Invalid subject specified in assignment (ID: ${item.subjectId})` });
        const key = `${item.classId}|${item.divisionId}|${item.subjectId}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          validatedAssignments.push({
            teacherId,
            classId: item.classId,
            divisionId: item.divisionId,
            subjectId: item.subjectId,
          });
        }
      }
      await repos.userAuth.replaceTeacherAssignments(teacherId, validatedAssignments);
      const hydrated = await hydratePgUserForAuth(teacher);
      return res.json({
        message: `Teacher assignments updated for ${teacher.name} (${validatedAssignments.length} active allocation(s)).`,
        teacher: hydrated,
        assignmentsCount: validatedAssignments.length,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { teacherId, assignments } = req.body;
  if (!teacherId) return res.status(400).json({ error: 'Teacher ID is required' });

  const teacher = users.find((u) => u.id === teacherId && u.role === 'teacher');
  if (!teacher) return res.status(404).json({ error: 'Teacher not found or is not a faculty member' });

  if (!Array.isArray(assignments)) {
    return res.status(400).json({ error: 'Assignments must be provided as an array' });
  }

  // Validate each assignment against valid, existing classes, divisions, and subjects
  const validatedAssignments: any[] = [];
  const seenKeys = new Set<string>();

  for (const item of assignments) {
    if (!item.classId || !item.divisionId || !item.subjectId) {
      return res.status(400).json({ error: 'Each assignment requires a valid class, division, and subject' });
    }

    const c = classes.find((cls) => cls.id === item.classId && !cls.archived);
    if (!c) {
      return res.status(400).json({ error: `Invalid class specified in assignment (ID: ${item.classId})` });
    }

    const d = divisions.find((div) => div.id === item.divisionId && div.classId === item.classId && !div.archived);
    if (!d) {
      return res.status(400).json({ error: `Division does not exist or does not belong to ${c.name}` });
    }

    const s = subjects.find((subj) => subj.id === item.subjectId);
    if (!s) {
      return res.status(400).json({ error: `Invalid subject specified in assignment (ID: ${item.subjectId})` });
    }

    const key = `${item.classId}|${item.divisionId}|${item.subjectId}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      validatedAssignments.push({
        classId: item.classId,
        divisionId: item.divisionId,
        subjectId: item.subjectId,
      });
    }
  }

  teacher.assignedSubjects = validatedAssignments;
  await persistNotification({
    title: 'Class & Subject Assignments Updated',
    message: `Admin updated your assigned classes and subjects (${validatedAssignments.length} active allocation(s)).`,
    category: 'admin',
    targetRole: 'teacher',
    targetUserId: teacher.id,
    linkTab: 'exams',
    linkId: teacher.id,
    metadata: { userId: teacher.id, eventType: 'faculty_assignment_changed', count: validatedAssignments.length },
    eventKey: `faculty_assign:${teacher.id}:${Date.now()}`,
  });
  res.json({
    message: `Teacher assignments updated for ${teacher.name} (${validatedAssignments.length} active allocation(s)).`,
    teacher: publicUser(teacher),
    assignmentsCount: validatedAssignments.length,
  });
});

app.get('/api/admin/stats', requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const [studentsRes, teachersRes, parentsRes, pgClasses, examsRes, subsRes] = await Promise.all([
        repos.userAuth.listUsers({ role: 'student' }, { page: 1, limit: 1 }),
        repos.userAuth.listUsers({ role: 'teacher' }, { page: 1, limit: 1 }),
        repos.userAuth.listUsers({ role: 'parent' }, { page: 1, limit: 1 }),
        repos.academicStructure.listClasses(true),
        repos.exams.listExams({}, { page: 1, limit: 1000 }),
        repos.attemptsAndSubmissions.listSubmissions({}, { page: 1, limit: 5000 }),
      ]);
      const now = new Date();
      const activeExams = examsRes.items.filter((e) => e.status === 'published' && new Date(e.endTime) > now).length;
      const activeSubs = subsRes.items.filter((s) => !s.rescheduled && !s.deleted);
      const totalSubmissions = activeSubs.length;
      const avgPassRate = totalSubmissions > 0
        ? Math.round((activeSubs.filter((s) => s.passed).length / totalSubmissions) * 100)
        : 100;
      const flaggedCheatersCount = activeSubs.filter((s) => s.cheatingFlagged).length;
      return res.json({
        totalStudents: studentsRes.total,
        totalTeachers: teachersRes.total,
        totalParents: parentsRes.total,
        totalClasses: pgClasses.length,
        totalExams: examsRes.total,
        activeExams,
        totalSubmissions,
        avgPassRate,
        flaggedCheatersCount,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const totalStudents = users.filter((u) => u.role === 'student').length;
  const totalTeachers = users.filter((u) => u.role === 'teacher').length;
  const totalParents = users.filter((u) => u.role === 'parent').length;
  const totalClasses = classes.length;
  const totalExams = exams.length;
  const activeExams = exams.filter((e) => e.status === 'published' && new Date(e.endTime) > new Date()).length;
  const activeSubs = getActiveSubmissions();
  const totalSubmissions = activeSubs.length;
  const avgPassRate = totalSubmissions > 0
    ? Math.round((activeSubs.filter((s) => s.passed).length / totalSubmissions) * 100)
    : 100;
  const flaggedCheatersCount = activeSubs.filter((s) => s.cheatingFlagged).length;

  res.json({
    totalStudents,
    totalTeachers,
    totalParents,
    totalClasses,
    totalExams,
    activeExams,
    totalSubmissions,
    avgPassRate,
    flaggedCheatersCount,
  });
});

// Teacher Workflow: Exams & Question Bank
app.get('/api/teacher/exams', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const filters: any = {};
      if (req.user.role === 'teacher') filters.teacherId = req.user.id;
      const page = Math.max(1, Number(req.query.page || 1) || 1);
      const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50) || 50));
      const result = await runtimeStorage.getRepositories().exams.listExams(filters, { page, limit });
      const hydratedExams = await hydratePgExams(result.items);
      return res.json({
        exams: hydratedExams,
        pagination: { page: result.page, limit: result.limit, total: result.total, totalPages: result.totalPages },
        total: result.total,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  let list = exams;
  if (req.user.role === 'teacher') {
    list = exams.filter((e) => e.teacherId === req.user.id);
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ exams: items, pagination, total: pagination.total });
});

app.post(['/api/teacher/exams', '/api/exams'], requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  const {
    title,
    description,
    subjectId: rawSubjectId,
    classId: rawClassId,
    targetClassId,
    divisionId: rawDivId,
    targetDivisionId,
    status,
    startTime,
    endTime,
    durationMinutes,
    passingScore,
    questions,
    chapterNumber,
    chapterName,
    allowedAttempts,
    aiGenerated,
  } = req.body;

  if (questions !== undefined && !Array.isArray(questions)) {
    return res.status(400).json({ error: 'questions must be an array.' });
  }

  const resolvedClassId = rawClassId !== undefined ? rawClassId : targetClassId;
  const resolvedDivisionId = rawDivId !== undefined ? rawDivId : targetDivisionId;

  if (isPostgresMode()) {
    try {
      const examId = `exam-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
      const startIso = startTime || new Date().toISOString();
      const dur = Number(durationMinutes ?? 30);
      const endIso = endTime || new Date(Date.now() + Math.max((Number.isFinite(dur) ? dur : 30) + 120, 120) * 60 * 1000).toISOString();
      const rawDiv = resolvedDivisionId !== undefined && resolvedDivisionId !== null ? String(resolvedDivisionId).trim() : 'all';
      const isAll = !rawDiv || rawDiv.toLowerCase() === 'all';
      const qList = Array.isArray(questions) ? questions.map((q: any, idx: number) => ({
        ...q,
        id: q.id || `eq-${Date.now()}-${idx}`,
        examId,
        position: q.position !== undefined ? q.position : idx,
      })) : [];
      const actor = req.user.role === 'teacher' ? { id: req.user.id, role: 'teacher' as const } : { id: req.user.id, role: 'superadmin' as const };
      const created = await runtimeStorage.getRepositories().exams.createExamWithQuestions(
        {
          id: examId,
          title,
          description: description || '',
          subjectId: rawSubjectId,
          classId: resolvedClassId,
          divisionId: isAll ? null : rawDiv,
          isAllDivisions: isAll,
          teacherId: req.user.id,
          status: status || 'draft',
          startTime: startIso,
          endTime: endIso,
          durationMinutes: dur,
          passingScore: passingScore !== undefined ? Number(passingScore) : 40,
          totalMarks: 0,
          questions: qList,
          createdAt: new Date().toISOString(),
        },
        undefined,
        actor
      );
      await ensurePhase8Schema();
      await pool.query(
        `UPDATE exams
         SET chapter_number = $1, chapter_name = $2, allowed_attempts = $3, ai_generated = $4
         WHERE id = $5`,
        [
          chapterNumber ? String(chapterNumber).trim() : null,
          chapterName ? String(chapterName).trim() : null,
          Math.max(1, Number(allowedAttempts ?? 1) || 1),
          Boolean(aiGenerated),
          examId,
        ]
      ).catch(() => undefined);
      examChapterMetaStore[examId] = {
        chapterNumber: chapterNumber ? String(chapterNumber).trim() : undefined,
        chapterName: chapterName ? String(chapterName).trim() : undefined,
        allowedAttempts: Math.max(1, Number(allowedAttempts ?? 1) || 1),
        aiGenerated: Boolean(aiGenerated),
      };
      await recordPlatformAudit({
        actorId: req.user?.id,
        actorRole: req.user?.role,
        action: (status || 'draft') === 'published' ? 'exam_published' : 'exam_created_draft',
        targetType: 'exam',
        targetId: examId,
        details: { title, chapterNumber: chapterNumber || null, chapterName: chapterName || null, status: status || 'draft' },
      });
      if ((created?.status || status) === 'published') {
        await notifyExamLifecycleEvent(created, 'published');
      }
      return res.status(201).json({
        message: 'Exam created successfully',
        exam: {
          ...created,
          ...examChapterMetaStore[examId],
        },
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }

  const validated = validateAndNormalizeExamConfig({
    title,
    classId: resolvedClassId,
    divisionId: resolvedDivisionId,
    subjectId: rawSubjectId,
    startTime,
    endTime,
    durationMinutes,
    passingScore,
    status,
    user: req.user,
    defaultDuration: 30,
  });

  if (!('ok' in validated)) {
    return res.status(validated.errorStatus).json({ error: validated.error });
  }

  const normalizedQ = normalizeAndValidateExamQuestionsList(questions || [], 10);
  if (!('ok' in normalizedQ && normalizedQ.ok)) {
    return res.status(400).json({ error: (normalizedQ as { ok: false; error: string }).error });
  }
  const questionList = normalizedQ.questions;
  const totalMarks = computeQuestionsTotalMarks(questionList, 10);

  const newExam = {
    id: `exam-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
    title: validated.examTitle,
    description: description || '',
    subjectId: validated.subjectId,
    subjectName: validated.subj.name || 'General Subject',
    classId: validated.classId,
    targetClassId: validated.classId,
    className: validated.cls.name || 'Standard 10',
    divisionId: validated.divisionId,
    targetDivisionId: validated.divisionId,
    divisionName: validated.div?.name || (validated.divisionId === 'all' ? 'All Divisions' : 'Division A'),
    teacherId: req.user.id,
    teacherName: req.user.name,
    status: validated.status,
    startTime: validated.startTime,
    endTime: validated.endTime,
    durationMinutes: validated.durationMinutes,
    passingScore: validated.passingScore,
    totalMarks,
    questionCount: questionList.length,
    questions: questionList,
    createdAt: new Date().toISOString(),
  };

  exams.unshift(newExam);
  if (newExam.status === 'published') {
    await notifyExamLifecycleEvent(newExam, 'published');
  }
  saveStateToDisk();
  res.status(201).json({ message: 'Exam created successfully', exam: newExam });
});

app.put('/api/teacher/exams/:id', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const repos = runtimeStorage.getRepositories();
      const current = await repos.exams.findById(id);
      if (!current) return res.status(404).json({ error: 'Exam not found' });
      if (req.user.role === 'teacher' && current.teacherId !== req.user.id) {
        return res.status(403).json({ error: 'You can only modify exams authored by you.' });
      }
      if (
        (req.body.id !== undefined && req.body.id !== current.id) ||
        (req.user.role === 'teacher' && req.body.teacherId !== undefined && req.body.teacherId !== current.teacherId)
      ) {
        return res.status(403).json({ error: 'Exam identifier and authorship fields cannot be reassigned.' });
      }
      if (req.body.questions !== undefined && !Array.isArray(req.body.questions)) {
        return res.status(400).json({ error: 'questions must be an array.' });
      }
      const nextClassId = req.body.classId !== undefined ? req.body.classId : (req.body.targetClassId !== undefined ? req.body.targetClassId : current.classId);
      const nextDivId = req.body.divisionId !== undefined ? req.body.divisionId : (req.body.targetDivisionId !== undefined ? req.body.targetDivisionId : (current.isAllDivisions ? 'all' : (current.divisionId || 'all')));
      const nextSubjectId = req.body.subjectId !== undefined ? req.body.subjectId : current.subjectId;
      const nextTitle = req.body.title !== undefined ? String(req.body.title).trim() : current.title;
      const nextStatus = req.body.status !== undefined ? req.body.status : current.status;
      const nextStart = req.body.startTime !== undefined ? req.body.startTime : current.startTime;
      const nextEnd = req.body.endTime !== undefined ? req.body.endTime : current.endTime;
      const nextDuration = Number(req.body.durationMinutes !== undefined ? req.body.durationMinutes : current.durationMinutes) || 30;
      const nextPassing = Number(req.body.passingScore !== undefined ? req.body.passingScore : current.passingScore);
      if (!nextTitle) return res.status(400).json({ error: 'Exam title is required.' });
      if (new Date(nextEnd) <= new Date(nextStart)) {
        return res.status(400).json({ error: 'End time must be after start time.' });
      }
      if (req.user.role === 'teacher' && !canTeacherAccessClass(req.user, nextClassId)) {
        return res.status(403).json({ error: 'You are not authorized to assign exams to this class.' });
      }
      const normalizedQ = Array.isArray(req.body.questions)
        ? normalizeAndValidateExamQuestionsList(req.body.questions, 10)
        : { ok: true as const, questions: current.questions };
      if (!('ok' in normalizedQ && normalizedQ.ok)) {
        return res.status(400).json({ error: (normalizedQ as { ok: false; error: string }).error });
      }
      const totalMarks = computeQuestionsTotalMarks(normalizedQ.questions, 10);
      const updated = await repos.exams.updateExamWithQuestions(
        id,
        {
          ...current,
          title: nextTitle,
          description: req.body.description !== undefined ? String(req.body.description) : current.description,
          classId: nextClassId,
          divisionId: nextDivId === 'all' ? null : nextDivId,
          isAllDivisions: nextDivId === 'all',
          subjectId: nextSubjectId,
          status: nextStatus,
          startTime: new Date(nextStart).toISOString(),
          endTime: new Date(nextEnd).toISOString(),
          durationMinutes: nextDuration,
          passingScore: Number.isFinite(nextPassing) ? nextPassing : 40,
          totalMarks,
          questions: normalizedQ.questions as any,
        },
        Array.isArray(req.body.questions),
        undefined,
        { id: req.user.id, role: req.user.role as 'teacher' | 'superadmin' }
      );
      if (updated) {
        const wasPublished = current.status === 'published';
        const isNowPublished = updated.status === 'published';
        const scheduleChanged =
          current.startTime !== updated.startTime ||
          current.endTime !== updated.endTime ||
          Number(current.durationMinutes) !== Number(updated.durationMinutes);
        if (updated.status === 'cancelled' && current.status !== 'cancelled') {
          await notifyExamLifecycleEvent(updated, 'cancelled');
        } else if (!wasPublished && isNowPublished) {
          await notifyExamLifecycleEvent(updated, 'published');
        } else if (isNowPublished && scheduleChanged) {
          await notifyExamLifecycleEvent(updated, 'schedule_changed');
        }
      }
      return res.json({ message: 'Exam updated successfully', exam: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const index = exams.findIndex((e) => e.id === id);
  if (index === -1) return res.status(404).json({ error: 'Exam not found' });

  const current = exams[index];
  if (req.user.role === 'teacher' && current.teacherId !== req.user.id) {
    return res.status(403).json({ error: 'You can only modify exams authored by you.' });
  }

  // Reject explicit tampering with protected identity/authorship metadata
  if (
    (req.body.id !== undefined && req.body.id !== current.id) ||
    (req.user.role === 'teacher' && req.body.teacherId !== undefined && req.body.teacherId !== current.teacherId)
  ) {
    return res.status(403).json({ error: 'Exam identifier and authorship fields cannot be reassigned.' });
  }

  if (req.body.questions !== undefined && !Array.isArray(req.body.questions)) {
    return res.status(400).json({ error: 'questions must be an array.' });
  }

  const nextClassId =
    req.body.classId !== undefined
      ? req.body.classId
      : req.body.targetClassId !== undefined
        ? req.body.targetClassId
        : (current.classId || current.targetClassId);

  const nextDivisionId =
    req.body.divisionId !== undefined
      ? req.body.divisionId
      : req.body.targetDivisionId !== undefined
        ? req.body.targetDivisionId
        : (current.divisionId || current.targetDivisionId || 'all');

  const nextSubjectId = req.body.subjectId !== undefined ? req.body.subjectId : current.subjectId;
  const nextTitle = req.body.title !== undefined ? req.body.title : current.title;
  const nextStatus = req.body.status !== undefined ? req.body.status : current.status;
  const nextStart = req.body.startTime !== undefined ? req.body.startTime : current.startTime;
  const nextEnd = req.body.endTime !== undefined ? req.body.endTime : current.endTime;
  const nextDuration = req.body.durationMinutes !== undefined ? req.body.durationMinutes : current.durationMinutes;
  const nextPassing = req.body.passingScore !== undefined ? req.body.passingScore : current.passingScore;

  const validated = validateAndNormalizeExamConfig({
    title: nextTitle,
    classId: nextClassId,
    divisionId: nextDivisionId,
    subjectId: nextSubjectId,
    startTime: nextStart,
    endTime: nextEnd,
    durationMinutes: nextDuration,
    passingScore: nextPassing,
    status: nextStatus,
    user: req.user,
    defaultDuration: 30,
  });

  if (!('ok' in validated)) {
    return res.status(validated.errorStatus).json({ error: validated.error });
  }

  const normalizedQ = Array.isArray(req.body.questions)
    ? normalizeAndValidateExamQuestionsList(req.body.questions, 10)
    : ({ ok: true as const, questions: Array.isArray(current.questions) ? current.questions.map((q: any) => ({ ...q, points: getQuestionPoints(q, 10), marks: getQuestionPoints(q, 10) })) : [] });
  if (!('ok' in normalizedQ && normalizedQ.ok)) {
    return res.status(400).json({ error: (normalizedQ as { ok: false; error: string }).error });
  }
  const updatedQuestions = normalizedQ.questions;
  const totalMarks = computeQuestionsTotalMarks(updatedQuestions, 10);

  const updatedExam = {
    ...current,
    title: validated.examTitle,
    ...(req.body.description !== undefined && { description: String(req.body.description) }),
    subjectId: validated.subjectId,
    subjectName: validated.subj.name || current.subjectName,
    classId: validated.classId,
    targetClassId: validated.classId,
    className: validated.cls.name || current.className,
    divisionId: validated.divisionId,
    targetDivisionId: validated.divisionId,
    divisionName: validated.div?.name || (validated.divisionId === 'all' ? 'All Divisions' : current.divisionName),
    status: validated.status,
    startTime: validated.startTime,
    endTime: validated.endTime,
    durationMinutes: validated.durationMinutes,
    passingScore: validated.passingScore,
    questions: updatedQuestions,
    questionCount: updatedQuestions.length,
    totalMarks,
    // Protected fields are immutable
    id: current.id,
    teacherId: current.teacherId,
    teacherName: current.teacherName,
    createdAt: current.createdAt,
  };

  exams[index] = updatedExam;
  const wasPublished = current.status === 'published';
  const isNowPublished = updatedExam.status === 'published';
  const scheduleChanged =
    current.startTime !== updatedExam.startTime ||
    current.endTime !== updatedExam.endTime ||
    Number(current.durationMinutes) !== Number(updatedExam.durationMinutes);
  if (updatedExam.status === 'cancelled' && current.status !== 'cancelled') {
    await notifyExamLifecycleEvent(updatedExam, 'cancelled');
  } else if (!wasPublished && isNowPublished) {
    await notifyExamLifecycleEvent(updatedExam, 'published');
  } else if (isNowPublished && scheduleChanged) {
    await notifyExamLifecycleEvent(updatedExam, 'schedule_changed');
  }
  saveStateToDisk();
  res.json({ message: 'Exam updated successfully', exam: updatedExam });
});

app.delete('/api/teacher/exams/:id', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  const { id } = req.params;
  if (isPostgresMode()) {
    try {
      const actor = req.user.role === 'teacher' ? { id: req.user.id, role: 'teacher' as const } : { id: req.user.id, role: 'superadmin' as const };
      const existingExam = await runtimeStorage.getRepositories().exams.findById(id).catch(() => null);
      const deleted = await runtimeStorage.getRepositories().exams.deleteExam(id, undefined, actor);
      if (!deleted) return res.status(404).json({ error: 'Exam not found' });
      if (existingExam && existingExam.status === 'published') {
        await notifyExamLifecycleEvent(existingExam, 'deleted');
      }
      return res.json({ message: 'Exam, active attempts/submissions, and linked storage assets cleaned up' });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });

  const examClassId = exam.classId || exam.targetClassId || '';
  if (req.user.role === 'teacher') {
    if (exam.teacherId !== req.user.id || !canTeacherAccessClass(req.user, examClassId)) {
      return res.status(403).json({ error: 'You can only delete exams authored by you within your assigned classes.' });
    }
  }

  const nowIso = new Date().toISOString();

  // Archive submissions and reverse bonus points once before removing active exam submissions
  const relatedSubmissions = submissions.filter((s) => s.examId === id);
  relatedSubmissions.forEach((subm) => {
    reverseSubmissionBonusPointsOnce(subm);
    if (!subm.deletedAuditRecorded) {
      subm.deletedAuditRecorded = true;
      submissionAudits.unshift({
        ...subm,
        deleted: true,
        deletedAt: nowIso,
        deletedBy: req.user.id,
        archivedReason: 'exam_deleted',
        bonusPointsReversed: true,
      });
    }
  });
  submissions = submissions.filter((s) => s.examId !== id);
  examAttempts = examAttempts.filter((a) => a.examId !== id);

  cheatingAudits.forEach((c) => {
    if (c && c.examId === id && !c.superseded) {
      c.superseded = true;
      c.examDeleted = true;
      c.supersededAt = nowIso;
    }
  });

  // Storage Integrations: When a teacher deletes an exam, trigger deletion of linked image files in Storage
  if (exam.questions && Array.isArray(exam.questions)) {
    exam.questions.forEach((q: any) => {
      if (q.imageUrl) {
        deleteStorageFileIfLocal(q.imageUrl);
      }
    });
  }

  if (exam.status === 'published') {
    notifyExamLifecycleEvent(exam, 'deleted');
  }
  exams = exams.filter((e) => e.id !== id);
  saveStateToDisk();
  res.json({ message: 'Exam, active attempts/submissions, and linked storage assets cleaned up' });
});

app.post('/api/teacher/exams/:id/publish', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  const { id } = req.params;
  if (isPostgresMode()) {
    try {
      const actor = req.user.role === 'teacher' ? { id: req.user.id, role: 'teacher' as const } : { id: req.user.id, role: 'superadmin' as const };
      const prevExam = await runtimeStorage.getRepositories().exams.findById(id).catch(() => null);
      const updated = await runtimeStorage.getRepositories().exams.updateExamStatus(id, 'published', undefined, actor);
      if (!updated) return res.status(404).json({ error: 'Exam not found' });
      if (!prevExam || prevExam.status !== 'published') {
        await notifyExamLifecycleEvent(updated, 'published');
      }
      return res.json({ message: 'Exam published to students', exam: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });

  if (req.user.role === 'teacher' && exam.teacherId !== req.user.id) {
    return res.status(403).json({ error: 'You can only publish exams authored by you.' });
  }

  const wasAlreadyPublished = exam.status === 'published';
  exam.status = 'published';
  if (!wasAlreadyPublished) {
    notifyExamLifecycleEvent(exam, 'published');
  }
  saveStateToDisk();
  res.json({ message: 'Exam published to students', exam });
});

// Question Bank (Organized Class-wise & Chapter-wise)
app.get('/api/teacher/question-bank', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  const { classId, chapterName, subjectId, type } = req.query;
  if (isPostgresMode()) {
    try {
      if (classId && req.user.role === 'teacher' && !canTeacherAccessClass(req.user, String(classId))) {
        return res.status(403).json({ error: 'You are not authorized to access questions for this class.' });
      }
      const result = await runtimeStorage.getRepositories().questionBank.listQuestions(
        {
          classId: classId ? String(classId) : undefined,
          chapterName: chapterName ? String(chapterName) : undefined,
          subjectId: subjectId ? String(subjectId) : undefined,
          teacherId: req.user.role === 'teacher' ? req.user.id : undefined,
          type: type ? String(type) : undefined,
        },
        {
          page: Math.max(1, Number(req.query.page || 1) || 1),
          limit: Math.min(200, Math.max(1, Number(req.query.limit || 50) || 50)),
        }
      );
      return res.json({
        questions: result.items,
        pagination: { page: result.page, limit: result.limit, total: result.total, totalPages: result.totalPages },
        total: result.total,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  let list = questionBank;
  if (req.user.role === 'teacher') {
    list = list.filter((q) => canTeacherAccessClass(req.user, q.classId) && (!q.teacherId || q.teacherId === req.user.id));
  }
  if (classId) {
    if (req.user.role === 'teacher' && !canTeacherAccessClass(req.user, String(classId))) {
      return res.status(403).json({ error: 'You are not authorized to access questions for this class.' });
    }
    list = list.filter((q) => q.classId === classId);
  }
  if (chapterName) {
    list = list.filter((q) => q.chapterName === chapterName);
  }
  if (subjectId) {
    list = list.filter((q) => q.subjectId === subjectId);
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ questions: items, pagination, total: pagination.total });
});

app.post('/api/teacher/question-bank', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  const { text, type, options, correctAnswer, explanation, points, marks, tolerance, imageUrl, subjectId, classId, chapterName } = req.body;

  const targetClassId = (classId || 'cls-10').toString().trim();
  const teacherDefaultSubject =
    req.user.role === 'teacher' && Array.isArray(req.user.assignedSubjects)
      ? req.user.assignedSubjects.find((as: any) => as.classId === targetClassId)?.subjectId
      : undefined;
  const targetSubjectId = (subjectId || teacherDefaultSubject || 'sub-phy').toString().trim();

  if (isPostgresMode()) {
    try {
      const actor = req.user.role === 'teacher' ? { id: req.user.id, role: 'teacher' as const } : { id: req.user.id, role: 'superadmin' as const };
      const created = await runtimeStorage.getRepositories().questionBank.createQuestion(
        {
          id: `qb-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
          text,
          type,
          options,
          correctAnswer,
          explanation,
          points: points !== undefined ? points : marks,
          tolerance,
          imageUrl,
          subjectId: targetSubjectId,
          classId: targetClassId,
          chapterName: (typeof chapterName === 'string' && chapterName.trim()) ? chapterName.trim() : 'General Chapter',
          difficulty: 'medium',
          teacherId: req.user.id,
          createdAt: new Date().toISOString(),
        } as any,
        undefined,
        actor
      );
      return res.status(201).json({ message: 'Question saved to centralized bank', question: created });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }

  const cls = classes.find((c) => c.id === targetClassId && !c.archived);
  if (!cls) {
    return res.status(400).json({ error: `Invalid or nonexistent class "${targetClassId}".` });
  }
  const subj = subjects.find((s) => s.id === targetSubjectId);
  if (!subj) {
    return res.status(400).json({ error: `Invalid or nonexistent subject "${targetSubjectId}".` });
  }
  const classSubjMappings = (classSubjects || []).filter((cs) => cs.classId === targetClassId);
  if (classSubjMappings.length > 0 && !classSubjMappings.some((cs) => cs.subjectId === targetSubjectId)) {
    return res.status(400).json({ error: `Subject "${targetSubjectId}" is not offered for class "${cls.name}".` });
  }

  if (req.user.role === 'teacher') {
    if (!canTeacherAccessClass(req.user, targetClassId)) {
      return res.status(403).json({ error: 'You are only authorized to create questions for classes assigned to your faculty profile.' });
    }
    if (!canTeacherAccessSubject(req.user, targetClassId, targetSubjectId)) {
      return res.status(403).json({ error: 'You are not authorized to create questions for subjects outside your faculty profile.' });
    }
  }

  const normalizedRes = validateAndNormalizeQuestionInput(
    { text, type, options, correctAnswer, explanation, points, marks, tolerance, imageUrl },
    { defaultPoints: 10 }
  );
  if ('error' in normalizedRes) {
    return res.status(400).json({ error: normalizedRes.error });
  }

  const newQ = {
    ...normalizedRes.question,
    id: `qb-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    subjectId: targetSubjectId,
    classId: targetClassId,
    chapterName: (typeof chapterName === 'string' && chapterName.trim()) ? chapterName.trim() : 'General Chapter',
    teacherId: req.user.id,
    inQuestionBank: true,
    createdAt: new Date().toISOString(),
  };

  questionBank.unshift(newQ);
  saveStateToDisk();
  res.status(201).json({ message: 'Question saved to centralized bank', question: newQ });
});

app.put('/api/teacher/question-bank/:id', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const repos = runtimeStorage.getRepositories();
      const current = await repos.questionBank.findById(id);
      if (!current) {
        return res.status(404).json({ error: 'Question not found in repository' });
      }
      if (
        (req.body.id !== undefined && req.body.id !== current.id) ||
        (req.body.teacherId !== undefined && req.body.teacherId !== current.teacherId)
      ) {
        return res.status(403).json({ error: 'Question identifier and authorship fields cannot be reassigned.' });
      }
      if (req.user.role === 'teacher') {
        if (!canTeacherAccessClass(req.user, current.classId) || (current.teacherId && current.teacherId !== req.user.id)) {
          return res.status(403).json({ error: 'Unauthorized: you can only edit your own questions within your assigned classes.' });
        }
      }
      const nextClassId = req.body.classId !== undefined ? String(req.body.classId).trim() : current.classId;
      const nextSubjectId = req.body.subjectId !== undefined ? String(req.body.subjectId).trim() : current.subjectId;
      if (req.user.role === 'teacher') {
        if (!canTeacherAccessClass(req.user, nextClassId) || !canTeacherAccessSubject(req.user, nextClassId, nextSubjectId)) {
          return res.status(403).json({ error: 'You are not authorized to assign questions to classes or subjects outside your faculty profile.' });
        }
      }
      const candidateInput = {
        text: req.body.text !== undefined ? req.body.text : current.text,
        type: req.body.type !== undefined ? req.body.type : current.type,
        options: req.body.options !== undefined ? req.body.options : current.options,
        correctAnswer: req.body.correctAnswer !== undefined ? req.body.correctAnswer : current.correctAnswer,
        explanation: req.body.explanation !== undefined ? req.body.explanation : current.explanation,
        points: req.body.points !== undefined ? req.body.points : (req.body.marks !== undefined ? req.body.marks : current.points),
        marks: req.body.marks !== undefined ? req.body.marks : current.points,
        tolerance: req.body.tolerance !== undefined ? req.body.tolerance : current.tolerance,
        imageUrl: req.body.imageUrl !== undefined ? req.body.imageUrl : current.imageUrl,
      };
      const normalizedRes = validateAndNormalizeQuestionInput(candidateInput, { defaultPoints: 10 });
      if ('error' in normalizedRes) {
        return res.status(400).json({ error: normalizedRes.error });
      }
      const nextChapterName =
        req.body.chapterName !== undefined
          ? (typeof req.body.chapterName === 'string' && req.body.chapterName.trim() ? req.body.chapterName.trim() : 'General Chapter')
          : current.chapterName;
      const updated = await repos.questionBank.updateQuestion(
        id,
        {
          ...normalizedRes.question,
          classId: nextClassId,
          subjectId: nextSubjectId,
          chapterName: nextChapterName,
        } as any,
        undefined,
        { id: req.user.id, role: req.user.role as 'teacher' | 'superadmin' }
      );
      return res.json({ message: 'Question updated in centralized repository', question: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const idx = questionBank.findIndex((q) => q.id === id);
  if (idx === -1) {
    return res.status(404).json({ error: 'Question not found in repository' });
  }

  const current = questionBank[idx];

  // Immutable identity / ownership fields cannot be overwritten
  if (
    (req.body.id !== undefined && req.body.id !== current.id) ||
    (req.body.teacherId !== undefined && req.body.teacherId !== current.teacherId)
  ) {
    return res.status(403).json({ error: 'Question identifier and authorship fields cannot be reassigned.' });
  }

  // Ownership & class authorization BEFORE mutation
  if (req.user.role === 'teacher') {
    if (
      !canTeacherAccessClass(req.user, current.classId) ||
      (current.teacherId && current.teacherId !== req.user.id)
    ) {
      return res.status(403).json({ error: 'Unauthorized: you can only edit your own questions within your assigned classes.' });
    }
  }

  const nextClassId =
    req.body.classId !== undefined ? String(req.body.classId).trim() : String(current.classId || '').trim();
  const nextSubjectId =
    req.body.subjectId !== undefined ? String(req.body.subjectId).trim() : String(current.subjectId || '').trim();

  const cls = classes.find((c) => c.id === nextClassId && !c.archived);
  if (!cls) {
    return res.status(400).json({ error: `Invalid or nonexistent class "${nextClassId}".` });
  }
  const subj = subjects.find((s) => s.id === nextSubjectId);
  if (!subj) {
    return res.status(400).json({ error: `Invalid or nonexistent subject "${nextSubjectId}".` });
  }
  const classSubjMappings = (classSubjects || []).filter((cs) => cs.classId === nextClassId);
  if (classSubjMappings.length > 0 && !classSubjMappings.some((cs) => cs.subjectId === nextSubjectId)) {
    return res.status(400).json({ error: `Subject "${nextSubjectId}" is not offered for class "${cls.name}".` });
  }

  if (req.user.role === 'teacher') {
    if (!canTeacherAccessClass(req.user, nextClassId) || !canTeacherAccessSubject(req.user, nextClassId, nextSubjectId)) {
      return res.status(403).json({ error: 'You are not authorized to assign questions to classes or subjects outside your faculty profile.' });
    }
  }

  const candidateInput = {
    text: req.body.text !== undefined ? req.body.text : current.text,
    type: req.body.type !== undefined ? req.body.type : current.type,
    options: req.body.options !== undefined ? req.body.options : current.options,
    correctAnswer: req.body.correctAnswer !== undefined ? req.body.correctAnswer : current.correctAnswer,
    explanation: req.body.explanation !== undefined ? req.body.explanation : current.explanation,
    points: req.body.points !== undefined ? req.body.points : (req.body.marks !== undefined ? req.body.marks : current.points),
    marks: req.body.marks !== undefined ? req.body.marks : current.marks,
    tolerance: req.body.tolerance !== undefined ? req.body.tolerance : current.tolerance,
    imageUrl: req.body.imageUrl !== undefined ? req.body.imageUrl : current.imageUrl,
  };

  const normalizedRes = validateAndNormalizeQuestionInput(candidateInput, { defaultPoints: 10 });
  if ('error' in normalizedRes) {
    return res.status(400).json({ error: normalizedRes.error });
  }

  const nextChapterName =
    req.body.chapterName !== undefined
      ? (typeof req.body.chapterName === 'string' && req.body.chapterName.trim() ? req.body.chapterName.trim() : 'General Chapter')
      : current.chapterName;

  const updatedQuestion = {
    ...current,
    ...normalizedRes.question,
    classId: nextClassId,
    subjectId: nextSubjectId,
    chapterName: nextChapterName,
    id: current.id,
    teacherId: current.teacherId,
    inQuestionBank: true,
    updatedAt: new Date().toISOString(),
  };

  questionBank[idx] = updatedQuestion;
  saveStateToDisk();
  res.json({ message: 'Question updated in centralized repository', question: updatedQuestion });
});

// Teacher: Bulk Question Upload & Automatic Exam Scheduling via Excel
app.post('/api/teacher/bulk-questions', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { questions, autoScheduleExam, examDetails } = req.body;
      if (!Array.isArray(questions) || questions.length === 0) {
        return res.status(400).json({ error: 'Questions array is required and must not be empty' });
      }
      const teacher = req.user;
      const repos = runtimeStorage.getRepositories();
      const pgClasses = await repos.academicStructure.listClasses(false);
      const normalizedBulkQuestions: any[] = [];
      for (let i = 0; i < questions.length; i++) {
        const q = questions[i];
        if (!q || typeof q !== 'object') {
          return res.status(400).json({ error: `Invalid question entry at index ${i}.` });
        }
        const qClassId = (q.classId || examDetails?.classId || '').toString().trim() || 'cls-10';
        const qSubjectId = (q.subjectId || examDetails?.subjectId || '').toString().trim();
        const qCls = pgClasses.find((c) => c.id === qClassId && !c.archived);
        if (!qCls) return res.status(400).json({ error: `Invalid classId "${qClassId}" at row ${i + 1}.` });
        if (teacher.role === 'teacher') {
          if (!canTeacherAccessClass(teacher, qClassId)) {
            return res.status(403).json({ error: `You are not authorized to upload questions for class "${qClassId}" (row ${i + 1}).` });
          }
          if (qSubjectId && !canTeacherAccessSubject(teacher, qClassId, qSubjectId)) {
            return res.status(403).json({ error: `You are not authorized to upload questions for subject "${qSubjectId}" (row ${i + 1}).` });
          }
        }
        const validatedQ = validateAndNormalizeQuestionInput(q, { defaultPoints: 1 });
        if ('error' in validatedQ) {
          return res.status(400).json({ error: `Row ${i + 1}: ${validatedQ.error}` });
        }
        normalizedBulkQuestions.push({
          ...validatedQ.question,
          id: `qb-${Date.now()}-${i}-${crypto.randomBytes(3).toString('hex')}`,
          subjectId: qSubjectId || 'sub-phy',
          classId: qClassId,
          chapterName: q.chapterName || 'Uploaded Chapter',
          teacherId: teacher.id,
          createdAt: new Date().toISOString(),
        });
      }

      const txResult = await runtimeStorage.withTransaction(async (tx) => {
        const addedQuestions = await repos.questionBank.createQuestionsBulk(
          normalizedBulkQuestions,
          tx,
          { id: teacher.id, role: teacher.role as 'teacher' | 'superadmin' }
        );
        let newExam: any = null;
        if (autoScheduleExam) {
          if (!examDetails || typeof examDetails !== 'object') {
            throw new AppDatabaseError({ code: 'VALIDATION_ERROR', httpStatus: 400, message: 'examDetails is required when autoScheduleExam is enabled.' });
          }
          const divId = examDetails.divisionId && examDetails.divisionId !== 'all' ? String(examDetails.divisionId) : null;
          const totalMarks = computeQuestionsTotalMarks(addedQuestions, 1);
          newExam = await repos.exams.createExamWithQuestions(
            {
              id: `exm-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
              title: String(examDetails.title || 'Bulk Imported Exam').trim(),
              description: String(examDetails.description || ''),
              subjectId: String(examDetails.subjectId || addedQuestions[0].subjectId),
              classId: String(examDetails.classId || addedQuestions[0].classId),
              divisionId: divId,
              isAllDivisions: !divId,
              teacherId: teacher.id,
              status: examDetails.publishNow === false ? 'draft' : 'published',
              startTime: new Date(examDetails.startTime || Date.now()).toISOString(),
              endTime: new Date(examDetails.endTime || Date.now() + 60 * 60_000).toISOString(),
              durationMinutes: Number(examDetails.durationMinutes) || 45,
              passingScore: Number(examDetails.passingScore) || 40,
              totalMarks,
              questions: addedQuestions.map((q, idx) => ({ ...q, position: idx })) as any,
              createdAt: new Date().toISOString(),
            },
            tx,
            { id: teacher.id, role: teacher.role as 'teacher' | 'superadmin' }
          );
        }
        return { addedQuestions, newExam };
      });

      return res.status(201).json({
        message: txResult.newExam
          ? `Uploaded ${txResult.addedQuestions.length} questions and scheduled exam "${txResult.newExam.title}"`
          : `Successfully added ${txResult.addedQuestions.length} questions to repository`,
        addedCount: txResult.addedQuestions.length,
        questions: txResult.addedQuestions,
        exam: txResult.newExam,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { questions, autoScheduleExam, examDetails } = req.body;
  if (!Array.isArray(questions) || questions.length === 0) {
    return res.status(400).json({ error: 'Questions array is required and must not be empty' });
  }

  const teacher = req.user;

  let validatedExamConfig: ReturnType<typeof validateAndNormalizeExamConfig> | null = null;
  // Validate every record and optional auto-scheduled exam BEFORE any state mutation
  if (autoScheduleExam) {
    if (!examDetails || typeof examDetails !== 'object') {
      return res.status(400).json({ error: 'examDetails is required when autoScheduleExam is enabled.' });
    }
    validatedExamConfig = validateAndNormalizeExamConfig({
      title: examDetails.title,
      classId: examDetails.classId,
      divisionId: examDetails.divisionId,
      subjectId: examDetails.subjectId,
      startTime: examDetails.startTime,
      endTime: examDetails.endTime,
      durationMinutes: examDetails.durationMinutes,
      passingScore: examDetails.passingScore,
      status: examDetails.publishNow === false ? 'draft' : 'published',
      user: teacher,
      defaultDuration: 45,
    });
    if (!('ok' in validatedExamConfig)) {
      return res.status(validatedExamConfig.errorStatus).json({ error: validatedExamConfig.error });
    }
  }

  const normalizedBulkQuestions: any[] = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    if (!q || typeof q !== 'object') {
      return res.status(400).json({ error: `Invalid question entry at index ${i}.` });
    }
    const qClassId = (q.classId || examDetails?.classId || '').toString().trim() || 'cls-10';
    const qSubjectId = (q.subjectId || examDetails?.subjectId || '').toString().trim();
    const qCls = classes.find((c) => c.id === qClassId && !c.archived);
    if (!qCls) {
      return res.status(400).json({ error: `Invalid classId "${qClassId}" at row ${i + 1}.` });
    }
    if (teacher.role === 'teacher') {
      if (!canTeacherAccessClass(teacher, qClassId)) {
        return res.status(403).json({ error: `You are not authorized to upload questions for class "${qClassId}" (row ${i + 1}).` });
      }
      if (qSubjectId && !canTeacherAccessSubject(teacher, qClassId, qSubjectId)) {
        return res.status(403).json({ error: `You are not authorized to upload questions for subject "${qSubjectId}" (row ${i + 1}).` });
      }
    }
    const validatedQ = validateAndNormalizeQuestionInput(q, { defaultPoints: 1 });
    if ('error' in validatedQ) {
      return res.status(400).json({ error: `Row ${i + 1}: ${validatedQ.error}` });
    }
    normalizedBulkQuestions.push({
      ...validatedQ.question,
      subjectId: qSubjectId || 'sub-phy',
      classId: qClassId,
      chapterName: q.chapterName || 'Uploaded Chapter',
    });
  }

  const addedQuestions: any[] = [];
  normalizedBulkQuestions.forEach((normQ: any, idx: number) => {
    const newQ = {
      ...normQ,
      id: `qb-${Date.now()}-${idx}-${crypto.randomBytes(3).toString('hex')}`,
      teacherId: teacher.id,
      inQuestionBank: true,
      createdAt: new Date().toISOString(),
    };
    questionBank.unshift(newQ);
    addedQuestions.push(newQ);
  });

  let createdExam: any = null;
  if (autoScheduleExam && validatedExamConfig && 'ok' in validatedExamConfig) {
    const totalMarks = computeQuestionsTotalMarks(addedQuestions, 1);

    createdExam = {
      id: `exam-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      title: validatedExamConfig.examTitle,
      description: examDetails.description || 'Examination generated from uploaded curriculum question sheet.',
      subjectId: validatedExamConfig.subjectId,
      subjectName: validatedExamConfig.subj.name || 'General Science',
      classId: validatedExamConfig.classId,
      targetClassId: validatedExamConfig.classId,
      className: validatedExamConfig.cls.name || 'Standard 10',
      divisionId: validatedExamConfig.divisionId,
      targetDivisionId: validatedExamConfig.divisionId,
      divisionName: validatedExamConfig.div?.name || (validatedExamConfig.divisionId === 'all' ? 'All Divisions' : 'Division A'),
      teacherId: teacher.id,
      teacherName: teacher.name,
      status: validatedExamConfig.status,
      startTime: validatedExamConfig.startTime,
      endTime: validatedExamConfig.endTime,
      durationMinutes: validatedExamConfig.durationMinutes,
      passingScore: validatedExamConfig.passingScore,
      totalMarks,
      questionCount: addedQuestions.length,
      questions: addedQuestions,
      createdAt: new Date().toISOString(),
    };
    exams.unshift(createdExam);
    if (createdExam.status === 'published') {
      notifyExamLifecycleEvent(createdExam, 'published');
    }
  }

  saveStateToDisk();

  res.status(201).json({
    message: createdExam
      ? `Successfully imported ${addedQuestions.length} questions and scheduled exam "${createdExam.title}"`
      : `Successfully added ${addedQuestions.length} questions to Question Bank`,
    questionsImported: addedQuestions.length,
    exam: createdExam,
  });
});

// Delete Question from Question Bank (automatically triggers image deletion in Storage)
app.delete('/api/teacher/question-bank/:id', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  const { id } = req.params;
  if (isPostgresMode()) {
    try {
      const actor = req.user.role === 'teacher' ? { id: req.user.id, role: 'teacher' as const } : { id: req.user.id, role: 'superadmin' as const };
      const deleted = await runtimeStorage.getRepositories().questionBank.deleteQuestion(id, undefined, actor);
      if (!deleted) return res.status(404).json({ error: 'Question not found in repository' });
      return res.json({ message: 'Question and linked diagram file deleted successfully', deletedId: id });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const question = questionBank.find((q) => q.id === id);
  if (!question) return res.status(404).json({ error: 'Question not found in repository' });

  if (req.user.role === 'teacher') {
    if (!canTeacherAccessClass(req.user, question.classId) || (question.teacherId && question.teacherId !== req.user.id)) {
      return res.status(403).json({ error: 'Unauthorized: you can only delete your own questions within your assigned classes.' });
    }
  }

  // Automatically delete linked file in Storage if stored locally
  if (question.imageUrl) {
    deleteStorageFileIfLocal(question.imageUrl);
  }

  questionBank = questionBank.filter((q) => q.id !== id);
  saveStateToDisk();
  res.json({ message: 'Question and linked diagram file deleted successfully', deletedId: id });
});

// Submissions & Cheating Flags (Organized Test-wise)
app.get('/api/teacher/submissions', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const examId = typeof req.query.examId === 'string' ? req.query.examId : undefined;
      const result = await repos.attemptsAndSubmissions.listSubmissions(
        { examId },
        { page: 1, limit: 1000 }
      );
      let list = result.items;
      if (req.user.role === 'teacher') {
        const allTeacherExams = await repos.exams.listExams({}, { page: 1, limit: 1000 });
        const examMap = new Map(allTeacherExams.items.map((e) => [e.id, e]));
        list = list.filter((s) => {
          const linkedExam = examMap.get(s.examId);
          const classAllowed = canTeacherAccessClass(req.user, s.classId);
          if (linkedExam && linkedExam.teacherId && linkedExam.teacherId !== req.user.id) {
            return false;
          }
          return classAllowed;
        });
      }
      const hydratedList = await hydratePgSubmissions(list);
      const { items, pagination } = paginateArray(hydratedList, req);
      return res.json({ submissions: items, pagination, total: pagination.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { examId } = req.query;
  let list = getActiveSubmissions();
  if (examId) {
    list = list.filter((s) => s.examId === examId);
  }
  if (req.user.role === 'teacher') {
    list = list.filter((s) => {
      const linkedExam = exams.find((e) => e.id === s.examId);
      const classAllowed = canTeacherAccessClass(req.user, s.classId);
      if (linkedExam && linkedExam.teacherId && linkedExam.teacherId !== req.user.id) {
        return false;
      }
      return classAllowed;
    });
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ submissions: items, pagination, total: pagination.total });
});

// Allow permanent deletion of active submission records while preserving historical audit evidence
app.delete('/api/teacher/submissions/:submissionId', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { submissionId } = req.params;
      const repos = runtimeStorage.getRepositories();
      const targetSubm = await repos.attemptsAndSubmissions.findSubmissionById(
        submissionId,
        false,
        undefined,
        { id: req.user.id, role: req.user.role }
      );
      if (!targetSubm || targetSubm.deleted) {
        return res.status(404).json({ error: 'Submission record not found' });
      }
      const linkedExam = targetSubm.examId ? await repos.exams.findById(targetSubm.examId) : null;
      if (req.user.role === 'teacher') {
        if (!canTeacherAccessClass(req.user, targetSubm.classId) || (linkedExam && linkedExam.teacherId && linkedExam.teacherId !== req.user.id)) {
          return res.status(403).json({ error: 'Unauthorized: you cannot delete submissions outside your assigned classes or exams.' });
        }
      }
      const removed = await repos.attemptsAndSubmissions.deleteSubmissionAndArchive(submissionId, req.user.id);
      return res.json({ message: 'Submission record removed from active roster and archived for audit', submission: removed });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { submissionId } = req.params;
  const index = submissions.findIndex((s) => s.id === submissionId && !s.deleted);
  if (index === -1) {
    return res.status(404).json({ error: 'Submission record not found' });
  }

  const targetSubm = submissions[index];
  const linkedExam = targetSubm.examId ? exams.find((e) => e.id === targetSubm.examId) : null;
  if (req.user.role === 'teacher') {
    if (!canTeacherAccessClass(req.user, targetSubm.classId) || (linkedExam && linkedExam.teacherId && linkedExam.teacherId !== req.user.id)) {
      return res.status(403).json({ error: 'Unauthorized: you cannot delete submissions outside your assigned classes or exams.' });
    }
  }

  const nowIso = new Date().toISOString();
  const removed = submissions.splice(index, 1)[0];

  // Reverse previously awarded bonusPoints once (idempotent if already reversed via reschedule)
  reverseSubmissionBonusPointsOnce(removed);

  if (!removed.deletedAuditRecorded) {
    removed.deletedAuditRecorded = true;
    submissionAudits.unshift({
      ...removed,
      deleted: true,
      deletedAt: nowIso,
      deletedBy: req.user.id,
      archivedReason: 'submission_deleted',
      bonusPointsReversed: true,
    });
  }

  // Clear active attempt & supersede previous proctoring records so any future attempt starts clean
  const hasOtherActive = submissions.some(
    (s) => s.examId === removed.examId && s.studentId === removed.studentId && !s.rescheduled && !s.deleted
  );
  if (!hasOtherActive) {
    examAttempts = examAttempts.filter(
      (a) => !(a.examId === removed.examId && a.studentId === removed.studentId)
    );
    cheatingAudits.forEach((c) => {
      if (c && c.studentId === removed.studentId && c.examId === removed.examId && !c.superseded) {
        c.superseded = true;
        c.supersededAt = nowIso;
        c.supersededReason = 'submission_deleted';
      }
    });
  }

  saveStateToDisk();
  res.json({ message: 'Submission record removed from active roster and archived for audit', submission: removed });
});

// Teacher Manual Evaluation for Subjective Questions
app.patch('/api/teacher/submissions/:submissionId/evaluate', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const { submissionId } = req.params;
      const targetSubm = await repos.attemptsAndSubmissions.findSubmissionById(
        submissionId,
        false,
        undefined,
        { id: req.user.id, role: req.user.role }
      );
      if (!targetSubm || targetSubm.rescheduled || targetSubm.deleted) {
        return res.status(404).json({ error: 'Active submission record not found' });
      }
      const linkedExam = targetSubm.examId ? await repos.exams.findById(targetSubm.examId) : null;
      if (!linkedExam) {
        return res.status(404).json({ error: 'Linked exam not found for this submission' });
      }
      if (req.user.role === 'teacher') {
        if (!canTeacherAccessClass(req.user, targetSubm.classId) || (linkedExam.teacherId && linkedExam.teacherId !== req.user.id)) {
          return res.status(403).json({ error: 'Unauthorized: you cannot evaluate submissions outside your assigned classes or exams.' });
        }
      }
      const { questionGrades, feedback } = req.body;
      if (!questionGrades || typeof questionGrades !== 'object' || Array.isArray(questionGrades)) {
        return res.status(400).json({ error: 'questionGrades object is required.' });
      }
      const questions = Array.isArray(linkedExam.questions) ? linkedExam.questions : [];
      const subjectiveQuestions = questions.filter((q: any) => normalizeQuestionType(q.type, 'single') === 'subjective');
      if (subjectiveQuestions.length === 0) {
        return res.status(400).json({ error: 'This examination has no subjective questions requiring manual evaluation.' });
      }
      const nextManualGrades: Record<string, number> = { ...(targetSubm.manualGrades || {}) };
      for (const [qId, rawScore] of Object.entries(questionGrades)) {
        const qObj = subjectiveQuestions.find((q: any) => q.id === qId);
        if (!qObj) {
          return res.status(400).json({ error: `Question "${qId}" is not a subjective question in this exam.` });
        }
        const maxPts = getQuestionPoints(qObj, 1);
        if (
          rawScore === null ||
          rawScore === undefined ||
          rawScore === '' ||
          typeof rawScore === 'boolean' ||
          !Number.isFinite(Number(rawScore))
        ) {
          return res.status(400).json({ error: `Invalid mark value for question "${qId}".` });
        }
        const numScore = Number(rawScore);
        if (numScore < 0 || numScore > maxPts) {
          return res.status(400).json({
            error: `Awarded marks (${numScore}) for question "${qId}" must be between 0 and ${maxPts}.`,
          });
        }
        nextManualGrades[qId] = Math.round(numScore * 100) / 100;
      }
      const missingSubjective = subjectiveQuestions.filter(
        (q: any) => typeof nextManualGrades[q.id] !== 'number' || !Number.isFinite(nextManualGrades[q.id])
      );
      let totalScore = 0;
      let totalMarks = 0;
      const questionEvaluations: Record<string, any> = {};
      questions.forEach((q: any) => {
        const ans = targetSubm.answers ? targetSubm.answers[q.id] : undefined;
        const isSubj = normalizeQuestionType(q.type, 'single') === 'subjective';
        const evalRes = gradeQuestionResponse(q, ans, isSubj ? nextManualGrades[q.id] : undefined);
        totalMarks += evalRes.maxPoints;
        totalScore += evalRes.awardedPoints;
        questionEvaluations[q.id] = {
          canonicalType: evalRes.canonicalType,
          maxPoints: evalRes.maxPoints,
          awardedPoints: evalRes.awardedPoints,
          isCorrect: evalRes.isCorrect,
          pendingManual: evalRes.pendingManual,
        };
      });
      const clampedScore = totalMarks > 0 ? Math.max(0, Math.min(totalMarks, Math.round(totalScore * 100) / 100)) : 0;
      const percentage = totalMarks > 0 && Number.isFinite(clampedScore) ? Math.max(0, Math.min(100, Math.round((clampedScore / totalMarks) * 100))) : 0;
      const rawPass = linkedExam.passingScore !== undefined && linkedExam.passingScore !== null ? Number(linkedExam.passingScore) : 40;
      const effectivePass = Number.isFinite(rawPass) ? rawPass : 40;
      const allGraded = missingSubjective.length === 0;
      const passed = allGraded ? percentage >= effectivePass : null;
      const nextBonus = allGraded ? percentage : 0;
      const nextFeedback = feedback && typeof feedback === 'object' && !Array.isArray(feedback)
        ? { ...(targetSubm.feedback || {}), ...feedback }
        : targetSubm.feedback;
      const updated = await repos.attemptsAndSubmissions.updateSubmissionEvaluation(
        submissionId,
        {
          manualGrades: nextManualGrades,
          feedback: nextFeedback,
          questionEvaluations,
          score: clampedScore,
          totalMarks,
          percentage,
          passed,
          evaluationStatus: allGraded ? 'evaluated' : 'pending_manual',
          status: allGraded ? 'evaluated' : 'pending_evaluation',
          bonusPointsAwarded: nextBonus,
          evaluatedBy: req.user.id,
          evaluatedAt: new Date().toISOString(),
        },
        undefined,
        { id: req.user.id, role: req.user.role as 'teacher' | 'superadmin' }
      );
      const [hydratedUpdated] = updated ? await hydratePgSubmissions([updated]) : [null];
      if (allGraded && hydratedUpdated) {
        const linkedEx = await repos.exams.findById(hydratedUpdated.examId).catch(() => null);
        const targetStu = await repos.userAuth.findById(hydratedUpdated.studentId).catch(() => null);
        if (linkedEx && targetStu) {
          await notifyStudentExamEvent(linkedEx, targetStu, 'results_published', hydratedUpdated.id);
        }
      }
      return res.json({
        message: allGraded ? 'Manual evaluation saved and final result finalized.' : 'Partial manual evaluation saved.',
        submission: hydratedUpdated,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { submissionId } = req.params;
  const targetSubm = submissions.find((s) => s.id === submissionId && !s.rescheduled && !s.deleted);
  if (!targetSubm) {
    return res.status(404).json({ error: 'Active submission record not found' });
  }

  const linkedExam = targetSubm.examId ? exams.find((e) => e.id === targetSubm.examId) : null;
  if (!linkedExam) {
    return res.status(404).json({ error: 'Linked exam not found for this submission' });
  }

  if (req.user.role === 'teacher') {
    if (!canTeacherAccessClass(req.user, targetSubm.classId) || (linkedExam.teacherId && linkedExam.teacherId !== req.user.id)) {
      return res.status(403).json({ error: 'Unauthorized: you cannot evaluate submissions outside your assigned classes or exams.' });
    }
  }

  const { questionGrades, feedback } = req.body;
  if (!questionGrades || typeof questionGrades !== 'object' || Array.isArray(questionGrades)) {
    return res.status(400).json({ error: 'questionGrades object is required.' });
  }

  const questions = Array.isArray(linkedExam.questions) ? linkedExam.questions : [];
  const subjectiveQuestions = questions.filter((q: any) => normalizeQuestionType(q.type, 'single') === 'subjective');
  if (subjectiveQuestions.length === 0) {
    return res.status(400).json({ error: 'This examination has no subjective questions requiring manual evaluation.' });
  }

  const nextManualGrades: Record<string, number> = { ...(targetSubm.manualGrades || {}) };
  for (const [qId, rawScore] of Object.entries(questionGrades)) {
    const qObj = subjectiveQuestions.find((q: any) => q.id === qId);
    if (!qObj) {
      return res.status(400).json({ error: `Question "${qId}" is not a subjective question in this exam.` });
    }
    const maxPts = getQuestionPoints(qObj, 1);
    if (
      rawScore === null ||
      rawScore === undefined ||
      rawScore === '' ||
      typeof rawScore === 'boolean' ||
      !Number.isFinite(Number(rawScore))
    ) {
      return res.status(400).json({ error: `Invalid mark value for question "${qId}".` });
    }
    const numScore = Number(rawScore);
    if (numScore < 0 || numScore > maxPts) {
      return res.status(400).json({
        error: `Awarded marks (${numScore}) for question "${qId}" must be between 0 and ${maxPts}.`,
      });
    }
    nextManualGrades[qId] = Math.round(numScore * 100) / 100;
  }

  // Ensure every subjective question has a manual mark assigned before marking evaluation complete
  const missingSubjective = subjectiveQuestions.filter(
    (q: any) => typeof nextManualGrades[q.id] !== 'number' || !Number.isFinite(nextManualGrades[q.id])
  );

  let totalScore = 0;
  let totalMarks = 0;
  const questionEvaluations: Record<string, any> = {};

  questions.forEach((q: any) => {
    const ans = targetSubm.answers ? targetSubm.answers[q.id] : undefined;
    const isSubj = normalizeQuestionType(q.type, 'single') === 'subjective';
    const evalRes = gradeQuestionResponse(q, ans, isSubj ? nextManualGrades[q.id] : undefined);
    totalMarks += evalRes.maxPoints;
    totalScore += evalRes.awardedPoints;
    questionEvaluations[q.id] = {
      canonicalType: evalRes.canonicalType,
      maxPoints: evalRes.maxPoints,
      awardedPoints: evalRes.awardedPoints,
      isCorrect: evalRes.isCorrect,
      pendingManual: evalRes.pendingManual,
    };
  });

  const clampedScore = totalMarks > 0 ? Math.max(0, Math.min(totalMarks, Math.round(totalScore * 100) / 100)) : 0;
  const percentage = totalMarks > 0 && Number.isFinite(clampedScore) ? Math.max(0, Math.min(100, Math.round((clampedScore / totalMarks) * 100))) : 0;
  const rawPass = linkedExam.passingScore !== undefined && linkedExam.passingScore !== null ? Number(linkedExam.passingScore) : 40;
  const effectivePass = Number.isFinite(rawPass) ? rawPass : 40;
  const allGraded = missingSubjective.length === 0;
  const passed = allGraded ? percentage >= effectivePass : null;

  const prevBonus = Math.max(0, Number(targetSubm.bonusPointsAwarded) || 0);
  const nextBonus = allGraded ? percentage : 0;
  const targetStudent = users.find((u) => u.id === targetSubm.studentId && u.role === 'student');
  if (targetStudent && prevBonus !== nextBonus) {
    targetStudent.bonusPoints = Math.max(0, (Number(targetStudent.bonusPoints) || 0) - prevBonus + nextBonus);
  }

  targetSubm.manualGrades = nextManualGrades;
  if (feedback && typeof feedback === 'object' && !Array.isArray(feedback)) {
    targetSubm.feedback = { ...(targetSubm.feedback || {}), ...feedback };
  }
  targetSubm.questionEvaluations = questionEvaluations;
  targetSubm.score = clampedScore;
  targetSubm.totalMarks = totalMarks;
  targetSubm.percentage = percentage;
  targetSubm.passed = passed;
  targetSubm.evaluationStatus = allGraded ? 'evaluated' : 'pending_manual';
  targetSubm.status = allGraded ? 'evaluated' : 'pending_evaluation';
  targetSubm.bonusPointsAwarded = nextBonus;
  targetSubm.evaluatedBy = req.user.id;
  targetSubm.evaluatedAt = new Date().toISOString();

  if (allGraded && targetStudent) {
    notifyStudentExamEvent(linkedExam, targetStudent, 'results_published', targetSubm.id);
  }
  saveStateToDisk();
  res.json({
    message: allGraded ? 'Manual evaluation saved and final result finalized.' : 'Partial manual evaluation saved.',
    submission: targetSubm,
  });
});

// Teacher Reschedules Exam for genuine student
app.post('/api/teacher/reschedule', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { submissionId, studentId, examId } = req.body;
      if (!submissionId && !(studentId && examId)) {
        return res.status(400).json({ error: 'submissionId or (studentId and examId) are required.' });
      }
      const repos = runtimeStorage.getRepositories();
      const targetSubm = submissionId
        ? await repos.attemptsAndSubmissions.findSubmissionById(submissionId)
        : await repos.attemptsAndSubmissions.findActiveSubmission(examId, studentId);
      if (submissionId && !targetSubm) {
        return res.status(404).json({ error: 'Submission record not found for reschedule.' });
      }
      const effectiveExamId = targetSubm?.examId || examId;
      const effectiveStudentId = targetSubm?.studentId || studentId;
      const linkedExam = effectiveExamId ? await repos.exams.findById(effectiveExamId) : null;
      const targetStudent = effectiveStudentId ? await repos.userAuth.findById(effectiveStudentId) : null;
      if (!targetSubm && (!linkedExam || !targetStudent)) {
        return res.status(404).json({ error: 'Exam or student target not found for reschedule.' });
      }
      if (req.user.role === 'teacher') {
        const targetClassId = targetSubm?.classId || linkedExam?.classId || targetStudent?.classId || '';
        if (!canTeacherAccessClass(req.user, targetClassId)) {
          return res.status(403).json({ error: 'Unauthorized: you cannot reschedule exams outside your assigned classes.' });
        }
        if (linkedExam && linkedExam.teacherId && linkedExam.teacherId !== req.user.id) {
          return res.status(403).json({ error: 'Unauthorized: you can only reschedule examinations authored by you.' });
        }
      }
      if (targetSubm && !targetSubm.rescheduled) {
        await runtimeStorage.withTransaction(async (tx) => {
          await repos.attemptsAndSubmissions.markSubmissionRescheduled(targetSubm.id, req.user.id, tx);
          await tx.query(
            `UPDATE cheating_audits SET superseded = TRUE WHERE student_id = $1 AND exam_id = $2 AND superseded = FALSE`,
            [targetSubm.studentId, targetSubm.examId]
          );
        });
      }
      if (linkedExam && targetStudent) {
        await repos.notifications.createIfNotExists({
          id: `notif-resch-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
          title: `Exam Rescheduled: ${linkedExam.title}`,
          message: `Your attempt for "${linkedExam.title}" has been reset by faculty. You may retake the exam.`,
          category: 'exam_rescheduled',
          targetRole: 'student',
          targetUserId: targetStudent.id,
          linkTab: 'exams',
          linkId: linkedExam.id,
          metadata: { examId: linkedExam.id, studentId: targetStudent.id },
          eventKey: `rescheduled:${linkedExam.id}:${targetStudent.id}:${Date.now()}`,
          legacyReadAll: false,
          createdAt: new Date().toISOString(),
        });
      }
      return res.json({ message: 'Exam successfully rescheduled! Student can now retake the test.' });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { submissionId, studentId, examId } = req.body;
  if (!submissionId && !(studentId && examId)) {
    return res.status(400).json({ error: 'submissionId or (studentId and examId) are required.' });
  }

  const targetSubm = submissionId
    ? submissions.find((s) => s.id === submissionId && !s.deleted)
    : submissions.find((s) => s.examId === examId && s.studentId === studentId && !s.rescheduled && !s.deleted);

  if (submissionId && !targetSubm) {
    return res.status(404).json({ error: 'Submission record not found for reschedule.' });
  }

  const effectiveExamId = targetSubm?.examId || examId;
  const effectiveStudentId = targetSubm?.studentId || studentId;
  const linkedExam = effectiveExamId ? exams.find((e) => e.id === effectiveExamId) : null;
  const targetStudent = effectiveStudentId ? users.find((u) => u.id === effectiveStudentId && u.role === 'student') : null;

  if (!targetSubm && (!linkedExam || !targetStudent)) {
    return res.status(404).json({ error: 'Exam or student target not found for reschedule.' });
  }

  if (req.user.role === 'teacher') {
    const targetClassId = targetSubm?.classId || linkedExam?.classId || linkedExam?.targetClassId || targetStudent?.classId || '';
    if (!canTeacherAccessClass(req.user, targetClassId)) {
      return res.status(403).json({ error: 'Unauthorized: you cannot reschedule exams outside your assigned classes.' });
    }
    if (linkedExam && linkedExam.teacherId && linkedExam.teacherId !== req.user.id) {
      return res.status(403).json({ error: 'Unauthorized: you can only reschedule examinations authored by you.' });
    }
  }

  const nowIso = new Date().toISOString();
  const matchingSubs = submissions.filter(
    (s) =>
      !s.deleted &&
      ((targetSubm && s.id === targetSubm.id) ||
        (effectiveExamId && effectiveStudentId && s.examId === effectiveExamId && s.studentId === effectiveStudentId && !s.rescheduled))
  );

  matchingSubs.forEach((subm) => {
    reverseSubmissionBonusPointsOnce(subm, targetStudent);
    subm.rescheduled = true;
    subm.rescheduledAt = subm.rescheduledAt || nowIso;
    subm.rescheduledBy = subm.rescheduledBy || req.user.id;
    if (!subm.rescheduleAuditRecorded) {
      subm.rescheduleAuditRecorded = true;
      submissionAudits.unshift({
        ...subm,
        archivedReason: 'rescheduled',
        archivedAt: nowIso,
        archivedBy: req.user.id,
      });
    }
  });

  if (effectiveExamId && effectiveStudentId) {
    // Reset active/completed attempt so retake starts with a fresh timer, blank answers, and 0 violations
    examAttempts = examAttempts.filter(
      (a) => !(a.examId === effectiveExamId && a.studentId === effectiveStudentId)
    );
    // Preserve historical proctoring audit logs while scoping them away from the fresh attempt
    cheatingAudits.forEach((c) => {
      if (c && c.studentId === effectiveStudentId && c.examId === effectiveExamId && !c.superseded) {
        c.superseded = true;
        c.supersededAt = nowIso;
        c.supersededReason = 'rescheduled';
      }
    });
  }

  if (linkedExam && targetStudent) {
    notifyStudentExamEvent(linkedExam, targetStudent, 'rescheduled', nowIso);
  }

  saveStateToDisk();
  res.json({ message: 'Exam successfully rescheduled! Student can now retake the test.' });
});

// Academic Standing & Threshold Rules Configuration (institution-wide mutation restricted to superadmin)
app.get('/api/teacher/academic-rules', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const cfg = await runtimeStorage.getRepositories().academicStructure.getAcademicConfig();
      const effective = cfg && Object.keys(cfg).length > 0 ? cfg : academicConfig;
      return res.json({ config: effective });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  res.json({ config: academicConfig });
});

app.put('/api/teacher/academic-rules', requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const ac = runtimeStorage.getRepositories().academicStructure;
      const existing = await ac.getAcademicConfig();
      const base = existing && Object.keys(existing).length > 0 ? existing : structuredClone(academicConfig);
      const { testBadges, overallBadges, standingTiers, courseCompletionCriteria, bronzeMinPercentage, silverMinPercentage, goldMinPercentage } = req.body;
      const next = {
        ...base,
        ...(testBadges ? { testBadges } : {}),
        ...(overallBadges ? { overallBadges } : {}),
        ...(standingTiers ? { standingTiers } : {}),
        ...(courseCompletionCriteria ? { courseCompletionCriteria: normalizeCourseCriteria(courseCompletionCriteria) } : {}),
        ...(bronzeMinPercentage !== undefined ? { bronzeMinPercentage: Number(bronzeMinPercentage) } : {}),
        ...(silverMinPercentage !== undefined ? { silverMinPercentage: Number(silverMinPercentage) } : {}),
        ...(goldMinPercentage !== undefined ? { goldMinPercentage: Number(goldMinPercentage) } : {}),
      };
      await ac.updateAcademicConfig(next);
      if (isPostgresMode() && courseCompletionCriteria) {
        await ensurePhase8Schema();
        await pool.query(
          `UPDATE academic_config SET course_completion_criteria = $1::jsonb WHERE id = 'default'`,
          [JSON.stringify(normalizeCourseCriteria(courseCompletionCriteria))]
        ).catch(() => undefined);
      }
      await recordPlatformAudit({
        actorId: req.user?.id,
        actorRole: req.user?.role,
        action: 'academic_criteria_updated',
        targetType: 'academic_config',
        targetId: 'default',
        details: { courseCompletionCriteria: next.courseCompletionCriteria },
      });
      return res.json({ message: 'Academic threshold and standing criteria updated', config: next });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { testBadges, overallBadges, standingTiers, courseCompletionCriteria, bronzeMinPercentage, silverMinPercentage, goldMinPercentage } = req.body;
  if (testBadges) academicConfig.testBadges = testBadges;
  if (overallBadges) academicConfig.overallBadges = overallBadges;
  if (standingTiers) academicConfig.standingTiers = standingTiers;
  if (courseCompletionCriteria) academicConfig.courseCompletionCriteria = normalizeCourseCriteria(courseCompletionCriteria);
  if (bronzeMinPercentage !== undefined) academicConfig.bronzeMinPercentage = Number(bronzeMinPercentage);
  if (silverMinPercentage !== undefined) academicConfig.silverMinPercentage = Number(silverMinPercentage);
  if (goldMinPercentage !== undefined) academicConfig.goldMinPercentage = Number(goldMinPercentage);

  saveStateToDisk();
  res.json({ message: 'Academic threshold and standing criteria updated', config: academicConfig });
});

// Highest-Scoring Students Dashboard & Academic Standings (teacher/superadmin only; teacher scoped to assigned classes)
app.get('/api/teacher/student-standings', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const [studentsRes, subsRes, pgClasses, pgDivisions, pgCfg] = await Promise.all([
        repos.userAuth.listUsers({ role: 'student' }, { page: 1, limit: 5000 }),
        repos.attemptsAndSubmissions.listSubmissions({}, { page: 1, limit: 5000 }),
        repos.academicStructure.listClasses(true),
        repos.academicStructure.listDivisions(undefined, true),
        repos.academicStructure.getAcademicConfig(),
      ]);
      const cfg: any = pgCfg && Object.keys(pgCfg).length > 0 ? pgCfg : academicConfig;
      const standingTiers = Array.isArray(cfg.standingTiers) ? cfg.standingTiers : academicConfig.standingTiers;
      const testBadges = Array.isArray(cfg.testBadges) ? cfg.testBadges : academicConfig.testBadges;
      const overallBadges = Array.isArray(cfg.overallBadges) ? cfg.overallBadges : academicConfig.overallBadges;
      const students = studentsRes.items.filter((u) => req.user.role !== 'teacher' || canTeacherAccessClass(req.user, u.classId));
      const activeSubs = subsRes.items.filter((s) => !s.rescheduled && !s.deleted);
      const leaderboard = students.map((stud) => {
        const studSubmissions = activeSubs.filter((s) => s.studentId === stud.id);
        const totalExams = studSubmissions.length;
        const avgScore = totalExams > 0
          ? Math.round(studSubmissions.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams)
          : (stud.bonusPoints ? Math.min(100, Math.round(stud.bonusPoints / 3)) : 0);
        const cls = pgClasses.find((c) => c.id === stud.classId);
        const div = pgDivisions.find((d) => d.id === stud.divisionId);
        let assignedTier = standingTiers[standingTiers.length - 1];
        for (const tier of standingTiers) {
          if (avgScore >= tier.minAveragePercentage) {
            assignedTier = tier;
            break;
          }
        }
        const earnedTestBadges: any[] = [];
        studSubmissions.forEach((subm) => {
          testBadges.forEach((rule: any) => {
            if (subm.percentage >= rule.minPercentage) {
              earnedTestBadges.push({ ruleId: rule.id, name: rule.name, percentage: subm.percentage, iconName: rule.iconName });
            }
          });
        });
        const earnedOverallBadges = overallBadges.filter((rule: any) =>
          (rule.criteriaType === 'bonusPoints' && (stud.bonusPoints || 0) >= rule.thresholdValue) ||
          (rule.criteriaType === 'averageScore' && avgScore >= rule.thresholdValue)
        );
        return {
          ...stud,
          className: cls?.name || 'Standard 10',
          divisionName: div?.name || 'Division A',
          totalExams,
          averagePercentage: avgScore,
          academicStanding: assignedTier,
          earnedTestBadges,
          earnedOverallBadges,
        };
      });
      leaderboard.sort((a, b) => (b.averagePercentage - a.averagePercentage) || ((b.bonusPoints || 0) - (a.bonusPoints || 0)));
      const { items, pagination } = paginateArray(leaderboard, req);
      return res.json({ leaderboard: items, standings: items, pagination, total: pagination.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const students = users.filter((u) => {
    if (u.role !== 'student') return false;
    if (req.user.role === 'teacher') {
      return canTeacherAccessClass(req.user, u.classId);
    }
    return true;
  });

  const activeSubs = getActiveSubmissions();
  const leaderboard = students.map((stud) => {
    const studSubmissions = activeSubs.filter((s) => s.studentId === stud.id);
    const totalExams = studSubmissions.length;
    const avgScore = totalExams > 0
      ? Math.round(studSubmissions.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams)
      : (stud.bonusPoints ? Math.min(100, Math.round(stud.bonusPoints / 3)) : 0);

    const cls = classes.find((c) => c.id === stud.classId);
    const div = divisions.find((d) => d.id === stud.divisionId);

    // Compute Academic Standing Tier
    let assignedTier = academicConfig.standingTiers[academicConfig.standingTiers.length - 1];
    for (const tier of academicConfig.standingTiers) {
      if (avgScore >= tier.minAveragePercentage) {
        assignedTier = tier;
        break;
      }
    }

    // Compute Test-wise Badges earned
    const earnedTestBadges: any[] = [];
    studSubmissions.forEach((subm) => {
      academicConfig.testBadges.forEach((rule) => {
        if (subm.percentage >= rule.minPercentage) {
          earnedTestBadges.push({
            ruleId: rule.id,
            name: rule.name,
            examTitle: subm.examTitle,
            percentage: subm.percentage,
            iconName: rule.iconName,
          });
        }
      });
    });

    // Compute Overall Badges earned
    const earnedOverallBadges: any[] = [];
    academicConfig.overallBadges.forEach((rule) => {
      if (rule.criteriaType === 'bonusPoints' && (stud.bonusPoints || 0) >= rule.thresholdValue) {
        earnedOverallBadges.push(rule);
      } else if (rule.criteriaType === 'averageScore' && avgScore >= rule.thresholdValue) {
        earnedOverallBadges.push(rule);
      }
    });

    return {
      studentId: stud.id,
      name: stud.name,
      rollNo: stud.rollNo || 'NRES-ST-001',
      avatarUrl: stud.avatarUrl,
      classId: stud.classId,
      className: cls?.name || 'Standard 10',
      divisionName: div?.name || 'Division A',
      bonusPoints: stud.bonusPoints || 0,
      totalExamsTaken: totalExams,
      averagePercentage: avgScore,
      academicStanding: assignedTier,
      earnedTestBadges,
      earnedOverallBadges,
    };
  });

  // Sort by average score descending, then bonus points descending
  leaderboard.sort((a, b) => b.averagePercentage - a.averagePercentage || b.bonusPoints - a.bonusPoints);

  // Assign Valedictorian Circle badge to top 3
  const topRankRule = academicConfig.overallBadges.find((r) => r.criteriaType === 'topRank');
  if (topRankRule) {
    leaderboard.slice(0, 3).forEach((item) => {
      if (!item.earnedOverallBadges.some((b: any) => b.id === topRankRule.id)) {
        item.earnedOverallBadges.push(topRankRule);
      }
    });
  }

  const { limit, offset } = parsePagination(req, 100, 100);
  const total = leaderboard.length;
  const paginatedLeaderboard = leaderboard.slice(offset, offset + limit);

  res.json({
    leaderboard: paginatedLeaderboard,
    config: academicConfig,
    pagination: {
      total,
      limit,
      offset,
      hasMore: offset + limit < total,
    },
  });
});

// Study Materials (scoped by role, class, and division)
app.get('/api/materials', requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { classId, divisionId } = req.query;
      const caller = req.user;
      const repos = runtimeStorage.getRepositories();
      if (caller.role === 'student') {
        if (classId && String(classId) !== caller.classId) {
          return res.status(403).json({ error: 'Access denied: you can only view study materials for your enrolled class.' });
        }
        if (divisionId && String(divisionId) !== 'all' && String(divisionId) !== caller.divisionId) {
          return res.status(403).json({ error: 'Access denied: you can only view study materials for your enrolled division.' });
        }
      } else if (caller.role === 'teacher') {
        if (classId && !canTeacherAccessClass(caller, String(classId))) {
          return res.status(403).json({ error: 'Access denied: you are not assigned to this class.' });
        }
      }
      const linkedChildIds = caller.role === 'parent' ? await repos.userAuth.getLinkedChildIds(caller.id) : [];
      const list = await repos.communications.listStudyMaterials(
        {
          classId: classId ? String(classId) : undefined,
          divisionId: divisionId ? String(divisionId) : undefined,
        },
        undefined,
        {
          id: caller.id,
          role: caller.role,
          linkedChildIds,
        }
      );
      const hydratedMaterials = await hydratePgMaterials(list);
      const { items, pagination } = paginateArray(hydratedMaterials, req);
      return res.json({ materials: items, pagination, total: pagination.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { classId, divisionId } = req.query;
  const caller = req.user;
  let list = studyMaterials;

  if (caller.role === 'student') {
    if (classId && String(classId) !== caller.classId) {
      return res.status(403).json({ error: 'Access denied: you can only view study materials for your enrolled class.' });
    }
    if (divisionId && String(divisionId) !== 'all' && String(divisionId) !== caller.divisionId) {
      return res.status(403).json({ error: 'Access denied: you can only view study materials for your enrolled division.' });
    }
    list = list.filter(
      (m) =>
        m.classId === caller.classId &&
        (!m.divisionId || m.divisionId === 'all' || m.divisionId === caller.divisionId)
    );
  } else if (caller.role === 'parent') {
    const childStudents = users.filter((u) => u.role === 'student' && canParentAccessStudent(caller, u));
    if (classId && !childStudents.some((ch) => ch.classId === String(classId))) {
      return res.status(403).json({ error: 'Access denied: requested class does not match any of your linked children.' });
    }
    list = list.filter((m) =>
      childStudents.some(
        (ch) =>
          m.classId === ch.classId &&
          (!m.divisionId || m.divisionId === 'all' || m.divisionId === ch.divisionId)
      )
    );
  } else if (caller.role === 'teacher') {
    if (classId && !canTeacherAccessClass(caller, String(classId))) {
      return res.status(403).json({ error: 'Access denied: you are not assigned to this class.' });
    }
    list = list.filter((m) => canTeacherAccessClass(caller, m.classId));
  }

  if (classId) {
    list = list.filter((m) => m.classId === classId);
  }
  if (divisionId) {
    list = list.filter((m) => m.divisionId === divisionId);
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ materials: items, pagination, total: pagination.total });
});

app.post('/api/teacher/materials', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { title, description, subjectId, classId, divisionId, type, url, fileName, fileSize } = req.body;
      if (!title || !subjectId || !classId || !divisionId || !url) {
        return res.status(400).json({ error: 'Missing required study material fields' });
      }
      if (req.user.role === 'teacher' && !canTeacherAccessClass(req.user, String(classId))) {
        return res.status(403).json({ error: 'You are only authorized to upload study materials for your assigned classes.' });
      }
      const repos = runtimeStorage.getRepositories();
      const [allSubj, allCls, allDiv] = await Promise.all([
        repos.academicStructure.listSubjects(),
        repos.academicStructure.listClasses(),
        repos.academicStructure.listDivisions(),
      ]);
      const subj = allSubj.find((s) => s.id === subjectId);
      const cls = allCls.find((c) => c.id === classId);
      const div = allDiv.find((d) => d.id === divisionId);
      const newMat = await repos.communications.createStudyMaterial(
        {
          id: `mat-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
          title,
          description: description || '',
          subjectId,
          classId,
          divisionId,
          teacherId: req.user.id,
          type: type === 'link' ? 'link' : 'file',
          url,
          fileName: fileName || (type === 'file' ? `${title.replace(/\s+/g, '_')}.pdf` : undefined),
          fileSize: fileSize || (type === 'file' ? '2.1 MB' : undefined),
          createdAt: new Date().toISOString(),
        },
        undefined,
        { id: req.user.id, role: req.user.role as 'teacher' | 'superadmin' }
      );
      return res.status(201).json({
        message: 'Study material uploaded',
        material: {
          ...newMat,
          subjectName: subj?.name || 'Subject Material',
          className: cls?.name || 'Standard 10',
          divisionName: div?.name || 'Division A',
          teacherName: req.user.name,
        },
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { title, description, subjectId, classId, divisionId, type, url, fileName, fileSize } = req.body;
  if (!title || !subjectId || !classId || !divisionId || !url) {
    return res.status(400).json({ error: 'Missing required study material fields' });
  }

  if (req.user.role === 'teacher' && !canTeacherAccessClass(req.user, String(classId))) {
    return res.status(403).json({ error: 'You are only authorized to upload study materials for your assigned classes.' });
  }

  const subj = subjects.find((s) => s.id === subjectId);
  const cls = classes.find((c) => c.id === classId);
  const div = divisions.find((d) => d.id === divisionId);

  const newMat = {
    id: `mat-${Date.now()}`,
    title,
    description: description || '',
    subjectId,
    subjectName: subj?.name || 'Subject Material',
    classId,
    className: cls?.name || 'Standard 10',
    divisionId,
    divisionName: div?.name || 'Division A',
    teacherId: req.user.id,
    teacherName: req.user.name,
    type: type || 'file',
    url,
    fileName: fileName || (type === 'file' ? `${title.replace(/\s+/g, '_')}.pdf` : undefined),
    fileSize: fileSize || (type === 'file' ? '2.1 MB' : undefined),
    createdAt: new Date().toISOString(),
  };

  studyMaterials.unshift(newMat);
  saveStateToDisk();
  res.status(201).json({ message: 'Study material uploaded', material: newMat });
});

app.delete('/api/teacher/materials/:id', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const deleted = await runtimeStorage.getRepositories().communications.deleteStudyMaterial(
        req.params.id,
        undefined,
        { id: req.user.id, role: req.user.role as 'teacher' | 'superadmin' }
      );
      if (!deleted) {
        return res.status(404).json({ error: 'Study material not found' });
      }
      return res.json({ message: 'Material removed' });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const material = studyMaterials.find((m) => m.id === id);
  if (!material) {
    return res.status(404).json({ error: 'Study material not found' });
  }
  if (req.user.role === 'teacher' && (material.teacherId !== req.user.id || !canTeacherAccessClass(req.user, material.classId))) {
    return res.status(403).json({ error: 'Unauthorized: you can only delete your own study materials within assigned classes' });
  }
  studyMaterials = studyMaterials.filter((m) => m.id !== id);
  saveStateToDisk();
  res.json({ message: 'Material removed' });
});

// ==========================================
// STUDENT TESTING ENGINE & ANTI-CHEATING
// ==========================================

// Student gets exams available for their class & division
app.get('/api/student/exams', requireAuth, requireRole('student'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const student = req.user;
      const repos = runtimeStorage.getRepositories();
      const [allExamsRes, studentSubsRes, studentAttemptsRes, allParentsRes] = await Promise.all([
        repos.exams.listExams({ status: 'published' }, { page: 1, limit: 1000 }),
        repos.attemptsAndSubmissions.listSubmissions({ studentId: student.id }, { page: 1, limit: 1000 }),
        repos.attemptsAndSubmissions.listAttempts({ studentId: student.id }, { page: 1, limit: 1000 }),
        repos.userAuth.listUsers({ role: 'parent' }, { page: 1, limit: 1000 }),
      ]);
      const eligibleExams = allExamsRes.items.filter((e) => {
        const { matchesClass, matchesDiv } = doesExamMatchStudent(e, student);
        return matchesClass && matchesDiv && e.status === 'published';
      });
      const hydratedEligible = await hydratePgExams(eligibleExams);
      const studentSubmissions = studentSubsRes.items.filter((s) => !s.rescheduled && !s.deleted);
      const enrichedExams = hydratedEligible.map((e) => {
        const submission = studentSubmissions.find((s) => s.examId === e.id);
        const activeAttempt = studentAttemptsRes.items.find((a) => a.examId === e.id && !a.rescheduled);
        const hasSubmitted = !!submission;
        const isWindowClosed = new Date() > new Date(e.endTime);
        const isWindowOpen = new Date() >= new Date(e.startTime) && !isWindowClosed;
        const attemptTiming = activeAttempt ? getAttemptTiming(e, activeAttempt) : null;
        const isAttemptExpired = Boolean(activeAttempt && (activeAttempt.status === 'expired' || attemptTiming?.isExpired));
        const isAttemptLocked = Boolean(hasSubmitted || isAttemptExpired || activeAttempt?.status === 'completed');
        return {
          ...e,
          questions: undefined,
          hasSubmitted,
          isAttemptLocked,
          isAttemptExpired,
          attemptStatus: activeAttempt?.status || (hasSubmitted ? 'completed' : 'not_started'),
          submissionSummary: submission
            ? {
                score: submission.score,
                totalMarks: submission.totalMarks,
                percentage: submission.percentage,
                passed: submission.passed,
                evaluationStatus: submission.evaluationStatus || 'evaluated',
                bonusPointsAwarded: submission.bonusPointsAwarded,
                cheatingFlagged: submission.cheatingFlagged,
                submittedAt: submission.submittedAt,
              }
            : null,
          isWindowClosed,
          isWindowOpen,
          canReview: hasSubmitted && isWindowClosed,
        };
      });
      const linkedParentUser = allParentsRes.items.find((u) => u.id === student.parentId);
      const linkedParent = linkedParentUser
        ? {
            id: linkedParentUser.id,
            name: linkedParentUser.name,
            email: linkedParentUser.email,
            phone: linkedParentUser.phone || null,
            relationship: 'Primary Guardian',
            username: linkedParentUser.username,
          }
        : null;
      const totalExams = studentSubmissions.length;
      const avgScore =
        totalExams > 0
          ? Math.round(studentSubmissions.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams)
          : 0;
      return res.json({
        exams: enrichedExams,
        metrics: {
          averageScore: avgScore,
          completedCount: totalExams,
          pendingCount: enrichedExams.filter((e) => !e.hasSubmitted && !e.isWindowClosed).length,
          bonusPoints: student.bonusPoints || 0,
        },
        linkedParent,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const student = req.user;

  // Filter exams for student's class and division
  const eligibleExams = exams.filter((e) => {
    const { matchesClass, matchesDiv } = doesExamMatchStudent(e, student);
    return matchesClass && matchesDiv && e.status === 'published';
  });

  const studentSubmissions = getActiveSubmissions().filter((s) => s.studentId === student.id);

  const enrichedExams = eligibleExams.map((e) => {
    const submission = studentSubmissions.find((s) => s.examId === e.id);
    const activeAttempt = getActiveExamAttempt(e.id, student.id);
    const hasSubmitted = !!submission;
    const isWindowClosed = new Date() > new Date(e.endTime);
    const isWindowOpen = new Date() >= new Date(e.startTime) && !isWindowClosed;
    const attemptTiming = activeAttempt ? getAttemptTiming(e, activeAttempt) : null;
    const isAttemptExpired = Boolean(activeAttempt && (activeAttempt.status === 'expired' || attemptTiming?.isExpired));
    const isAttemptLocked = Boolean(hasSubmitted || isAttemptExpired || activeAttempt?.status === 'completed');

    return {
      ...e,
      questions: undefined, // Do not expose questions in listing
      hasSubmitted,
      isAttemptLocked,
      isAttemptExpired,
      attemptStatus: activeAttempt?.status || (hasSubmitted ? 'completed' : 'not_started'),
      submissionSummary: submission
        ? {
            score: submission.score,
            totalMarks: submission.totalMarks,
            percentage: submission.percentage,
            passed: submission.passed,
            evaluationStatus: submission.evaluationStatus || 'evaluated',
            bonusPointsAwarded: submission.bonusPointsAwarded,
            cheatingFlagged: submission.cheatingFlagged,
            submittedAt: submission.submittedAt,
          }
        : null,
      isWindowClosed,
      isWindowOpen,
      canReview: hasSubmitted && isWindowClosed, // LOCKED until entire window closes!
    };
  });

  // Find linked parent information
  const linkedParentUser = users.find((u) => 
    u.role === 'parent' && (u.id === student.parentId || (u.childrenIds && u.childrenIds.includes(student.id)))
  );

  const linkedParent = linkedParentUser ? {
    id: linkedParentUser.id,
    name: linkedParentUser.name,
    email: linkedParentUser.email,
    phone: linkedParentUser.phone || null,
    relationship: 'Primary Guardian',
    username: linkedParentUser.username,
  } : null;

  // Calculate average percentage and academic standing
  const totalExams = studentSubmissions.length;
  const avgScore = totalExams > 0
    ? Math.round(studentSubmissions.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams)
    : (student.bonusPoints ? Math.min(100, Math.round(student.bonusPoints / 3)) : 85);

  let assignedTier = academicConfig.standingTiers[academicConfig.standingTiers.length - 1];
  for (const tier of academicConfig.standingTiers) {
    if (avgScore >= tier.minAveragePercentage) {
      assignedTier = tier;
      break;
    }
  }

  // Calculate test badges
  const earnedTestBadges: any[] = [];
  studentSubmissions.forEach((subm) => {
    academicConfig.testBadges.forEach((rule) => {
      if (subm.percentage >= rule.minPercentage) {
        earnedTestBadges.push({
          ruleId: rule.id,
          name: rule.name,
          examTitle: subm.examTitle,
          percentage: subm.percentage,
          iconName: rule.iconName,
        });
      }
    });
  });

  // Calculate overall badges
  const earnedOverallBadges: any[] = [];
  academicConfig.overallBadges.forEach((rule) => {
    if (rule.criteriaType === 'bonusPoints' && (student.bonusPoints || 0) >= rule.thresholdValue) {
      earnedOverallBadges.push(rule);
    } else if (rule.criteriaType === 'averageScore' && avgScore >= rule.thresholdValue) {
      earnedOverallBadges.push(rule);
    }
  });

  const { items: paginatedExams, pagination } = paginateArray(enrichedExams, req);

  res.json({ 
    exams: paginatedExams, 
    pagination,
    total: pagination.total,
    student: {
      ...publicUser(student),
      linkedParent,
      averagePercentage: avgScore,
      academicStanding: assignedTier,
      earnedTestBadges,
      earnedOverallBadges,
    },
    linkedParent,
    academicStanding: assignedTier,
    badges: {
      testBadges: earnedTestBadges,
      overallBadges: earnedOverallBadges,
    }
  });
});

app.get('/api/student/profile', requireAuth, requireRole('student'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const student = req.user;
      const repos = runtimeStorage.getRepositories();
      const [parentIds, subsRes, pgClasses, pgDivisions, pgCfg] = await Promise.all([
        repos.userAuth.getLinkedParentIds(student.id),
        repos.attemptsAndSubmissions.listSubmissions({ studentId: student.id }, { page: 1, limit: 1000 }),
        repos.academicStructure.listClasses(true),
        repos.academicStructure.listDivisions(undefined, true),
        repos.academicStructure.getAcademicConfig(),
      ]);
      const linkedParentUser = parentIds.length > 0 ? await repos.userAuth.findById(parentIds[0]) : null;
      const studentSubmissions = subsRes.items.filter((s) => !s.rescheduled && !s.deleted);
      const totalExams = studentSubmissions.length;
      const avgScore = totalExams > 0
        ? Math.round(studentSubmissions.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams)
        : (student.bonusPoints ? Math.min(100, Math.round(student.bonusPoints / 3)) : 85);
      const cfg: any = pgCfg && Object.keys(pgCfg).length > 0 ? pgCfg : academicConfig;
      const standingTiers = Array.isArray(cfg.standingTiers) ? cfg.standingTiers : academicConfig.standingTiers;
      const testBadges = Array.isArray(cfg.testBadges) ? cfg.testBadges : academicConfig.testBadges;
      const overallBadges = Array.isArray(cfg.overallBadges) ? cfg.overallBadges : academicConfig.overallBadges;
      let assignedTier = standingTiers[standingTiers.length - 1];
      for (const tier of standingTiers) {
        if (avgScore >= tier.minAveragePercentage) {
          assignedTier = tier;
          break;
        }
      }
      const earnedTestBadges: any[] = [];
      studentSubmissions.forEach((subm) => {
        testBadges.forEach((rule: any) => {
          if (subm.percentage >= rule.minPercentage) {
            earnedTestBadges.push({ ruleId: rule.id, name: rule.name, percentage: subm.percentage, iconName: rule.iconName });
          }
        });
      });
      const earnedOverallBadges = overallBadges.filter((rule: any) =>
        (rule.criteriaType === 'bonusPoints' && (student.bonusPoints || 0) >= rule.thresholdValue) ||
        (rule.criteriaType === 'averageScore' && avgScore >= rule.thresholdValue)
      );
      const studentClass = pgClasses.find((c) => c.id === student.classId);
      const studentDiv = pgDivisions.find((d) => d.id === student.divisionId);
      return res.json({
        student: {
          ...publicUser(student),
          className: studentClass?.name || null,
          divisionName: studentDiv?.name || null,
          averagePercentage: avgScore,
          academicStanding: assignedTier,
        },
        linkedParent: linkedParentUser
          ? {
              id: linkedParentUser.id,
              name: linkedParentUser.name,
              email: linkedParentUser.email,
              phone: linkedParentUser.phone || null,
              relationship: 'Primary Guardian',
              username: linkedParentUser.username,
            }
          : null,
        academicStanding: assignedTier,
        earnedTestBadges,
        earnedOverallBadges,
        totalSubmissions: totalExams,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const student = req.user;

  const linkedParentUser = users.find((u) => 
    u.role === 'parent' && (u.id === student.parentId || (u.childrenIds && u.childrenIds.includes(student.id)))
  );

  const studentSubmissions = getActiveSubmissions().filter((s) => s.studentId === student.id);
  const totalExams = studentSubmissions.length;
  const avgScore = totalExams > 0
    ? Math.round(studentSubmissions.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams)
    : (student.bonusPoints ? Math.min(100, Math.round(student.bonusPoints / 3)) : 85);

  let assignedTier = academicConfig.standingTiers[academicConfig.standingTiers.length - 1];
  for (const tier of academicConfig.standingTiers) {
    if (avgScore >= tier.minAveragePercentage) {
      assignedTier = tier;
      break;
    }
  }

  const earnedTestBadges: any[] = [];
  studentSubmissions.forEach((subm) => {
    academicConfig.testBadges.forEach((rule) => {
      if (subm.percentage >= rule.minPercentage) {
        earnedTestBadges.push({
          ruleId: rule.id,
          name: rule.name,
          examTitle: subm.examTitle,
          percentage: subm.percentage,
          iconName: rule.iconName,
        });
      }
    });
  });

  const earnedOverallBadges: any[] = [];
  academicConfig.overallBadges.forEach((rule) => {
    if (rule.criteriaType === 'bonusPoints' && (student.bonusPoints || 0) >= rule.thresholdValue) {
      earnedOverallBadges.push(rule);
    } else if (rule.criteriaType === 'averageScore' && avgScore >= rule.thresholdValue) {
      earnedOverallBadges.push(rule);
    }
  });

  const studentClass = classes.find((c) => c.id === student.classId);
  const studentDiv = divisions.find((d) => d.id === student.divisionId);

  res.json({
    student: {
      ...publicUser(student),
      className: studentClass?.name || null,
      divisionName: studentDiv?.name || null,
      averagePercentage: avgScore,
      academicStanding: assignedTier,
    },
    linkedParent: linkedParentUser ? {
      id: linkedParentUser.id,
      name: linkedParentUser.name,
      email: linkedParentUser.email,
      phone: linkedParentUser.phone || null,
      relationship: 'Primary Guardian',
      username: linkedParentUser.username,
    } : null,
    academicStanding: assignedTier,
    badges: {
      testBadges: earnedTestBadges,
      overallBadges: earnedOverallBadges,
    }
  });
});

// Student begins test: secure delivery (STRIPS correct answers & explanations!)
app.get('/api/exams/:id/take', requireAuth, requireRole('student'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const student = req.user;
      const repos = runtimeStorage.getRepositories();
      const exam = await repos.exams.findById(id);
      if (!exam) return res.status(404).json({ error: 'Exam not found' });

      const existingSub = await repos.attemptsAndSubmissions.findActiveSubmission(exam.id, student.id);
      const { matchesClass, matchesDiv } = doesExamMatchStudent(exam, student);
      if (exam.status !== 'published') {
        return res.status(403).json({ error: 'This examination is not currently published.', locked: true });
      }
      if (!matchesClass || !matchesDiv) {
        return res.status(403).json({ error: 'This examination is not assigned to your class or division.', locked: true });
      }
      if (existingSub) {
        return res.status(403).json({ error: 'You have already submitted this examination.', locked: true });
      }
      const now = new Date();
      if (now < new Date(exam.startTime)) {
        return res.status(403).json({ error: 'This examination has not started yet.', locked: true });
      }
      if (now > new Date(exam.endTime)) {
        return res.status(403).json({ error: 'The examination window has closed.', locked: true });
      }

      let attempt = await repos.attemptsAndSubmissions.createOrGetAttempt({
        id: `att-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        examId: exam.id,
        studentId: student.id,
        startedAt: now.toISOString(),
        savedAnswers: {},
        serverViolationCount: 0,
        processedEventIds: [],
        status: 'in_progress',
        rescheduled: false,
      });

      const timing = getAttemptTiming(exam, attempt, now.getTime());
      const serverViolationCount = Number(attempt.serverViolationCount) || 0;
      if (attempt.status === 'completed' || attempt.status === 'expired' || timing.isExpired) {
        if (attempt.status === 'in_progress' && timing.isExpired) {
          const expiredAttempt = await repos.attemptsAndSubmissions.markAttemptExpired(attempt.id);
          if (expiredAttempt) attempt = expiredAttempt;
        }
        return res.status(403).json({
          error:
            attempt.status === 'completed'
              ? 'Exam attempt is already completed.'
              : 'Your personal examination timer has expired. This attempt is now locked.',
          locked: true,
          expired: true,
          withinGrace: attempt.status !== 'completed' && !timing.isBeyondGrace,
          attemptStatus: attempt.status === 'completed' ? 'completed' : 'expired',
          remainingSeconds: 0,
          serverViolationCount,
          attempt: {
            id: attempt.id,
            startedAt: attempt.startedAt,
            savedAnswers: attempt.savedAnswers || {},
            remainingSeconds: 0,
            serverViolationCount,
            status: attempt.status === 'completed' ? 'completed' : 'expired',
          },
        });
      }

      const sanitizedQuestions = (exam.questions || []).map((q: any) => {
        const canonicalType = normalizeQuestionType(q.type, 'single') || q.type;
        return {
          id: q.id,
          text: q.text,
          type: canonicalType,
          options: safeOptionsArray(q.options),
          points: getQuestionPoints(q, 1),
          imageUrl: q.imageUrl,
        };
      });

      return res.json({
        exam: {
          id: exam.id,
          title: exam.title,
          description: exam.description,
          subjectId: exam.subjectId,
          classId: exam.classId,
          divisionId: exam.divisionId,
          teacherId: exam.teacherId,
          durationMinutes: timing.durationMinutes,
          totalMarks: exam.totalMarks,
          passingScore: exam.passingScore,
          endTime: exam.endTime,
          questions: sanitizedQuestions,
        },
        questions: sanitizedQuestions,
        attempt: {
          id: attempt.id,
          startedAt: attempt.startedAt,
          savedAnswers: attempt.savedAnswers || {},
          remainingSeconds: timing.remainingSeconds,
          serverViolationCount,
          status: attempt.status,
        },
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const student = req.user;

  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });

  const check = canStudentTakeExam(student, exam);
  if (!check.allowed) {
    return res.status(check.status).json({ error: check.error, locked: check.status === 403 });
  }

  // Record exam start attempt or resume existing active attempt
  let attempt = getActiveExamAttempt(exam.id, student.id);
  const now = new Date();
  if (!attempt) {
    attempt = {
      id: `att-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      examId: exam.id,
      studentId: student.id,
      startedAt: now.toISOString(),
      savedAnswers: {},
      serverViolationCount: 0,
      processedEventIds: [],
      status: 'in_progress',
    };
    examAttempts.push(attempt);
    saveStateToDisk();
  }

  // Server-authoritative timer: min(startedAt + durationMinutes, endTime)
  const timing = getAttemptTiming(exam, attempt, now.getTime());
  const serverViolationCount = Math.max(
    Number(attempt.serverViolationCount) || 0,
    getExamCheatingAuditsForAttempt(student.id, exam.id, attempt.id).length
  );

  if (attempt.status === 'completed' || attempt.status === 'expired' || timing.isExpired) {
    if (attempt.status === 'in_progress' && timing.isExpired) {
      attempt.status = 'expired';
      attempt.expiredAt = now.toISOString();
      saveStateToDisk();
    }
    return res.status(403).json({
      error:
        attempt.status === 'completed'
          ? 'Exam attempt is already completed.'
          : 'Your personal examination timer has expired. This attempt is now locked.',
      locked: true,
      expired: true,
      withinGrace: attempt.status !== 'completed' && !timing.isBeyondGrace,
      attemptStatus: attempt.status === 'completed' ? 'completed' : 'expired',
      remainingSeconds: 0,
      serverViolationCount,
      attempt: {
        id: attempt.id,
        startedAt: attempt.startedAt,
        savedAnswers: attempt.savedAnswers || {},
        remainingSeconds: 0,
        serverViolationCount,
        status: attempt.status === 'completed' ? 'completed' : 'expired',
      },
    });
  }

  // Security: STRIP correctAnswer and explanation from questions before sending to student browser!
  const sanitizedQuestions = (exam.questions || []).map((q: any) => {
    const canonicalType = normalizeQuestionType(q.type, 'single') || q.type;
    return {
      id: q.id,
      text: q.text,
      type: canonicalType,
      options: safeOptionsArray(q.options),
      points: getQuestionPoints(q, 1),
      imageUrl: q.imageUrl,
    };
  });

  res.json({
    exam: {
      id: exam.id,
      title: exam.title,
      description: exam.description,
      subjectName: exam.subjectName,
      className: exam.className,
      divisionName: exam.divisionName,
      teacherName: exam.teacherName,
      durationMinutes: timing.durationMinutes,
      totalMarks: exam.totalMarks,
      passingScore: exam.passingScore,
      endTime: exam.endTime,
      questions: sanitizedQuestions,
    },
    questions: sanitizedQuestions,
    attempt: {
      id: attempt.id,
      startedAt: attempt.startedAt,
      savedAnswers: attempt.savedAnswers || {},
      remainingSeconds: timing.remainingSeconds,
      serverViolationCount,
      status: attempt.status,
    },
  });
});

// Autosave exam answers endpoint (only while attempt is in progress, not expired, and exam not submitted)
app.put('/api/exams/:id/attempt/answers', requireAuth, requireRole('student'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const { answers } = req.body;
      const student = req.user;
      if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
        return res.status(400).json({ error: 'answers object is required.' });
      }
      const repos = runtimeStorage.getRepositories();
      const exam = await repos.exams.findById(id);
      if (!exam) return res.status(404).json({ error: 'Exam not found' });
      const { matchesClass, matchesDiv } = doesExamMatchStudent(exam, student);
      if (exam.status !== 'published' || !matchesClass || !matchesDiv) {
        return res.status(403).json({ error: 'Not authorized to access this exam.', locked: true });
      }
      const existingSub = await repos.attemptsAndSubmissions.findActiveSubmission(exam.id, student.id);
      if (existingSub) {
        return res.status(403).json({ error: 'You have already submitted this examination.', locked: true });
      }
      const attempt = await repos.attemptsAndSubmissions.createOrGetAttempt({
        id: `att-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        examId: id,
        studentId: student.id,
        startedAt: new Date().toISOString(),
        savedAnswers: {},
        serverViolationCount: 0,
        processedEventIds: [],
        status: 'in_progress',
        rescheduled: false,
      });
      if (attempt.status === 'completed') {
        return res.status(400).json({ error: 'Exam attempt is already closed.', locked: true, attemptStatus: 'completed' });
      }
      const timing = getAttemptTiming(exam, attempt, Date.now());
      if (attempt.status === 'expired' || timing.isExpired) {
        return res.status(403).json({
          error: 'Your personal examination timer has expired. Further answer updates are not permitted.',
          locked: true,
          expired: true,
          attemptStatus: 'expired',
        });
      }
      const updatedAttempt = await repos.attemptsAndSubmissions.saveAttemptAnswers(
        attempt.id,
        answers,
        undefined,
        { studentId: student.id, now: new Date() }
      );
      return res.json({
        success: true,
        savedAt: new Date().toISOString(),
        remainingSeconds: timing.remainingSeconds,
        answerCount: Object.keys(updatedAttempt?.savedAnswers || {}).length,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const { answers } = req.body;
  const student = req.user;

  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
    return res.status(400).json({ error: 'answers object is required.' });
  }

  const exam = exams.find((e) => e.id === id);
  const eligibility = canStudentTakeExam(student, exam);
  if (!eligibility.allowed) {
    return res.status(eligibility.status).json({ error: eligibility.error, locked: eligibility.status === 403 });
  }

  let attempt = getActiveExamAttempt(id, student.id);
  if (!attempt) {
    attempt = {
      id: `att-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      examId: id,
      studentId: student.id,
      startedAt: new Date().toISOString(),
      savedAnswers: {},
      serverViolationCount: 0,
      processedEventIds: [],
      status: 'in_progress',
    };
    examAttempts.push(attempt);
  }

  if (attempt.status === 'completed') {
    return res.status(400).json({ error: 'Exam attempt is already closed.', locked: true, attemptStatus: 'completed' });
  }

  const timing = getAttemptTiming(exam, attempt, Date.now());
  if (attempt.status === 'expired' || timing.isExpired) {
    return res.status(403).json({
      error: 'Your personal examination timer has expired. Further answer updates are not permitted.',
      locked: true,
      expired: true,
      attemptStatus: 'expired',
    });
  }

  attempt.savedAnswers = { ...(attempt.savedAnswers || {}), ...answers };
  attempt.updatedAt = new Date().toISOString();

  saveStateToDisk();

  res.json({
    success: true,
    savedAt: attempt.updatedAt,
    remainingSeconds: timing.remainingSeconds,
    answerCount: Object.keys(attempt.savedAnswers).length,
  });
});

// Student Submits Exam -> Instant Server Auto-Grading & Anti-Cheating Enforcement
app.post('/api/exams/:id/submit', requireAuth, requireRole('student'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const { answers, cheatingLog } = req.body;
      const student = req.user;
      const idempotencyKey = (req.headers['idempotency-key'] as string) || (req.body?.idempotencyKey as string);
      const repos = runtimeStorage.getRepositories();
      const exam = await repos.exams.findById(id);
      if (!exam) return res.status(404).json({ error: 'Exam not found' });

      if (idempotencyKey) {
        const existing = await repos.attemptsAndSubmissions.findByIdempotencyKey(exam.id, student.id, idempotencyKey);
        if (existing) {
          return res.status(200).json({
            message: 'Submission replayed idempotently',
            score: existing.score,
            totalMarks: existing.totalMarks,
            percentage: existing.percentage,
            passed: existing.passed,
            submission: existing,
            result: {
              score: existing.score,
              totalMarks: existing.totalMarks,
              percentage: existing.percentage,
              passed: existing.passed,
              bonusPointsAwarded: existing.bonusPointsAwarded,
              cheatingFlagged: existing.cheatingFlagged,
            },
            idempotentReplay: true,
          });
        }
      }

      const { matchesClass, matchesDiv } = doesExamMatchStudent(exam, student);
      if (exam.status !== 'published' || !matchesClass || !matchesDiv) {
        return res.status(403).json({ error: 'Not authorized to submit this examination.', locked: true });
      }
      const alreadySubmitted = await repos.attemptsAndSubmissions.findActiveSubmission(exam.id, student.id);
      if (alreadySubmitted) {
        return res.status(409).json({ error: 'You have already submitted this examination.', submission: alreadySubmitted });
      }
      const attempt = await repos.attemptsAndSubmissions.getActiveAttempt(exam.id, student.id);
      const effectiveAnswers =
        answers && typeof answers === 'object' && !Array.isArray(answers)
          ? { ...(attempt?.savedAnswers || {}), ...answers }
          : { ...(attempt?.savedAnswers || {}) };

      const questions = Array.isArray(exam.questions) ? exam.questions : [];
      let score = 0;
      let totalMarks = 0;
      let hasSubjectiveQuestions = false;
      const questionEvaluations: Record<string, any> = {};
      questions.forEach((q: any) => {
        const ans = effectiveAnswers[q.id];
        const evalRes = gradeQuestionResponse(q, ans);
        totalMarks += evalRes.maxPoints;
        score += evalRes.awardedPoints;
        if (evalRes.pendingManual) hasSubjectiveQuestions = true;
        questionEvaluations[q.id] = {
          canonicalType: evalRes.canonicalType,
          maxPoints: evalRes.maxPoints,
          awardedPoints: evalRes.awardedPoints,
          isCorrect: evalRes.isCorrect,
          pendingManual: evalRes.pendingManual,
        };
      });

      const clampedScore = totalMarks > 0 ? Math.max(0, Math.min(totalMarks, Math.round(score * 100) / 100)) : 0;
      const percentage = totalMarks > 0 && Number.isFinite(clampedScore) ? Math.max(0, Math.min(100, Math.round((clampedScore / totalMarks) * 100))) : 0;
      const rawPassScore = exam.passingScore !== undefined && exam.passingScore !== null ? Number(exam.passingScore) : 40;
      const effectivePassingScore = Number.isFinite(rawPassScore) ? rawPassScore : 40;
      const evaluationStatus = hasSubjectiveQuestions ? 'pending_manual' : 'evaluated';
      const passed: boolean | null = hasSubjectiveQuestions ? null : percentage >= effectivePassingScore;
      const bonusAwarded = hasSubjectiveQuestions ? 0 : percentage;
      const clientViolationCount = Math.max(0, Number(cheatingLog?.violationCount) || 0);
      const violationCount = Math.max(Number(attempt?.serverViolationCount) || 0, clientViolationCount);
      const cheatingFlagged = violationCount >= 3 || cheatingLog?.cheatingFlagged === true;
      const submittedIso = new Date().toISOString();

      const created = await repos.attemptsAndSubmissions.createSubmission(
        {
          id: `subm-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
          examId: exam.id,
          studentId: student.id,
          classId: exam.classId,
          divisionId: exam.divisionId,
          answers: effectiveAnswers,
          questionEvaluations,
          evaluationStatus,
          status: hasSubjectiveQuestions ? 'pending_evaluation' : 'evaluated',
          manualGrades: {},
          feedback: {},
          score: clampedScore,
          totalMarks,
          percentage,
          passed,
          bonusPointsAwarded: bonusAwarded,
          bonusPointsReversed: false,
          submittedAt: submittedIso,
          cheatingFlagged,
          cheatingDetails: {
            violationCount,
            blurTimestamps: cheatingLog?.blurTimestamps || [],
            reason: cheatingFlagged
              ? `Exceeded 2 window blur warnings (Total ${violationCount} focus losses detected). Exam force-submitted.`
              : violationCount > 0
              ? `${violationCount} minor focus loss warnings logged.`
              : 'Clean session with no tab switches.',
          },
          rescheduled: false,
          deleted: false,
          idempotencyKey: idempotencyKey || null,
        },
        undefined,
        { now: new Date(), enforceDeadline: true }
      );

      if (cheatingFlagged || violationCount > 0) {
        await repos.attemptsAndSubmissions.recordCheatingAudit({
          id: `cht-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
          attemptId: attempt?.id || null,
          superseded: false,
          timestamp: submittedIso,
          studentId: student.id,
          studentName: student.name,
          studentRollNo: student.rollNo || 'NRES-ST-001',
          examId: exam.id,
          examTitle: exam.title,
          violationCount,
          actionTaken: cheatingFlagged ? 'Flagged & Force-Submitted' : violationCount === 2 ? 'Warning 2' : 'Warning 1',
          details: cheatingFlagged
            ? 'Exceeded 2 window blur warnings. Force-submitted with malpractice cheating flag.'
            : `${violationCount} window focus losses recorded during exam session.`,
        });
      }

      const [hydratedCreated] = await hydratePgSubmissions([created]);
      const honorsUpdate = await syncAndGetStudentHonors(student.id).catch(() => null);
      await recordPlatformAudit({
        actorId: student.id,
        actorRole: 'student',
        action: 'exam_submitted',
        targetType: 'submission',
        targetId: created.id,
        details: { examId: exam.id, percentage: created.percentage, passed: created.passed },
      });
      await notifyStudentExamEvent(exam, student, 'submitted', created.id);
      if (created.evaluationStatus === 'evaluated') {
        await notifyStudentExamEvent(exam, student, 'results_published', created.id);
      }
      return res.status(201).json({
        message: 'Examination submitted and graded',
        score: created.score,
        totalMarks: created.totalMarks,
        percentage: created.percentage,
        passed: created.passed,
        submission: hydratedCreated,
        honorsSummary: honorsUpdate
          ? {
              earnedBadgesCount: honorsUpdate.earnedBadges.length,
              issuedCertificatesCount: honorsUpdate.issuedCertificates.length,
            }
          : undefined,
        result: {
          score: created.score,
          totalMarks: created.totalMarks,
          percentage: created.percentage,
          passed: created.passed,
          bonusPointsAwarded: created.bonusPointsAwarded,
          cheatingFlagged: created.cheatingFlagged,
        },
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const { answers, cheatingLog } = req.body;
  const student = req.user;
  const idempotencyKey = (req.headers['idempotency-key'] as string) || (req.body?.idempotencyKey as string);

  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });

  const activeSubs = getActiveSubmissions();

  // Safe Idempotent Submission Replay (strictly scoped by authenticated student and active exam submission)
  if (idempotencyKey) {
    const existing = activeSubs.find(
      (s) => (s as any).idempotencyKey === idempotencyKey && s.studentId === student.id && s.examId === exam.id
    );
    if (existing) {
      return res.status(200).json({
        message: 'Submission replayed idempotently',
        score: existing.score,
        totalMarks: existing.totalMarks,
        percentage: existing.percentage,
        passed: existing.passed,
        submission: existing,
        result: {
          score: existing.score,
          totalMarks: existing.totalMarks,
          percentage: existing.percentage,
          passed: existing.passed,
          bonusPointsAwarded: existing.bonusPointsAwarded,
          cheatingFlagged: existing.cheatingFlagged,
        },
        idempotentReplay: true,
      });
    }
  }

  // 1. Check publication status
  if (exam.status !== 'published') {
    return res.status(400).json({ error: 'Cannot submit a non-published or draft examination.' });
  }

  // 2. Check opening window
  const now = new Date();
  if (exam.startTime && now < new Date(exam.startTime)) {
    return res.status(400).json({ error: 'Examination window has not opened yet.' });
  }

  // 3. Check student class and division eligibility
  const { matchesClass, matchesDiv } = doesExamMatchStudent(exam, student);
  if (!matchesClass || !matchesDiv) {
    return res.status(403).json({ error: 'This examination is not assigned to your class and division.' });
  }

  // 4. Check for duplicate submissions & completed attempts
  const alreadySubmitted = activeSubs.find((s) => s.examId === exam.id && s.studentId === student.id);
  if (alreadySubmitted) {
    if (idempotencyKey) {
      return res.status(200).json({
        message: 'Submission replayed idempotently',
        score: alreadySubmitted.score,
        totalMarks: alreadySubmitted.totalMarks,
        percentage: alreadySubmitted.percentage,
        passed: alreadySubmitted.passed,
        submission: alreadySubmitted,
        result: {
          score: alreadySubmitted.score,
          totalMarks: alreadySubmitted.totalMarks,
          percentage: alreadySubmitted.percentage,
          passed: alreadySubmitted.passed,
          bonusPointsAwarded: alreadySubmitted.bonusPointsAwarded,
          cheatingFlagged: alreadySubmitted.cheatingFlagged,
        },
        idempotentReplay: true,
      });
    }
    return res.status(409).json({ error: 'You have already submitted this exam. Duplicate submissions are not permitted.' });
  }

  const attempt = getActiveExamAttempt(exam.id, student.id);
  if (attempt && attempt.status === 'completed') {
    return res.status(409).json({ error: 'Exam attempt is already completed and cannot accept further submissions.', locked: true });
  }

  // 5. Enforce server-authoritative deadline: min(startedAt + durationMinutes, endTime) + explicit 60s grace
  const timing = getAttemptTiming(exam, attempt, now.getTime());
  if (timing.isBeyondGrace) {
    return res.status(403).json({
      error: 'Submission rejected: your personal examination timer and transmission grace window have expired.',
      locked: true,
      expired: true,
    });
  }

  const effectiveAnswers =
    answers !== undefined && answers !== null && typeof answers === 'object' && !Array.isArray(answers)
      ? answers
      : (attempt?.savedAnswers || {});

  // Evaluate answers against master questions using consistent normalized grading
  let score = 0;
  let computedTotal = 0;
  let hasSubjectiveQuestions = false;
  const questionEvaluations: Record<string, any> = {};
  const questions = exam.questions || [];

  questions.forEach((q: any) => {
    const studentAns = effectiveAnswers ? effectiveAnswers[q.id] : undefined;
    const evalRes = gradeQuestionResponse(q, studentAns);
    computedTotal += evalRes.maxPoints;
    if (evalRes.pendingManual) {
      hasSubjectiveQuestions = true;
    } else {
      score += evalRes.awardedPoints;
    }
    questionEvaluations[q.id] = {
      canonicalType: evalRes.canonicalType,
      maxPoints: evalRes.maxPoints,
      awardedPoints: evalRes.awardedPoints,
      isCorrect: evalRes.isCorrect,
      pendingManual: evalRes.pendingManual,
    };
  });

  const totalMarks = questions.length > 0 ? computedTotal : (getQuestionPoints({ points: exam.totalMarks }, 0));
  const clampedScore = totalMarks > 0 ? Math.max(0, Math.min(totalMarks, Math.round(score * 100) / 100)) : 0;
  const percentage = totalMarks > 0 && Number.isFinite(clampedScore) ? Math.max(0, Math.min(100, Math.round((clampedScore / totalMarks) * 100))) : 0;
  const rawPassScore = exam.passingScore !== undefined && exam.passingScore !== null ? Number(exam.passingScore) : 40;
  const effectivePassingScore = Number.isFinite(rawPassScore) ? rawPassScore : 40;
  const evaluationStatus = hasSubjectiveQuestions ? 'pending_manual' : 'evaluated';
  const passed: boolean | null = hasSubjectiveQuestions ? null : (percentage >= effectivePassingScore);

  // Gamification: Bonus points awarded only when evaluation is complete (not while subjective manual grading is pending)
  const bonusAwarded = hasSubjectiveQuestions ? 0 : percentage;
  if (bonusAwarded > 0) {
    student.bonusPoints = (Number(student.bonusPoints) || 0) + bonusAwarded;
  }

  // Cheating inspection: corroborate client log against server-side proctoring records for THIS attempt only
  const serverAuditEntries = getExamCheatingAuditsForAttempt(student.id, exam.id, attempt?.id || null);
  const serverMaxViolation = serverAuditEntries.reduce(
    (maxVal, entry) => Math.max(maxVal, Number(entry.violationCount) || 1),
    Number(attempt?.serverViolationCount) || 0
  );
  const clientViolationCount = Math.max(0, Number(cheatingLog?.violationCount) || 0);
  const violationCount = Math.max(serverMaxViolation, serverAuditEntries.length, clientViolationCount);
  const cheatingFlagged = violationCount >= 3 || cheatingLog?.cheatingFlagged === true;

  if (clientViolationCount > serverMaxViolation && violationCount > 0) {
    cheatingAudits.unshift({
      id: `cht-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      attemptId: attempt?.id || null,
      superseded: false,
      timestamp: new Date().toISOString(),
      studentId: student.id,
      studentName: student.name,
      studentRollNo: student.rollNo || 'NRES-ST-001',
      examId: exam.id,
      examTitle: exam.title,
      violationCount,
      actionTaken: cheatingFlagged ? 'Flagged & Force-Submitted' : violationCount === 2 ? 'Warning 2' : 'Warning 1',
      details: cheatingFlagged
        ? `Exceeded 2 window blur warnings. Force-submitted with malpractice cheating flag.`
        : `${violationCount} window focus losses recorded during exam session.`,
    });
    if (cheatingAudits.length > 500) cheatingAudits.pop();
  }

  const submittedIso = new Date().toISOString();
  const newSubmission = {
    id: `subm-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
    attemptId: attempt?.id || null,
    examId: exam.id,
    examTitle: exam.title,
    subjectName: exam.subjectName,
    studentId: student.id,
    studentName: student.name,
    studentRollNo: student.rollNo || 'NRES-ST-001',
    classId: exam.classId,
    divisionId: exam.divisionId,
    answers: effectiveAnswers,
    questionEvaluations,
    hasSubjectiveQuestions,
    evaluationStatus,
    status: hasSubjectiveQuestions ? 'pending_evaluation' : 'evaluated',
    manualGrades: {},
    score: clampedScore,
    totalMarks,
    percentage,
    passed,
    bonusPointsAwarded: bonusAwarded,
    bonusPointsReversed: false,
    submittedAt: submittedIso,
    cheatingFlagged,
    cheatingDetails: {
      violationCount,
      blurTimestamps: cheatingLog?.blurTimestamps || [],
      reason: cheatingFlagged
        ? `Exceeded 2 window blur warnings (Total ${violationCount} focus losses detected). Exam force-submitted.`
        : violationCount > 0
        ? `${violationCount} minor focus loss warnings logged.`
        : 'Clean session with no tab switches.',
    },
    rescheduled: false,
    idempotencyKey: idempotencyKey || null,
  };

  submissions.unshift(newSubmission);
  if (attempt) {
    attempt.status = 'completed';
    attempt.completedAt = submittedIso;
    attempt.serverViolationCount = violationCount;
  } else {
    examAttempts.push({
      id: `att-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      examId: exam.id,
      studentId: student.id,
      startedAt: submittedIso,
      completedAt: submittedIso,
      savedAnswers: effectiveAnswers,
      serverViolationCount: violationCount,
      processedEventIds: [],
      status: 'completed',
    });
  }
  await notifyStudentExamEvent(exam, student, 'submitted', newSubmission.id);
  if (!hasSubjectiveQuestions) {
    await notifyStudentExamEvent(exam, student, 'results_published', newSubmission.id);
  }
  saveStateToDisk();

  res.status(201).json({
    message: hasSubjectiveQuestions
      ? 'Examination submitted; objective questions graded and subjective responses queued for manual evaluation'
      : 'Examination submitted and auto-graded successfully',
    score: clampedScore,
    totalMarks,
    percentage,
    passed,
    evaluationStatus,
    submission: newSubmission,
    result: {
      score: clampedScore,
      totalMarks,
      percentage,
      passed,
      evaluationStatus,
      hasSubjectiveQuestions,
      bonusPointsAwarded: bonusAwarded,
      newTotalBonusPoints: student.bonusPoints,
      cheatingFlagged,
      violationCount,
      isWindowClosed: new Date() > new Date(exam.endTime),
    },
  });
});

// Student Review: Locked until exam designated time window has entirely closed for all students!
app.get('/api/exams/:id/review', requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const caller = req.user;
      const repos = runtimeStorage.getRepositories();
      const exam = await repos.exams.findById(id);
      if (!exam) return res.status(404).json({ error: 'Exam not found' });

      let submission: any = null;
      if (caller.role === 'student') {
        submission = await repos.attemptsAndSubmissions.findActiveSubmission(id, caller.id);
      } else if (caller.role === 'parent') {
        const studentIdQuery = (req.query.studentId as string) || '';
        const childIds = await repos.userAuth.getLinkedChildIds(caller.id);
        if (studentIdQuery) {
          if (!childIds.includes(studentIdQuery)) {
            return res.status(403).json({ error: 'Access denied: you can only review submissions for your linked children.' });
          }
          submission = await repos.attemptsAndSubmissions.findActiveSubmission(id, studentIdQuery);
        } else {
          for (const cid of childIds) {
            submission = await repos.attemptsAndSubmissions.findActiveSubmission(id, cid);
            if (submission) break;
          }
        }
      } else if (caller.role === 'teacher') {
        const examClassId = exam.classId || '';
        if (exam.teacherId !== caller.id && !canTeacherAccessClass(caller, examClassId)) {
          return res.status(403).json({ error: 'Access denied: you are not authorized to review submissions for this examination.' });
        }
        const studentIdQuery = (req.query.studentId as string) || '';
        if (studentIdQuery) {
          const targetStudent = await repos.userAuth.findById(studentIdQuery);
          if (targetStudent && !canTeacherAccessClass(caller, targetStudent.classId)) {
            return res.status(403).json({ error: 'Access denied: student is outside your assigned classes.' });
          }
          submission = await repos.attemptsAndSubmissions.findActiveSubmission(id, studentIdQuery);
        } else {
          const list = await repos.attemptsAndSubmissions.listSubmissions({ examId: id }, { page: 1, limit: 100 });
          submission = list.items.find((s) => canTeacherAccessClass(caller, s.classId)) || null;
        }
      } else if (caller.role === 'superadmin') {
        const studentIdQuery = (req.query.studentId as string) || '';
        if (studentIdQuery) {
          submission = await repos.attemptsAndSubmissions.findActiveSubmission(id, studentIdQuery);
        } else {
          const list = await repos.attemptsAndSubmissions.listSubmissions({ examId: id }, { page: 1, limit: 1 });
          submission = list.items[0] || null;
        }
      }

      if (!submission) {
        return res.status(404).json({ error: 'No submission record found for this examination.' });
      }
      const isWindowClosed = new Date() > new Date(exam.endTime);
      if ((caller.role === 'student' || caller.role === 'parent') && !isWindowClosed) {
        return res.status(403).json({
          error: 'Exam review is locked until the entire examination window closes.',
          locked: true,
          windowClosesAt: exam.endTime,
        });
      }

      const reviewQuestions = (exam.questions || []).map((q: any) => {
        const studentAnswer = submission.answers?.[q.id] ?? null;
        const evalRes = gradeQuestionResponse(q, studentAnswer, submission.manualGrades?.[q.id]);
        return {
          id: q.id,
          text: q.text,
          type: evalRes.canonicalType,
          options: safeOptionsArray(q.options),
          points: evalRes.maxPoints,
          awardedPoints: evalRes.awardedPoints,
          pendingManual: evalRes.pendingManual,
          studentAnswer,
          correctAnswer: evalRes.canonicalType === 'subjective' ? undefined : q.correctAnswer,
          explanation: q.explanation || null,
          isCorrect: evalRes.isCorrect,
        };
      });

      return res.json({
        exam: {
          id: exam.id,
          title: exam.title,
          subjectId: exam.subjectId,
          classId: exam.classId,
          divisionId: exam.divisionId,
          totalMarks: exam.totalMarks,
          passingScore: exam.passingScore,
          endTime: exam.endTime,
        },
        submission,
        questions: reviewQuestions,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const caller = req.user;

  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: 'Exam not found' });

  const activeSubs = getActiveSubmissions();

  // Locate the relevant active submission based on the caller role
  let submission: any = null;
  if (caller.role === 'student') {
    submission = activeSubs.find((s) => s.examId === id && s.studentId === caller.id);
  } else if (caller.role === 'parent') {
    const studentIdQuery = (req.query.studentId as string) || '';
    if (studentIdQuery) {
      const targetStudent = users.find((u) => u.id === studentIdQuery);
      if (!targetStudent || !canParentAccessStudent(caller, targetStudent)) {
        return res.status(403).json({ error: 'Access denied: you can only review submissions for your linked children.' });
      }
      submission = activeSubs.find((s) => s.examId === id && s.studentId === studentIdQuery);
    } else {
      const childIds = getParentLinkedChildIds(caller);
      submission = activeSubs.find((s) => s.examId === id && childIds.has(s.studentId));
    }
  } else if (caller.role === 'teacher') {
    const examClassId = exam.classId || exam.targetClassId || '';
    if (exam.teacherId !== caller.id && !canTeacherAccessClass(caller, examClassId)) {
      return res.status(403).json({ error: 'Access denied: you are not authorized to review submissions for this examination.' });
    }
    const studentIdQuery = (req.query.studentId as string) || '';
    if (studentIdQuery) {
      const targetStudent = users.find((u) => u.id === studentIdQuery && u.role === 'student');
      if (targetStudent && !canTeacherAccessClass(caller, targetStudent.classId)) {
        return res.status(403).json({ error: 'Access denied: student is outside your assigned classes.' });
      }
      submission = activeSubs.find((s) => s.examId === id && s.studentId === studentIdQuery);
    } else {
      submission = activeSubs.find((s) => s.examId === id && canTeacherAccessClass(caller, s.classId));
    }
  } else if (caller.role === 'superadmin') {
    const studentIdQuery = (req.query.studentId as string) || '';
    submission = studentIdQuery
      ? activeSubs.find((s) => s.examId === id && s.studentId === studentIdQuery)
      : activeSubs.find((s) => s.examId === id);
  }

  if (!submission) {
    return res.status(404).json({ error: 'No submission found for this exam.' });
  }

  // Check if exam window is still open (missing endTime => treat as closed once submitted)
  const nowTime = new Date();
  const hasEndTime = Boolean(exam.endTime);
  const endTime = hasEndTime ? new Date(exam.endTime) : null;
  const isWindowClosed = !hasEndTime || !endTime || isNaN(endTime.getTime()) || nowTime >= endTime;
  const isStaff = caller.role === 'teacher' || caller.role === 'superadmin';
  // force=true is staff-only (never allow students/parents to unlock the answer key early)
  const isForced = isStaff && (req.query.force === 'true' || req.query.force === '1');

  // Only lock if exam window has not closed, caller is not staff, and staff force is not set
  if (!isWindowClosed && !isStaff && !isForced) {
    return res.json({
      locked: true,
      message: 'Detailed answer key and review are locked to prevent early answer sharing until the entire exam window concludes for all students.',
      windowClosesAt: exam.endTime,
      submission: {
        id: submission.id,
        examId: submission.examId,
        studentId: submission.studentId,
        score: submission.score,
        totalMarks: submission.totalMarks,
        percentage: submission.percentage,
        passed: submission.passed,
        submittedAt: submission.submittedAt,
      },
      summary: {
        score: submission.score,
        totalMarks: submission.totalMarks,
        percentage: submission.percentage,
        passed: submission.passed,
        bonusPointsAwarded: submission.bonusPointsAwarded,
      },
    });
  }

  // Window has closed or faculty reviewing: Unlock full review with correct answers, explanations, and student's choices!
  const questionsWithAnswers = (exam.questions || []).map((q: any) => {
    const studentAnswer = submission.answers ? submission.answers[q.id] : undefined;
    const manualGrade =
      submission.manualGrades && typeof submission.manualGrades[q.id] === 'number'
        ? submission.manualGrades[q.id]
        : undefined;
    const evalRes = gradeQuestionResponse(q, studentAnswer, manualGrade);
    return {
      id: q.id,
      text: q.text,
      type: normalizeQuestionType(q.type, 'single') || q.type,
      options: safeOptionsArray(q.options),
      points: getQuestionPoints(q, 1),
      tolerance: q.tolerance,
      imageUrl: q.imageUrl,
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      studentAnswer,
      awardedPoints: evalRes.awardedPoints,
      isCorrect: evalRes.isCorrect,
      pendingManual: evalRes.pendingManual,
      teacherFeedback: submission.feedback ? submission.feedback[q.id] : undefined,
    };
  });

  res.json({
    locked: false,
    examTitle: exam.title,
    subjectName: exam.subjectName,
    submission,
    questions: questionsWithAnswers,
  });
});

// Parent Workflow: Multi-child toggle & queries
app.get('/api/parent/children', requireAuth, requireRole('parent', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      let targetParent: any = req.user;
      if (req.user.role === 'superadmin') {
        const requestedParentId = typeof req.query.parentId === 'string' ? req.query.parentId.trim() : '';
        if (requestedParentId) {
          const explicitParent = await repos.userAuth.findById(requestedParentId);
          if (!explicitParent) {
            return res.status(404).json({ error: 'Selected parent account was not found.' });
          }
          if (explicitParent.role !== 'parent') {
            return res.status(400).json({ error: 'Selected user ID is not a parent account.' });
          }
          targetParent = await hydratePgUserForAuth(explicitParent);
        } else {
          return res.json({ parent: publicUser(req.user), children: [] });
        }
      }
      const childIds = await repos.userAuth.getLinkedChildIds(targetParent.id);
      const [allCls, allDiv, ...childUsers] = await Promise.all([
        repos.academicStructure.listClasses(),
        repos.academicStructure.listDivisions(),
        ...childIds.map((cid) => repos.userAuth.findById(cid)),
      ]);
      const childrenWithClasses = childUsers
        .filter((ch): ch is NonNullable<typeof ch> => Boolean(ch && ch.role === 'student'))
        .map((ch) => {
          const cls = allCls.find((c) => c.id === ch.classId);
          const div = allDiv.find((d) => d.id === ch.divisionId);
          return {
            ...ch,
            className: cls?.name || 'Standard 10',
            divisionName: div?.name || 'Division A',
          };
        });
      return res.json({ parent: publicUser(targetParent), children: childrenWithClasses });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  let targetParent: any = req.user;
  if (req.user.role === 'superadmin') {
    const requestedParentId = typeof req.query.parentId === 'string' ? req.query.parentId.trim() : '';
    if (requestedParentId) {
      const explicitParent = users.find((u) => u.id === requestedParentId);
      if (!explicitParent) {
        return res.status(404).json({ error: 'Selected parent account was not found.' });
      }
      if (explicitParent.role !== 'parent') {
        return res.status(400).json({ error: 'Selected user ID is not a parent account.' });
      }
      targetParent = explicitParent;
    } else {
      return res.json({ parent: publicUser(req.user), children: [] });
    }
  }

  const children = users.filter((u) => u.role === 'student' && canParentAccessStudent(targetParent, u));
  const childrenWithClasses = children.map((ch) => {
    const cls = classes.find((c) => c.id === ch.classId);
    const div = divisions.find((d) => d.id === ch.divisionId);
    return {
      ...publicUser(ch),
      className: cls?.name || 'Standard 10',
      divisionName: div?.name || 'Division A',
    };
  });

  res.json({ parent: publicUser(targetParent), children: childrenWithClasses });
});

app.get('/api/parent/child/:studentId/results', requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { studentId } = req.params;
      const repos = runtimeStorage.getRepositories();
      const student = await repos.userAuth.findById(studentId);
      if (!student) return res.status(404).json({ error: 'Child not found' });

      const callerChildIds = req.user.role === 'parent' ? await repos.userAuth.getLinkedChildIds(req.user.id) : [];
      const allowed =
        req.user.role === 'superadmin' ||
        (req.user.role === 'parent' && callerChildIds.includes(student.id)) ||
        (req.user.role === 'student' && req.user.id === student.id) ||
        (req.user.role === 'teacher' && canTeacherAccessClass(req.user, student.classId));
      if (!allowed) {
        return res.status(403).json({ error: "Access denied: You are not authorized to view this student's records." });
      }

      const [subsRes, allCls, allDiv] = await Promise.all([
        repos.attemptsAndSubmissions.listSubmissions({ studentId }, { page: 1, limit: 1000 }),
        repos.academicStructure.listClasses(),
        repos.academicStructure.listDivisions(),
      ]);
      const childSubmissions = await hydratePgSubmissions(subsRes.items.filter((s) => !s.rescheduled && !s.deleted));
      const childClass = allCls.find((c) => c.id === student.classId);
      const childDiv = allDiv.find((d) => d.id === student.divisionId);
      return res.json({
        student: {
          ...student,
          className: childClass?.name || 'Standard 10',
          divisionName: childDiv?.name || 'Division A',
        },
        submissions: childSubmissions,
        results: childSubmissions,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { studentId } = req.params;
  const student = users.find((u) => u.id === studentId);
  if (!student) return res.status(404).json({ error: 'Child not found' });

  // Security check: fail-closed parent authorization
  if (!canParentAccessStudent(req.user, student)) {
    return res.status(403).json({ error: 'Access denied: You are not authorized to view this student\'s records.' });
  }

  const childSubmissions = getActiveSubmissions().filter((s) => s.studentId === studentId);
  const childClass = classes.find((c) => c.id === student.classId);
  const childDiv = divisions.find((d) => d.id === student.divisionId);

  res.json({
    student: {
      ...publicUser(student),
      className: childClass?.name || 'Standard 10',
      divisionName: childDiv?.name || 'Division A',
    },
    submissions: childSubmissions,
    results: childSubmissions,
  });
});

// Alias for child details
app.get('/api/parent/children/:studentId/details', requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { studentId } = req.params;
      const repos = runtimeStorage.getRepositories();
      const student = await repos.userAuth.findById(studentId);
      if (!student) return res.status(404).json({ error: 'Child not found' });
      const callerChildIds = req.user.role === 'parent' ? await repos.userAuth.getLinkedChildIds(req.user.id) : [];
      const allowed =
        req.user.role === 'superadmin' ||
        (req.user.role === 'parent' && callerChildIds.includes(student.id)) ||
        (req.user.role === 'student' && req.user.id === student.id) ||
        (req.user.role === 'teacher' && canTeacherAccessClass(req.user, student.classId));
      if (!allowed) {
        return res.status(403).json({ error: "Access denied: You are not authorized to view this student's records." });
      }
      const [subsRes, pgClasses, pgDivisions] = await Promise.all([
        repos.attemptsAndSubmissions.listSubmissions({ studentId }, { page: 1, limit: 1000 }),
        repos.academicStructure.listClasses(true),
        repos.academicStructure.listDivisions(undefined, true),
      ]);
      const childSubmissions = await hydratePgSubmissions(subsRes.items.filter((s) => !s.rescheduled && !s.deleted));
      const childClass = pgClasses.find((c) => c.id === student.classId);
      const childDiv = pgDivisions.find((d) => d.id === student.divisionId);
      return res.json({
        student: {
          ...student,
          className: childClass?.name || 'Standard 10',
          divisionName: childDiv?.name || 'Division A',
        },
        submissions: childSubmissions,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { studentId } = req.params;
  const student = users.find((u) => u.id === studentId);
  if (!student) return res.status(404).json({ error: 'Child not found' });

  if (!canParentAccessStudent(req.user, student)) {
    return res.status(403).json({ error: 'Access denied: You are not authorized to view this student\'s records.' });
  }

  const childSubmissions = getActiveSubmissions().filter((s) => s.studentId === studentId);
  const childClass = classes.find((c) => c.id === student.classId);
  const childDiv = divisions.find((d) => d.id === student.divisionId);

  res.json({
    student: {
      ...publicUser(student),
      className: childClass?.name || 'Standard 10',
      divisionName: childDiv?.name || 'Division A',
    },
    submissions: childSubmissions,
  });
});

// Notice Board Endpoints (Shared across Admin, Faculty, Student, and Parent portals)
app.get('/api/notices', requireAuth, async (req, res) => {
  try {
    const audience = typeof req.query.audience === 'string' ? req.query.audience : undefined;
    const allUsersList = await loadAllUsersForNotifications();
    const callerFull = allUsersList.find((u) => u.id === req.user.id) || req.user;

    let rawNotices: any[] = [];
    let readNoticeIds = new Set<string>();

    if (isPostgresMode()) {
      await ensurePhase10Schema();
      rawNotices = await runtimeStorage.getRepositories().communications.listNotices(audience);
      const readsRes = await pool.query(`SELECT notice_id FROM notice_reads WHERE user_id = $1`, [req.user.id]).catch(() => ({ rows: [] }));
      readNoticeIds = new Set((readsRes.rows || []).map((r: any) => String(r.notice_id)));
    } else {
      rawNotices = [...schoolNotices];
      if (audience && typeof audience === 'string') {
        const target = audience.toLowerCase();
        rawNotices = rawNotices.filter((n) => {
          const a = (n.targetAudience || 'All').toLowerCase();
          return a === 'all' || a === target || a.includes(target);
        });
      }
      for (const [nid, uids] of Object.entries(noticeReadsStore)) {
        if (Array.isArray(uids) && uids.includes(req.user.id)) {
          readNoticeIds.add(nid);
        }
      }
    }

    const filtered = rawNotices
      .filter((n) => isNoticeVisibleToUser(callerFull, n, allUsersList))
      .map((n) => ({
        ...n,
        status: n.status || 'approved',
        priority: n.priority || 'normal',
        read: readNoticeIds.has(n.id) || (n.authorId && n.authorId === req.user.id),
      }));

    const { items, pagination } = paginateArray(filtered, req);
    return res.json({ notices: items, pagination, total: pagination.total });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

app.post('/api/notices', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  try {
    const {
      title,
      content,
      category,
      targetAudience,
      isPinned,
      priority,
      classId,
      divisionId,
      subjectId,
      expiresAt,
      attachmentName,
      attachmentUrl,
    } = req.body || {};
    const author = req.user;

    if (!title || !content) {
      return res.status(400).json({ error: 'Title and content are required for notice publication' });
    }

    const cleanAud = String(targetAudience || 'All').trim() || 'All';
    const cleanClassId = typeof classId === 'string' && classId.trim() ? classId.trim() : null;
    const cleanDivId = typeof divisionId === 'string' && divisionId.trim() ? divisionId.trim() : null;
    const cleanSubjId = typeof subjectId === 'string' && subjectId.trim() ? subjectId.trim() : null;
    const cleanPriority = priority === 'urgent' || category === 'Urgent Alert' ? 'urgent' : 'normal';

    let canPublishSchoolWide = author.role === 'superadmin';
    if (author.role === 'teacher') {
      if (isPostgresMode()) {
        await ensurePhase10Schema();
        const permRes = await pool.query(`SELECT COALESCE(can_publish_school_notices, FALSE) AS can_pub FROM users WHERE id = $1`, [author.id]).catch(() => ({ rows: [] }));
        canPublishSchoolWide = Boolean(permRes.rows[0]?.can_pub);
      } else {
        canPublishSchoolWide = Boolean(facultySchoolNoticePermissionStore[author.id]);
      }

      const isSchoolWide = cleanAud.toLowerCase() === 'all' || !cleanClassId;
      if (isSchoolWide && !canPublishSchoolWide) {
        return res.status(403).json({
          error: 'Unauthorized: Faculty cannot publish school-wide notices without Admin permission. Select an assigned class.',
        });
      }
      if (cleanClassId && !canTeacherAccessClass(author, cleanClassId)) {
        return res.status(403).json({
          error: 'Unauthorized: You can only publish notices for your assigned classes.',
        });
      }
    }

    const initialStatus = 'approved';
    const noticeObj: any = {
      id: `ntc-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      title: String(title).trim(),
      content: String(content).trim(),
      category: category || 'General Announcement',
      targetAudience: author.role === 'teacher' && cleanAud.toLowerCase() === 'all' && !canPublishSchoolWide ? 'Students and Parents' : cleanAud,
      status: initialStatus,
      isPinned: Boolean(isPinned),
      priority: cleanPriority,
      classId: cleanClassId,
      divisionId: cleanDivId,
      subjectId: cleanSubjId,
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      attachmentName: attachmentName ? String(attachmentName).trim() : null,
      attachmentUrl: attachmentUrl ? String(attachmentUrl).trim() : null,
      authorId: author.id,
      authorName: author.name,
      authorRole: author.role,
      createdAt: new Date().toISOString(),
    };

    let created = noticeObj;
    if (isPostgresMode()) {
      await ensurePhase10Schema();
      created = await runtimeStorage.getRepositories().communications.createNotice(noticeObj);
    } else {
      schoolNotices.unshift(noticeObj);
      if (schoolNotices.length > 100) {
        schoolNotices = schoolNotices.slice(0, 100);
      }
      saveStateToDisk();
    }

    if (initialStatus === 'approved') {
      await notifyNoticeLifecycleEvent(created, 'published');
    } else {
      await notifyNoticeLifecycleEvent(created, 'pending_approval');
    }

    return res.status(201).json({
      message:
        initialStatus === 'approved'
          ? 'Notice published and broadcasted successfully'
          : 'Faculty notice submitted and awaiting Admin approval.',
      notice: created,
    });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

app.patch('/api/notices/:id', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { title, content, category, targetAudience, priority, status, classId, divisionId, subjectId, expiresAt } = req.body || {};

    let existing: any = null;
    if (isPostgresMode()) {
      await ensurePhase10Schema();
      existing = await (runtimeStorage.getRepositories().communications as any).notices.findById(id);
    } else {
      existing = schoolNotices.find((n) => n.id === id) || null;
    }
    if (!existing) return res.status(404).json({ error: 'Notice not found' });
    if (req.user.role === 'teacher' && existing.authorId !== req.user.id) {
      return res.status(403).json({ error: 'Unauthorized: teachers can only edit notices they authored.' });
    }

    const patch: any = {
      ...(title !== undefined ? { title: String(title).trim() } : {}),
      ...(content !== undefined ? { content: String(content).trim() } : {}),
      ...(category !== undefined ? { category: String(category).trim() } : {}),
      ...(targetAudience !== undefined && req.user.role === 'superadmin' ? { targetAudience: String(targetAudience).trim() } : {}),
      ...(priority !== undefined ? { priority: priority === 'urgent' ? 'urgent' : 'normal' } : {}),
      ...(status !== undefined && req.user.role === 'superadmin' ? { status } : {}),
      ...(classId !== undefined ? { classId: classId || null } : {}),
      ...(divisionId !== undefined ? { divisionId: divisionId || null } : {}),
      ...(subjectId !== undefined ? { subjectId: subjectId || null } : {}),
      ...(expiresAt !== undefined ? { expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null } : {}),
      updatedAt: new Date().toISOString(),
    };

    let updated: any = null;
    if (isPostgresMode()) {
      updated = await (runtimeStorage.getRepositories().communications as any).notices.updateNotice(id, patch);
    } else {
      Object.assign(existing, patch);
      updated = existing;
      saveStateToDisk();
    }

    if (updated && (updated.status || 'approved') === 'approved') {
      await notifyNoticeLifecycleEvent(updated, 'updated');
    } else if (updated && updated.status === 'withdrawn') {
      await notifyNoticeLifecycleEvent(updated, 'withdrawn');
    }

    return res.json({ message: 'Notice updated successfully', notice: updated });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

app.patch('/api/notices/:id/review', requireAuth, requireRole('superadmin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { action, reviewNote } = req.body || {};
    if (action !== 'approve' && action !== 'reject' && action !== 'withdraw') {
      return res.status(400).json({ error: 'action must be approve, reject, or withdraw.' });
    }

    const nextStatus = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'withdrawn';
    let updated: any = null;

    if (isPostgresMode()) {
      await ensurePhase10Schema();
      updated = await (runtimeStorage.getRepositories().communications as any).notices.updateNotice(id, {
        status: nextStatus,
        reviewedBy: req.user.id,
        reviewNote: reviewNote ? String(reviewNote).trim() : null,
        updatedAt: new Date().toISOString(),
      });
    } else {
      const n = schoolNotices.find((item) => item.id === id);
      if (n) {
        n.status = nextStatus;
        n.reviewedBy = req.user.id;
        n.reviewNote = reviewNote ? String(reviewNote).trim() : null;
        n.updatedAt = new Date().toISOString();
        updated = n;
        saveStateToDisk();
      }
    }

    if (!updated) return res.status(404).json({ error: 'Notice not found' });

    await notifyNoticeLifecycleEvent(
      updated,
      action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'withdrawn'
    );
    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: 'superadmin',
      action: `notice_${action}`,
      targetType: 'notice',
      targetId: id,
      details: { status: nextStatus, reviewNote: reviewNote || null },
    });

    return res.json({ message: `Notice ${nextStatus} successfully.`, notice: updated });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

app.post('/api/notices/:id/read', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    if (isPostgresMode()) {
      await ensurePhase10Schema();
      await pool.query(
        `INSERT INTO notice_reads (notice_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [id, req.user.id]
      );
    } else {
      if (!Array.isArray(noticeReadsStore[id])) {
        noticeReadsStore[id] = [];
      }
      if (!noticeReadsStore[id].includes(req.user.id)) {
        noticeReadsStore[id].push(req.user.id);
      }
      saveStateToDisk();
    }
    return res.json({ success: true });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

app.delete('/api/notices/:id', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      await ensurePhase10Schema();
      const existing = await (runtimeStorage.getRepositories().communications as any).notices.findById(req.params.id).catch(() => null);
      const removed = await (runtimeStorage.getRepositories().communications as any).notices.deleteNotice(
        req.params.id,
        undefined,
        { id: req.user.id, role: req.user.role }
      );
      if (!removed) {
        return res.status(404).json({ error: 'Notice not found' });
      }
      if (existing && (existing.status || 'approved') === 'approved') {
        await notifyNoticeLifecycleEvent(existing, 'withdrawn');
      }
      return res.json({ message: 'Notice removed' });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const notice = schoolNotices.find((n) => n.id === id);
  if (!notice) {
    return res.status(404).json({ error: 'Notice not found' });
  }
  if (req.user.role === 'teacher' && notice.authorId !== req.user.id) {
    return res.status(403).json({ error: 'Unauthorized: teachers can only delete notices they authored.' });
  }
  schoolNotices = schoolNotices.filter((n) => n.id !== id);
  if ((notice.status || 'approved') === 'approved') {
    await notifyNoticeLifecycleEvent(notice, 'withdrawn');
  }
  saveStateToDisk();
  res.json({ message: 'Notice removed' });
});

// Student Honors: Real dynamic badges, in-progress achievements, subject completion, and official certificates
app.get('/api/student/honors', requireAuth, requireRole('student'), async (req, res) => {
  try {
    const honors = await syncAndGetStudentHonors(req.user.id);
    return res.json(honors);
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

// Parent Honors: Strictly scoped to linked child (unlinked parent gets 403 Forbidden)
app.get('/api/parent/children/:studentId/honors', requireAuth, requireRole('parent', 'superadmin'), async (req, res) => {
  try {
    const { studentId } = req.params;
    if (req.user.role === 'parent') {
      if (isPostgresMode()) {
        const childIds = await runtimeStorage.getRepositories().userAuth.getLinkedChildIds(req.user.id);
        if (!childIds.includes(studentId)) {
          return res.status(403).json({ error: 'Access denied: you are not authorized to view honors for this student.' });
        }
      } else {
        const linked = Array.isArray(req.user.childrenIds) && req.user.childrenIds.includes(studentId);
        if (!linked) {
          return res.status(403).json({ error: 'Access denied: you are not authorized to view honors for this student.' });
        }
      }
    }
    const honors = await syncAndGetStudentHonors(studentId);
    return res.json(honors);
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

// Admin Honors & Audit Overview
app.get('/api/admin/honors-overview', requireAuth, requireRole('superadmin'), async (req, res) => {
  try {
    if (isPostgresMode()) {
      await ensurePhase8Schema();
      const [certsRes, badgesRes, auditsRes] = await Promise.all([
        pool.query('SELECT * FROM completion_certificates ORDER BY issued_at DESC LIMIT 200'),
        pool.query('SELECT * FROM student_badges ORDER BY awarded_at DESC LIMIT 500'),
        pool.query('SELECT * FROM platform_audit_logs ORDER BY occurred_at DESC LIMIT 200'),
      ]);
      return res.json({
        certificates: certsRes.rows,
        badges: badgesRes.rows,
        auditLogs: auditsRes.rows,
        courseCompletionCriteria: academicConfig.courseCompletionCriteria,
      });
    }
    return res.json({
      certificates: issuedCertificatesStore,
      badges: studentBadgesStore,
      auditLogs: platformAuditLogsStore.slice(0, 200),
      courseCompletionCriteria: academicConfig.courseCompletionCriteria,
    });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

// Parent Recipient Dropdown: Strictly restricted to Subject Teachers assigned to their child's enrolled subjects ONLY
// MANAGEMENT IS EXCLUDED per institutional policy
app.get('/api/parent/recipients', requireAuth, requireRole('parent', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const rawStudentId = typeof req.query.studentId === 'string' ? req.query.studentId.trim() : '';
      if (!rawStudentId) return res.json({ recipients: [] });
      const repos = runtimeStorage.getRepositories();
      const student = await repos.userAuth.findById(rawStudentId);
      if (req.user.role === 'parent') {
        const childIds = await repos.userAuth.getLinkedChildIds(req.user.id);
        if (!student || student.role !== 'student' || !childIds.includes(student.id)) {
          return res.status(403).json({ error: 'Access denied: you are not authorized to view faculty recipients for this student.' });
        }
      } else if (!student || student.role !== 'student') {
        return res.status(404).json({ error: 'Student not found.' });
      }
      const [teachersRes, pgSubjects] = await Promise.all([
        repos.userAuth.listUsers({ role: 'teacher' }, { page: 1, limit: 1000 }),
        repos.academicStructure.listSubjects(),
      ]);
      const hydratedTeachers = await Promise.all(teachersRes.items.map((t) => hydratePgUserForAuth(t)));
      const assignedTeachers: any[] = [];
      const addedKeys = new Set<string>();
      hydratedTeachers.forEach((t) => {
        (t.assignedSubjects || []).forEach((asg: any) => {
          const matchesClass = asg.classId === student.classId;
          const matchesDivision = !asg.divisionId || asg.divisionId === 'all' || asg.divisionId === student.divisionId;
          if (matchesClass && matchesDivision) {
            const subj = pgSubjects.find((s) => s.id === asg.subjectId);
            const key = `${t.id}-${asg.subjectId}`;
            if (!addedKeys.has(key)) {
              addedKeys.add(key);
              assignedTeachers.push({
                id: t.id,
                name: t.name,
                role: 'teacher',
                email: t.email,
                subjectName: subj?.name || 'Assigned Subject',
                subjectCode: subj?.code || '',
                label: `${t.name} (${subj?.name || 'Subject Faculty'})`,
                subject: subj?.name || 'Subject Teacher',
              });
            }
          }
        });
      });
      return res.json({ recipients: assignedTeachers });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const rawStudentId = typeof req.query.studentId === 'string' ? req.query.studentId.trim() : '';
  if (!rawStudentId) {
    return res.json({ recipients: [] });
  }

  const student = users.find((u) => u.id === rawStudentId && u.role === 'student');
  if (req.user.role === 'parent') {
    if (!student || !canParentAccessStudent(req.user, student)) {
      return res.status(403).json({ error: 'Access denied: you are not authorized to view faculty recipients for this student.' });
    }
  } else if (!student) {
    return res.status(404).json({ error: 'Student not found.' });
  }

  // Find teachers assigned to the student's class and division
  const teachers = users.filter((u) => u.role === 'teacher');
  const assignedTeachers: any[] = [];
  const addedKeys = new Set<string>();

  teachers.forEach((t) => {
    if (t.assignedSubjects && Array.isArray(t.assignedSubjects)) {
      t.assignedSubjects.forEach((asg: any) => {
        const matchesClass = asg.classId === student.classId;
        const matchesDivision = !asg.divisionId || asg.divisionId === student.divisionId;

        if (matchesClass && matchesDivision) {
          const subj = subjects.find((s) => s.id === asg.subjectId);
          const key = `${t.id}-${asg.subjectId}`;
          if (!addedKeys.has(key)) {
            addedKeys.add(key);
            assignedTeachers.push({
              id: t.id,
              name: t.name,
              role: 'teacher',
              email: t.email,
              subjectName: subj?.name || 'Assigned Subject',
              subjectCode: subj?.code || '',
              label: `${t.name} (${subj?.name || 'Subject Faculty'})`,
              subject: subj?.name || 'Subject Teacher',
            });
          }
        }
      });
    }
  });

  // If no specific match, fallback to teachers who teach any subject in this class
  if (assignedTeachers.length === 0) {
    teachers.forEach((t) => {
      const teachesClass = t.assignedSubjects?.some((asg: any) => asg.classId === student.classId);
      if (teachesClass) {
        assignedTeachers.push({
          id: t.id,
          name: t.name,
          role: 'teacher',
          email: t.email,
          subjectName: 'Class Faculty',
          subjectCode: '',
          label: `${t.name} (Class Faculty)`,
          subject: 'Teacher',
        });
      }
    });
  }

  // Strictly return assigned teachers ONLY (Zero management / Super Admin access)
  res.json({
    recipients: assignedTeachers,
  });
});

// ==========================================
// ==========================================
// TEACHER ROSTER & USER MANAGEMENT (STUDENTS & PARENTS)
// ==========================================
app.get('/api/teacher/roster', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const teacherId = req.user.role === 'teacher' ? req.user.id : ((req.query.teacherId as string) || req.user.id);
      const rawTeacher = await repos.userAuth.findById(teacherId);
      const teacher = rawTeacher ? await hydratePgUserForAuth(rawTeacher) : req.user;
      if (!teacher) return res.status(404).json({ error: 'Teacher profile not found' });

      const assignedClassIds = new Set<string>();
      (teacher.assignedSubjects || []).forEach((asg: any) => {
        if (asg.classId) assignedClassIds.add(asg.classId);
      });
      const filterByClass = req.user.role === 'teacher' || teacher.role === 'teacher';

      const [studentsRes, parentsRes, pgClasses, pgDivisions] = await Promise.all([
        repos.userAuth.listUsers({ role: 'student' }, { page: 1, limit: 5000 }),
        repos.userAuth.listUsers({ role: 'parent' }, { page: 1, limit: 5000 }),
        repos.academicStructure.listClasses(true),
        repos.academicStructure.listDivisions(undefined, true),
      ]);

      const rosterStudents = studentsRes.items.filter((u) => !filterByClass || (u.classId && assignedClassIds.has(u.classId)));
      const studentIds = new Set(rosterStudents.map((s) => s.id));
      const hydratedParents = await Promise.all(parentsRes.items.map((p) => hydratePgUserForAuth(p)));
      const rosterParents = hydratedParents.filter((p) => (p.childrenIds || []).some((cid: string) => studentIds.has(cid)));

      const enrichedStudents = await Promise.all(
        rosterStudents.map(async (s) => {
          const parentIds = await repos.userAuth.getLinkedParentIds(s.id);
          const parent = parentIds.length > 0 ? hydratedParents.find((p) => p.id === parentIds[0]) : undefined;
          const cls = pgClasses.find((c) => c.id === s.classId);
          const div = pgDivisions.find((d) => d.id === s.divisionId);
          return {
            ...s,
            parentId: parent?.id,
            className: cls?.name || 'Assigned Class',
            divisionName: div?.name || '',
            parentName: parent?.name || null,
            parentPhone: parent?.phone || null,
            parentEmail: parent?.email || null,
          };
        })
      );

      const enrichedParents = rosterParents.map((p) => ({
        ...p,
        linkedStudents: (p.childrenIds || [])
          .map((cid: string) => {
            const stud = studentsRes.items.find((u) => u.id === cid);
            if (!stud) return null;
            const cls = pgClasses.find((c) => c.id === stud.classId);
            const div = pgDivisions.find((d) => d.id === stud.divisionId);
            return {
              id: stud.id,
              name: stud.name,
              rollNo: stud.rollNo,
              classId: stud.classId,
              className: cls?.name || '',
              divisionName: div?.name || '',
              isAssignedToTeacher: filterByClass ? Boolean(stud.classId && assignedClassIds.has(stud.classId)) : true,
            };
          })
          .filter(Boolean),
      }));

      const teacherClassesList = pgClasses.filter((c) => !filterByClass || assignedClassIds.has(c.id));
      const teacherDivisionsList = pgDivisions.filter((d) => !filterByClass || assignedClassIds.has(d.classId));
      const { limit, offset } = parsePagination(req, 500, 2000);
      return res.json({
        teacher: {
          id: teacher.id,
          name: teacher.name,
          employeeId: teacher.employeeId,
          assignedClassIds: Array.from(assignedClassIds),
        },
        students: enrichedStudents.slice(offset, offset + limit),
        parents: enrichedParents.slice(offset, offset + limit),
        classes: teacherClassesList,
        divisions: teacherDivisionsList,
        pagination: {
          limit,
          offset,
          totalStudents: enrichedStudents.length,
          totalParents: enrichedParents.length,
          hasMoreStudents: offset + limit < enrichedStudents.length,
          hasMoreParents: offset + limit < enrichedParents.length,
        },
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const teacherId =
    req.user.role === 'teacher'
      ? req.user.id
      : ((req.query.teacherId as string) || req.user.id);
  const teacher =
    users.find((u) => u.id === teacherId && (u.role === 'teacher' || u.role === 'superadmin')) ||
    (req.user.role === 'teacher' || req.user.role === 'superadmin' ? req.user : null);

  if (!teacher) {
    return res.status(404).json({ error: 'Teacher profile not found' });
  }

  // Get teacher's assigned classes and divisions
  const assignedClassIds = new Set<string>();
  const assignedDivIds = new Set<string>();

  (teacher.assignedSubjects || []).forEach((asg: any) => {
    if (asg.classId) assignedClassIds.add(asg.classId);
    if (asg.divisionId) assignedDivIds.add(asg.divisionId);
  });

  // Fail-closed class scope: teachers see ONLY assigned classes; superadmin sees all (unless targeting specific teacher)
  const filterByClass = req.user.role === 'teacher' || teacher.role === 'teacher';

  const rosterStudents = users.filter((u) => {
    if (u.role !== 'student') return false;
    if (!filterByClass) return true;
    return assignedClassIds.has(u.classId);
  });

  const studentIds = new Set(rosterStudents.map((s) => s.id));
  const rosterParents = users.filter((u) => {
    if (u.role !== 'parent') return false;
    return (u.childrenIds || []).some((cid: string) => studentIds.has(cid));
  });

  // Enrich students with linked parent details and class/div names (never leak password hashes)
  const enrichedStudents = rosterStudents.map((s) => {
    const parent = users.find((u) => u.id === s.parentId && u.role === 'parent');
    const cls = classes.find((c) => c.id === s.classId);
    const div = divisions.find((d) => d.id === s.divisionId);
    return {
      ...publicUser(s),
      className: cls?.name || 'Assigned Class',
      divisionName: div?.name || '',
      parentName: parent?.name || null,
      parentPhone: parent?.phone || null,
      parentEmail: parent?.email || null,
    };
  });

  // Enrich parents with linked students list (especially those in this teacher's classes)
  const enrichedParents = rosterParents.map((p) => {
    const linkedStudents = (p.childrenIds || []).map((cid: string) => {
      const stud = users.find((u) => u.id === cid && u.role === 'student');
      if (!stud) return null;
      const cls = classes.find((c) => c.id === stud.classId);
      const div = divisions.find((d) => d.id === stud.divisionId);
      return {
        id: stud.id,
        name: stud.name,
        rollNo: stud.rollNo,
        classId: stud.classId,
        className: cls?.name || '',
        divisionName: div?.name || '',
        isAssignedToTeacher: filterByClass ? assignedClassIds.has(stud.classId) : true,
      };
    }).filter(Boolean);

    return {
      ...publicUser(p),
      linkedStudents,
    };
  });

  const teacherClassesList = classes.filter((c) => !filterByClass || assignedClassIds.has(c.id));
  const teacherDivisionsList = divisions.filter((d) => !filterByClass || assignedClassIds.has(d.classId));

  const { limit, offset } = parsePagination(req, 500, 2000);
  const totalStudents = enrichedStudents.length;
  const paginatedStudents = enrichedStudents.slice(offset, offset + limit);
  const totalParents = enrichedParents.length;
  const paginatedParents = enrichedParents.slice(offset, offset + limit);

  res.json({
    teacher: { 
      id: teacher.id, 
      name: teacher.name, 
      employeeId: teacher.employeeId,
      assignedClassIds: Array.from(assignedClassIds),
    },
    students: paginatedStudents,
    parents: paginatedParents,
    classes: teacherClassesList,
    divisions: teacherDivisionsList,
    pagination: {
      totalStudents,
      totalParents,
      limit,
      offset,
      hasMore: offset + limit < Math.max(totalStudents, totalParents),
    },
  });
});

app.post('/api/teacher/students', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { name, phone, email, rollNo, classId, divisionId, username, password, existingParentId, parentName, parentPhone, parentEmail } = req.body;
      if (!name || !phone || !classId) {
        return res.status(400).json({ error: 'Student Full Name, Mobile Number, and Class are required' });
      }
      if (!divisionId) {
        return res.status(400).json({ error: 'Division is required when registering a student' });
      }
      if (req.user.role === 'teacher' && !canTeacherAccessClass(req.user, classId)) {
        return res.status(403).json({ error: 'You are only authorized to register students into classes assigned to your faculty profile.' });
      }
      if (password !== undefined && password !== null && String(password).trim().length > 0 && String(password).trim().length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
      }
      const repos = runtimeStorage.getRepositories();
      const explicitStudUsername = (username || '').trim();
      if (explicitStudUsername) {
        const dupU = await repos.userAuth.findByIdentifier(explicitStudUsername);
        if (dupU && dupU.username.toLowerCase() === explicitStudUsername.toLowerCase()) {
          return res.status(409).json({ error: `Username "${explicitStudUsername}" is already taken.` });
        }
      }
      const studUsername = explicitStudUsername || `stu.${String(name).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10)}.${crypto.randomBytes(2).toString('hex')}`;
      const hasCustomStudPass = Boolean(password && typeof password === 'string' && password.trim().length > 0);
      const studPassword = hasCustomStudPass ? String(password).trim() : generateSecureTemporaryPassword();
      const studEmail = (email || '').trim() || `${studUsername}@student.nexusrana.edu`;
      const dupE = await repos.userAuth.findByIdentifier(studEmail);
      if (dupE && dupE.email?.toLowerCase() === studEmail.toLowerCase()) {
        return res.status(409).json({ error: `A user with email ${studEmail} already exists.` });
      }

      const studentId = `usr-stu-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
      const nowIso = new Date().toISOString();
      const txResult = await runtimeStorage.withTransaction(async (tx) => {
        let linkedParentUser: any = null;
        let newParentUser: any = null;
        let parentTempPassword: string | undefined;

        if (existingParentId && String(existingParentId).trim()) {
          const ep = await repos.userAuth.findById(String(existingParentId).trim(), tx);
          if (!ep) throw new AppDatabaseError({ code: 'NOT_FOUND', httpStatus: 404, message: 'Selected parent account was not found.' });
          if (ep.role !== 'parent') throw new AppDatabaseError({ code: 'VALIDATION_ERROR', httpStatus: 400, message: 'Selected user ID is not a parent account.' });
          linkedParentUser = ep;
        } else if (parentName && parentPhone) {
          const pNorm = normalizePhone(String(parentPhone));
          if (!pNorm) throw new AppDatabaseError({ code: 'VALIDATION_ERROR', httpStatus: 400, message: 'Invalid parent mobile number.' });
          const existingP = await repos.userAuth.findByIdentifier(pNorm, tx);
          if (existingP && existingP.role === 'parent') {
            linkedParentUser = existingP;
          } else {
            parentTempPassword = generateSecureTemporaryPassword();
            const pUsername = `par.${String(parentName).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10)}.${crypto.randomBytes(2).toString('hex')}`;
            newParentUser = await repos.userAuth.createUser(
              {
                id: `usr-par-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
                name: String(parentName).trim(),
                username: pUsername,
                phone: pNorm,
                email: (parentEmail || '').trim() || `${pUsername}@parent.nexusrana.edu`,
                role: 'parent',
                passwordHash: bcrypt.hashSync(parentTempPassword, 12),
                mustChangePassword: true,
                bonusPoints: 0,
                createdAt: nowIso,
              },
              tx
            );
          }
        }

        const createdStudent = await repos.userAuth.createUser(
          {
            id: studentId,
            name: String(name).trim(),
            username: studUsername,
            email: studEmail,
            phone: String(phone).trim(),
            role: 'student',
            passwordHash: bcrypt.hashSync(studPassword, 12),
            mustChangePassword: !hasCustomStudPass,
            rollNo: rollNo ? String(rollNo).trim() : `NRES-ST-${crypto.randomInt(100, 999)}`,
            classId,
            divisionId,
            bonusPoints: 100,
            createdAt: nowIso,
          },
          tx
        );

        const targetParentId = newParentUser?.id || linkedParentUser?.id;
        if (targetParentId) {
          await repos.userAuth.linkParentChild(targetParentId, studentId, tx);
        }
        return { createdStudent, newParentUser, linkedParentUser, parentTempPassword };
      });

      return res.status(201).json({
        message: 'Student registered and enrolled successfully',
        student: await hydratePgUserForAuth(txResult.createdStudent),
        temporaryPassword: studPassword,
        ...(txResult.newParentUser
          ? { parent: await hydratePgUserForAuth(txResult.newParentUser), parentTemporaryPassword: txResult.parentTempPassword }
          : txResult.linkedParentUser
          ? { parent: await hydratePgUserForAuth(txResult.linkedParentUser) }
          : {}),
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const {
    name,
    phone,
    email,
    rollNo,
    classId,
    divisionId,
    username,
    password,
    existingParentId,
    parentName,
    parentPhone,
    parentEmail,
  } = req.body;

  const teacher = req.user.role === 'teacher' ? req.user : users.find((u) => u.role === 'teacher');

  if (!name || !phone || !classId) {
    return res.status(400).json({ error: 'Student Full Name, Mobile Number, and Class are required' });
  }
  if (!divisionId) {
    return res.status(400).json({ error: 'Division is required when registering a student' });
  }

  // Validate that teacher is authorized for this class (fail-closed for empty assignedSubjects)
  if (req.user.role === 'teacher' && !canTeacherAccessClass(req.user, classId)) {
    return res.status(403).json({ error: 'You are only authorized to register students into classes assigned to your faculty profile.' });
  }

  if (password !== undefined && password !== null && String(password).trim().length > 0 && String(password).trim().length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
  }

  const explicitStudUsername = (username || '').trim();
  if (explicitStudUsername && isUsernameTaken(explicitStudUsername)) {
    return res.status(409).json({ error: `Username "${explicitStudUsername}" is already taken.` });
  }
  const studUsername = explicitStudUsername || generateUniqueUsername('student', name);

  const hasCustomStudPass = Boolean(password && typeof password === 'string' && password.trim().length > 0);
  const studPassword = hasCustomStudPass ? String(password).trim() : generateSecureTemporaryPassword();
  const explicitStudEmail = (email || '').trim();
  const studEmail = explicitStudEmail || `${studUsername}@student.nexusrana.edu`;
  if (isEmailTaken(studEmail)) {
    return res.status(409).json({ error: `A user with email ${studEmail} already exists.` });
  }

  let parentId: string | undefined = undefined;
  let linkedParentUser: any = null;
  let newParentUser: any = null;
  let parentTempPassword: string | undefined = undefined;

  // Case 1: Link to existing parent by ID
  if (existingParentId !== undefined && existingParentId !== null && String(existingParentId).trim().length > 0) {
    const existingParent = users.find((u) => u.id === String(existingParentId).trim());
    if (!existingParent) {
      return res.status(404).json({ error: 'Selected parent account was not found.' });
    }
    if (existingParent.role !== 'parent') {
      return res.status(400).json({ error: 'Selected user ID is not a parent account.' });
    }
    parentId = existingParent.id;
    linkedParentUser = existingParent;
  } else {
    const pName = (parentName || '').trim();
    const pPhoneRaw = (parentPhone || '').trim();
    if (pName || pPhoneRaw) {
      if (!pName || !pPhoneRaw) {
        return res.status(400).json({
          error: 'Both Parent Name and Parent Mobile Number are required to link or create a parent.',
        });
      }
      const phoneLookup = findParentByExactPhone(pPhoneRaw);
      if (!phoneLookup.normalizedPhone) {
        return res.status(400).json({
          error: 'Invalid parent mobile number. Please provide a valid 10-digit mobile number.',
        });
      }
      if (phoneLookup.ambiguous) {
        return res.status(409).json({
          error: 'Multiple parent accounts match this mobile number. Please select the exact parent account.',
        });
      }
      if (phoneLookup.parent) {
        parentId = phoneLookup.parent.id;
        linkedParentUser = phoneLookup.parent;
      } else {
        const parentUsername = generateUniqueUsername('parent', pName);
        const explicitParentEmail = (parentEmail || '').trim();
        const resolvedParentEmail = explicitParentEmail || `${parentUsername}@parent.nexusrana.edu`;
        if (resolvedParentEmail.toLowerCase() === studEmail.toLowerCase() || isEmailTaken(resolvedParentEmail)) {
          return res.status(409).json({ error: `A user with email ${resolvedParentEmail} already exists.` });
        }
        parentId = generateUniqueUserId('parent');
        parentTempPassword = generateSecureTemporaryPassword();
        newParentUser = {
          id: parentId,
          name: pName,
          phone: pPhoneRaw,
          email: resolvedParentEmail,
          role: 'parent',
          username: parentUsername,
          password: bcrypt.hashSync(parentTempPassword, 12),
          mustChangePassword: true,
          childrenIds: [],
          createdAt: new Date().toISOString(),
          avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(pName)}`,
        };
      }
    }
  }

  const studentId = generateUniqueUserId('stud', newParentUser ? [newParentUser] : []);
  if (newParentUser) {
    newParentUser.childrenIds = [studentId];
    users.push(newParentUser);
  } else if (linkedParentUser) {
    linkedParentUser.childrenIds = linkedParentUser.childrenIds || [];
    if (!linkedParentUser.childrenIds.includes(studentId)) {
      linkedParentUser.childrenIds.push(studentId);
    }
  }

  const hashedStudentPassword = bcrypt.hashSync(studPassword, 12);

  const newStudent: any = {
    id: studentId,
    name: name.trim(),
    phone: phone.trim(),
    email: studEmail,
    role: 'student',
    username: studUsername,
    password: hashedStudentPassword,
    mustChangePassword: !hasCustomStudPass,
    rollNo: rollNo || `NRES-${Date.now().toString().slice(-4)}`,
    classId,
    divisionId: divisionId || (divisions.find((d) => d.classId === classId)?.id || 'div-10a'),
    parentId,
    bonusPoints: 100,
    createdAt: new Date().toISOString(),
    avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(name)}`,
  };

  users.push(newStudent);
  saveStateToDisk();

  res.status(201).json({
    message: 'Student account generated successfully',
    student: {
      ...publicUser(newStudent),
      rollNo: newStudent.rollNo,
      classId: newStudent.classId,
      divisionId: newStudent.divisionId,
    },
    temporaryPassword: studPassword,
    ...(newParentUser
      ? {
          parent: publicUser(newParentUser),
          parentTemporaryPassword: parentTempPassword,
        }
      : linkedParentUser
        ? {
            parent: publicUser(linkedParentUser),
          }
        : {
            parent: null,
          }),
  });
});

// Dedicated Register Parent Endpoint for Teachers
app.post('/api/teacher/parents', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { name, phone, email, studentIds, username, password } = req.body;
      if (!name || !phone) {
        return res.status(400).json({ error: 'Parent Full Name and Mobile Contact are required.' });
      }
      if (!Array.isArray(studentIds) || studentIds.length === 0) {
        return res.status(400).json({ error: 'Please select at least one student ward from your classes to link with this parent.' });
      }
      const repos = runtimeStorage.getRepositories();
      const uniqueStudentIds = Array.from(new Set(studentIds.map((s: any) => String(s || '').trim()).filter(Boolean)));
      const validStudents = (await Promise.all(uniqueStudentIds.map((sid) => repos.userAuth.findById(sid)))).filter(
        (u): u is NonNullable<typeof u> => Boolean(u && u.role === 'student')
      );
      if (validStudents.length !== uniqueStudentIds.length) {
        return res.status(404).json({ error: 'One or more selected student accounts do not exist.' });
      }
      if (req.user.role === 'teacher' && validStudents.some((s) => !canTeacherAccessClass(req.user, s.classId))) {
        return res.status(403).json({ error: 'You can only link parents to students assigned to your classes.' });
      }
      if (password !== undefined && password !== null && String(password).trim().length > 0 && String(password).trim().length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
      }
      const pNorm = normalizePhone(String(phone));
      if (!pNorm) {
        return res.status(400).json({ error: 'Invalid parent mobile number. Please provide a valid 10-digit mobile number.' });
      }
      const dupPhone = await repos.userAuth.findByIdentifier(pNorm);
      if (dupPhone && dupPhone.role === 'parent') {
        return res.status(409).json({ error: 'A parent account with this mobile number already exists.' });
      }
      const explicitUsername = (username || '').trim();
      const parentUsername = explicitUsername || `par.${String(name).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10)}.${crypto.randomBytes(2).toString('hex')}`;
      const hasCustomPass = Boolean(password && typeof password === 'string' && password.trim().length > 0);
      const parentPassword = hasCustomPass ? String(password).trim() : generateSecureTemporaryPassword();
      const parentEmail = (email || '').trim() || `${parentUsername}@parent.nexusrana.edu`;
      const parentId = `usr-par-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;

      const createdParent = await runtimeStorage.withTransaction(async (tx) => {
        const p = await repos.userAuth.createUser(
          {
            id: parentId,
            name: String(name).trim(),
            username: parentUsername,
            phone: pNorm,
            email: parentEmail,
            role: 'parent',
            passwordHash: bcrypt.hashSync(parentPassword, 12),
            mustChangePassword: !hasCustomPass,
            bonusPoints: 0,
            createdAt: new Date().toISOString(),
          },
          tx
        );
        await repos.userAuth.replaceParentChildren(parentId, uniqueStudentIds, tx);
        return p;
      });
      return res.status(201).json({
        message: 'Parent account registered and linked successfully',
        parent: await hydratePgUserForAuth(createdParent),
        temporaryPassword: parentPassword,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { name, phone, email, studentIds, username, password } = req.body;
  const teacher = req.user.role === 'teacher' ? req.user : users.find((u) => u.role === 'teacher');

  if (!name || !phone) {
    return res.status(400).json({ error: 'Parent Full Name and Mobile Contact are required.' });
  }

  if (!Array.isArray(studentIds) || studentIds.length === 0) {
    return res.status(400).json({ error: 'Please select at least one student ward from your classes to link with this parent.' });
  }

  // Verify teacher assigned classes (fail-closed)
  const uniqueRequestedStudentIds = Array.from(
    new Set(studentIds.map((sid: any) => (typeof sid === 'string' ? sid.trim() : '')).filter(Boolean))
  );
  if (uniqueRequestedStudentIds.length === 0) {
    return res.status(400).json({ error: 'Please select valid student IDs to link with this parent.' });
  }
  const validStudents = users.filter((u) => u.role === 'student' && uniqueRequestedStudentIds.includes(u.id));
  if (validStudents.length !== uniqueRequestedStudentIds.length) {
    return res.status(404).json({ error: 'One or more selected student accounts do not exist.' });
  }

  if (req.user.role === 'teacher') {
    const hasUnauthorized = validStudents.some((s) => !canTeacherAccessClass(req.user, s.classId));
    if (hasUnauthorized) {
      return res.status(403).json({ error: 'You can only link parents to students assigned to your classes.' });
    }
  }

  if (password !== undefined && password !== null && String(password).trim().length > 0 && String(password).trim().length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
  }

  const phoneLookup = findParentByExactPhone(phone);
  if (!phoneLookup.normalizedPhone) {
    return res.status(400).json({ error: 'Invalid parent mobile number. Please provide a valid 10-digit mobile number.' });
  }
  if (phoneLookup.ambiguous || phoneLookup.parent) {
    return res.status(409).json({
      error: 'A parent account with this mobile number already exists.',
    });
  }

  const explicitParentUsername = (username || '').trim();
  if (explicitParentUsername && isUsernameTaken(explicitParentUsername)) {
    return res.status(409).json({ error: `Username "${explicitParentUsername}" is already taken.` });
  }
  const parentUsername = explicitParentUsername || generateUniqueUsername('parent', name);

  const hasCustomParentPass = Boolean(password && typeof password === 'string' && password.trim().length > 0);
  const parentPassword = hasCustomParentPass ? String(password).trim() : generateSecureTemporaryPassword();
  const explicitParentEmail = (email || '').trim();
  const parentEmail = explicitParentEmail || `${parentUsername}@parent.nexusrana.edu`;
  if (isEmailTaken(parentEmail)) {
    return res.status(409).json({ error: `A user with email ${parentEmail} already exists.` });
  }

  const parentId = generateUniqueUserId('parent');
  const hashedParentPassword = bcrypt.hashSync(parentPassword, 12);

  const newParentUser: any = {
    id: parentId,
    name: name.trim(),
    phone: phone.trim(),
    email: parentEmail,
    role: 'parent',
    username: parentUsername,
    password: hashedParentPassword,
    mustChangePassword: !hasCustomParentPass,
    childrenIds: validStudents.map((s) => s.id),
    createdAt: new Date().toISOString(),
    avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(name)}`,
  };

  users.push(newParentUser);

  // Link each student's parentId to this new parent
  validStudents.forEach((s) => {
    s.parentId = parentId;
  });

  saveStateToDisk();

  res.status(201).json({
    message: 'Parent account registered and linked successfully',
    parent: publicUser(newParentUser),
    temporaryPassword: parentPassword,
    linkedStudents: validStudents.map((s) => ({ id: s.id, name: s.name })),
  });
});

app.put('/api/teacher/users/:id', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const isTeacherCaller = req.user.role === 'teacher';
      const repos = runtimeStorage.getRepositories();
      const current = await repos.userAuth.findById(id);
      if (!current) return res.status(404).json({ error: 'User record not found' });
      if (current.role !== 'student' && current.role !== 'parent') {
        return res.status(403).json({ error: 'Teachers can only modify student and parent records' });
      }
      const { name, phone, email, rollNo, classId, divisionId, password, parentId, childrenIds } = req.body;
      if (email !== undefined && email !== null && String(email).trim().length > 0) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
          return res.status(400).json({ error: 'Invalid email format. Please provide a valid email address.' });
        }
      }
      if (current.role === 'student') {
        if (isTeacherCaller && !canTeacherAccessClass(req.user, current.classId)) {
          return res.status(403).json({ error: 'You are not authorized to edit students outside your assigned classes.' });
        }
        if (classId && isTeacherCaller && !canTeacherAccessClass(req.user, classId)) {
          return res.status(403).json({ error: 'Cannot reassign student to a class you do not teach.' });
        }
      } else if (current.role === 'parent' && isTeacherCaller) {
        const currentWards = await repos.userAuth.getLinkedChildIds(id);
        const wardUsers = (await Promise.all(currentWards.map((cid) => repos.userAuth.findById(cid)))).filter(Boolean);
        if (wardUsers.length === 0 || wardUsers.some((w: any) => !canTeacherAccessClass(req.user, w.classId))) {
          return res.status(403).json({ error: 'You cannot edit orphan parents or parents linked to students outside your assigned classes.' });
        }
      }
      if (password && typeof password === 'string' && password.trim().length > 0 && password.trim().length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
      }

      const updated = await runtimeStorage.withTransaction(async (tx) => {
        const u = await repos.userAuth.updateUser(
          id,
          {
            ...(name ? { name: String(name).trim() } : {}),
            ...(phone !== undefined ? { phone: String(phone).trim() || undefined } : {}),
            ...(email !== undefined ? { email: String(email).trim() || undefined } : {}),
            ...(rollNo !== undefined ? { rollNo: String(rollNo).trim() || undefined } : {}),
            ...(classId !== undefined ? { classId: classId || undefined } : {}),
            ...(divisionId !== undefined ? { divisionId: divisionId || undefined } : {}),
          },
          tx
        );
        if (password && typeof password === 'string' && password.trim().length >= 8) {
          await repos.userAuth.updatePasswordHash(id, bcrypt.hashSync(password.trim(), 12), false, tx);
        }
        if (current.role === 'student' && parentId !== undefined) {
          const prevParents = await repos.userAuth.getLinkedParentIds(id, tx);
          for (const pp of prevParents) {
            if (pp !== parentId) await repos.userAuth.unlinkParentChild(pp, id, tx);
          }
          if (parentId && String(parentId).trim()) {
            await repos.userAuth.linkParentChild(String(parentId).trim(), id, tx);
          }
        }
        if (current.role === 'parent' && Array.isArray(childrenIds)) {
          await repos.userAuth.replaceParentChildren(id, childrenIds, tx);
        }
        return u;
      });
      return res.json({ message: 'User record updated successfully', user: updated ? await hydratePgUserForAuth(updated) : null });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const isTeacherCaller = req.user.role === 'teacher';

  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: 'User record not found' });
  }

  const current = users[index];
  if (current.role !== 'student' && current.role !== 'parent') {
    return res.status(403).json({ error: 'Teachers can only modify student and parent records' });
  }

  const { name, phone, email, rollNo, classId, divisionId, password, parentId, childrenIds } = req.body;

  if (email !== undefined && email !== null && String(email).trim().length > 0) {
    const trimmedEmail = String(email).trim();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(trimmedEmail)) {
      return res.status(400).json({ error: 'Invalid email format. Please provide a valid email address.' });
    }
    if (isEmailTaken(trimmedEmail, id)) {
      return res.status(409).json({ error: `Email "${trimmedEmail}" is already assigned to another account.` });
    }
  }

  if (current.role === 'student') {
    if (isTeacherCaller && !canTeacherAccessClass(req.user, current.classId)) {
      return res.status(403).json({ error: 'You are not authorized to edit students outside your assigned classes.' });
    }
    if (classId && isTeacherCaller && !canTeacherAccessClass(req.user, classId)) {
      return res.status(403).json({ error: 'Cannot reassign student to a class you do not teach.' });
    }

    const trimmedParentId =
      parentId !== undefined && parentId !== null ? String(parentId).trim() : undefined;
    let validatedNewParent: any = null;
    if (trimmedParentId) {
      validatedNewParent = users.find((u) => u.id === trimmedParentId);
      if (!validatedNewParent) {
        return res.status(404).json({ error: 'Selected parent account was not found.' });
      }
      if (validatedNewParent.role !== 'parent') {
        return res.status(400).json({ error: 'Selected user ID is not a parent account.' });
      }
    }

    if (password && typeof password === 'string' && password.trim().length > 0 && password.trim().length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }

    // Handle parent link / unlink only after all validations pass
    if (parentId !== undefined) {
      if (current.parentId && current.parentId !== trimmedParentId) {
        const prevParent = users.find((u) => u.id === current.parentId && u.role === 'parent');
        if (prevParent && prevParent.childrenIds) {
          prevParent.childrenIds = prevParent.childrenIds.filter((cid: string) => cid !== id);
        }
      }
      if (validatedNewParent) {
        validatedNewParent.childrenIds = validatedNewParent.childrenIds || [];
        if (!validatedNewParent.childrenIds.includes(id)) {
          validatedNewParent.childrenIds.push(id);
        }
      }
    }

    const updated: any = {
      ...current,
      ...(name && { name: name.trim() }),
      ...(phone && { phone: phone.trim() }),
      ...(email !== undefined && String(email || '').trim().length > 0 && { email: String(email).trim() }),
      ...(rollNo && { rollNo: rollNo.trim() }),
      ...(classId && { classId }),
      ...(divisionId && { divisionId }),
      parentId: parentId !== undefined ? (trimmedParentId || undefined) : current.parentId,
    };
    if (password && typeof password === 'string' && password.trim().length > 0) {
      const cleanPwd = password.trim();
      updated.password = bcrypt.hashSync(cleanPwd, 12);
      delete updated.rawPassword;
      updated.passwordChangedAt = new Date().toISOString();
      updated.mustChangePassword = true;
    }

    delete updated.rawPassword;
    users[index] = updated;
    saveStateToDisk();
    return res.json({ message: 'Student updated successfully', user: publicUser(updated) });
  }

  if (current.role === 'parent') {
    const existingLinkedWards = users.filter(
      (u) => u.role === 'student' && (u.parentId === id || (Array.isArray(current.childrenIds) && current.childrenIds.includes(u.id)))
    );
    // Fail-closed: teachers cannot edit orphan parents or parents with zero wards in teacher's assigned classes
    if (isTeacherCaller) {
      const hasInScopeWard = existingLinkedWards.some((w) => canTeacherAccessClass(req.user, w.classId));
      if (!hasInScopeWard) {
        return res.status(403).json({ error: 'You are not authorized to edit parents without wards in your assigned classes.' });
      }
    }

    let normalizedChildrenIds: string[] | undefined;
    let validatedChildUsers: any[] = [];
    if (childrenIds !== undefined) {
      if (!Array.isArray(childrenIds)) {
        return res.status(400).json({ error: 'childrenIds must be an array of student user IDs.' });
      }
      const dedupedIds: string[] = [];
      for (const rawCid of childrenIds) {
        const cid = typeof rawCid === 'string' ? rawCid.trim() : '';
        if (!cid) {
          return res.status(400).json({ error: 'Every child ID must be a valid non-empty student ID.' });
        }
        const childUser = users.find((u) => u.id === cid);
        if (!childUser) {
          return res.status(404).json({ error: `Referenced student account "${cid}" was not found.` });
        }
        if (childUser.role !== 'student') {
          return res.status(400).json({ error: `Referenced user "${cid}" is not a student account.` });
        }
        if (isTeacherCaller && !canTeacherAccessClass(req.user, childUser.classId)) {
          return res.status(403).json({ error: 'You can only link students assigned to your classes.' });
        }
        if (!dedupedIds.includes(cid)) {
          dedupedIds.push(cid);
          validatedChildUsers.push(childUser);
        }
      }
      // Prevent teachers from unlinking wards that belong to classes they do not teach
      if (isTeacherCaller) {
        const removesOutOfScopeWard = existingLinkedWards.some(
          (w) => !dedupedIds.includes(w.id) && !canTeacherAccessClass(req.user, w.classId)
        );
        if (removesOutOfScopeWard) {
          return res.status(403).json({ error: 'You cannot unlink student wards belonging to classes outside your assignment.' });
        }
      }
      normalizedChildrenIds = dedupedIds;
    }

    if (password && typeof password === 'string' && password.trim().length > 0 && password.trim().length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }

    // Apply child linking changes only after all validations pass
    if (normalizedChildrenIds !== undefined) {
      const oldChildren: string[] = Array.isArray(current.childrenIds) ? current.childrenIds : [];
      oldChildren.forEach((cid: string) => {
        if (!normalizedChildrenIds!.includes(cid)) {
          const s = users.find((u) => u.id === cid && u.role === 'student');
          if (s && s.parentId === id) {
            s.parentId = undefined;
          }
        }
      });
      validatedChildUsers.forEach((s) => {
        if (s.parentId && s.parentId !== id) {
          const prevParent = users.find((u) => u.id === s.parentId && u.role === 'parent');
          if (prevParent && Array.isArray(prevParent.childrenIds)) {
            prevParent.childrenIds = prevParent.childrenIds.filter((cid: string) => cid !== s.id);
          }
        }
        s.parentId = id;
      });
    }

    const updated: any = {
      ...current,
      ...(name && { name: name.trim() }),
      ...(phone && { phone: phone.trim() }),
      ...(email !== undefined && String(email || '').trim().length > 0 && { email: String(email).trim() }),
      ...(normalizedChildrenIds !== undefined && { childrenIds: normalizedChildrenIds }),
    };
    if (password && typeof password === 'string' && password.trim().length > 0) {
      const cleanPwd = password.trim();
      updated.password = bcrypt.hashSync(cleanPwd, 12);
      delete updated.rawPassword;
      updated.passwordChangedAt = new Date().toISOString();
      updated.mustChangePassword = true;
    }

    delete updated.rawPassword;
    users[index] = updated;
    saveStateToDisk();
    return res.json({ message: 'Parent updated successfully', user: publicUser(updated) });
  }

  res.status(400).json({ error: 'Invalid operation' });
});

app.delete('/api/teacher/users/:id', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const isTeacherCaller = req.user.role === 'teacher';
      const repos = runtimeStorage.getRepositories();
      const user = await repos.userAuth.findById(id);
      if (!user) return res.status(404).json({ error: 'User not found' });
      if (user.role !== 'student' && user.role !== 'parent') {
        return res.status(403).json({ error: 'Teachers can only remove student and parent accounts' });
      }
      if (isTeacherCaller && user.role === 'student' && !canTeacherAccessClass(req.user, user.classId)) {
        return res.status(403).json({ error: 'You cannot remove students from classes you do not teach.' });
      }
      if (isTeacherCaller && user.role === 'parent') {
        const wardIds = await repos.userAuth.getLinkedChildIds(id);
        const wards = (await Promise.all(wardIds.map((wid) => repos.userAuth.findById(wid)))).filter(Boolean);
        if (wards.length === 0 || wards.some((w: any) => !canTeacherAccessClass(req.user, w.classId))) {
          return res.status(403).json({ error: 'You cannot remove orphan parents or parents linked to students outside your assigned classes.' });
        }
      }
      await repos.userAuth.deleteUser(id, {
        id: `del-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
        deletedUserName: user.name,
        role: user.role,
        identifier: user.rollNo || user.phone || user.username || user.email || user.id,
        deletedBy: `${req.user.name} (Teacher)`,
        reason: req.body?.reason || 'Roster update by class teacher',
      });
      return res.json({ message: `${user.role === 'student' ? 'Student' : 'Parent'} removed from roster`, deletedUserId: id });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const isTeacherCaller = req.user.role === 'teacher';
  const teacher = isTeacherCaller ? req.user : users.find((u) => u.role === 'teacher');

  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: 'User not found' });
  }

  const user = users[index];
  if (user.role !== 'student' && user.role !== 'parent') {
    return res.status(403).json({ error: 'Teachers can only remove student and parent accounts' });
  }

  if (isTeacherCaller && user.role === 'student' && !canTeacherAccessClass(req.user, user.classId)) {
    return res.status(403).json({ error: 'You cannot remove students from classes you do not teach.' });
  }

  if (isTeacherCaller && user.role === 'parent') {
    const linkedWards = users.filter(
      (u) => u.role === 'student' && (u.parentId === id || (Array.isArray(user.childrenIds) && user.childrenIds.includes(u.id)))
    );
    // Teachers cannot delete orphan parents or parents with wards in unassigned classes
    if (linkedWards.length === 0 || linkedWards.some((w) => !canTeacherAccessClass(req.user, w.classId))) {
      return res.status(403).json({ error: 'You cannot remove orphan parents or parents linked to students outside your assigned classes.' });
    }
  }

  const teacherName = req.body?.teacherName || teacher?.name || 'Subject Teacher';

  // Log to deleted credentials forensic queue
  deletedCredentialAudits.unshift({
    id: `del-${Date.now()}`,
    timestamp: new Date().toISOString(),
    deletedUserId: user.id,
    deletedUserName: user.name,
    role: user.role,
    identifier: user.rollNo || user.phone || user.username || user.email,
    deletedBy: `${teacherName} (Teacher)`,
    reason: req.body?.reason || 'Roster update by class teacher',
  });
  if (deletedCredentialAudits.length > 50) deletedCredentialAudits.pop();

  // If student is removed, remove from parent's children list
  if (user.role === 'student' && user.parentId) {
    const p = users.find((u) => u.id === user.parentId);
    if (p && p.childrenIds) {
      p.childrenIds = p.childrenIds.filter((cid: string) => cid !== id);
    }
  }

  // If parent is removed, unlink from all linked students
  if (user.role === 'parent') {
    users.forEach((u) => {
      if (u.role === 'student' && u.parentId === id) {
        u.parentId = undefined;
      }
    });
  }

  users.splice(index, 1);
  res.json({ message: `${user.role === 'student' ? 'Student' : 'Parent'} removed from class roster` });
});

// ==========================================
// GEMINI AI ENDPOINTS: STUDY TUTOR & QUIZ GENERATOR
// ==========================================
app.post('/api/ai/study-tutor', requireAuth, async (req, res) => {
  const { message, studentClass, subject, history } = req.body;

  if (!message || typeof message !== 'string') {
    return res.status(400).json({ error: 'Message is required' });
  }

  try {
    const result = await geminiPool.answerStudyQuery({
      message,
      studentClass: studentClass || 'Standard 10',
      subject: subject || 'General Science & Mathematics',
      conversationHistory: history || [],
    });

    res.json(result);
  } catch (err: any) {
    console.error('AI Study Tutor Error:', err);
    res.status(500).json({
      error: 'Failed to process academic query',
      details: err?.message || 'AI service unavailable',
    });
  }
});

app.post('/api/ai/generate-quiz', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  const {
    chapterName,
    chapterNumber,
    subject,
    classGrade,
    language,
    educationalBoard,
    difficultyLevel,
    totalQuestions,
    questionTypes,
    totalMarks,
    pdfBase64,
    uploadedPdfFilename,
    studyMaterialText,
  } = req.body;

  if (!chapterName || !subject) {
    return res.status(400).json({ error: 'Chapter Name and Subject are required for quiz generation' });
  }

  let extractedMaterial = typeof studyMaterialText === 'string' ? studyMaterialText.trim() : '';
  if (typeof uploadedPdfFilename === 'string' && uploadedPdfFilename.trim().length > 0) {
    try {
      const sanitized = path.basename(uploadedPdfFilename.trim());
      const filePath = path.join(UPLOAD_DIR, sanitized);
      if (!fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'Uploaded PDF file not found in storage.' });
      }
      // Read up to 12 MB slice for text extraction so 500 MB PDFs never exhaust memory
      const fd = fs.openSync(filePath, 'r');
      try {
        const stat = fs.statSync(filePath);
        const readLen = Math.min(stat.size, 12 * 1024 * 1024);
        const sliceBuf = Buffer.allocUnsafe(readLen);
        fs.readSync(fd, sliceBuf, 0, readLen, 0);
        extractedMaterial = extractTextFromPdfBuffer(sliceBuf);
      } finally {
        fs.closeSync(fd);
      }
    } catch (pdfErr: any) {
      return res.status(400).json({
        error: pdfErr?.message || 'Failed to parse uploaded PDF study material.',
      });
    }
  } else if (typeof pdfBase64 === 'string' && pdfBase64.trim().length > 0) {
    try {
      const cleanBase64 = pdfBase64.includes(',') ? pdfBase64.split(',').pop()! : pdfBase64;
      const pdfBuffer = Buffer.from(cleanBase64, 'base64');
      extractedMaterial = extractTextFromPdfBuffer(pdfBuffer);
    } catch (pdfErr: any) {
      return res.status(400).json({
        error: pdfErr?.message || 'Failed to parse uploaded PDF study material.',
      });
    }
  }

  try {
    const generatedQuiz = await geminiPool.generateQuiz({
      chapterName,
      chapterNumber: chapterNumber ? String(chapterNumber).trim() : undefined,
      subject,
      classGrade: classGrade || 'Standard 10',
      language: language || 'English',
      educationalBoard: educationalBoard || 'CBSE',
      difficultyLevel: difficultyLevel || 'Medium',
      totalQuestions: totalQuestions ? parseInt(totalQuestions, 10) : 5,
      questionTypes: Array.isArray(questionTypes) ? questionTypes : undefined,
      totalMarks: totalMarks ? parseInt(totalMarks, 10) : undefined,
      studyMaterialText: extractedMaterial || undefined,
    });

    await recordPlatformAudit({
      actorId: req.user?.id,
      actorRole: req.user?.role,
      action: 'ai_quiz_generated',
      targetType: 'ai_quiz',
      details: {
        chapterName,
        chapterNumber: chapterNumber || null,
        subject,
        groundedInMaterial: Boolean(extractedMaterial),
        questionCount: generatedQuiz.questions.length,
      },
    });

    res.json({
      quiz: generatedQuiz,
      extractedMaterialLength: extractedMaterial.length,
      aiProviderAvailable: true,
    });
  } catch (err: any) {
    console.error('AI Quiz Generator Error:', err?.message || err);
    res.status(503).json({
      error: 'AI quiz provider is currently unavailable. Please configure GEMINI_API_KEY or create questions manually.',
      aiUnavailable: true,
      details: err?.message || 'AI service unavailable',
      extractedMaterialLength: extractedMaterial.length,
    });
  }
});

// ==========================================
// GEMINI MULTI-TURN CHATBOT API
// ==========================================
app.get('/api/ai/chat/config', (req, res) => {
  res.json({
    roles: [
      {
        id: 'academic_tutor',
        name: 'Academic Tutor (GyanMitra)',
        description: 'Step-by-step explanations, syllabus doubts & formula guides for school subjects',
        defaultComplexity: 'general',
        icon: 'GraduationCap',
        quickPrompts: [
          'Explain Newton\'s Laws of Motion with real-life examples',
          'How do I solve quadratic equations using the quadratic formula?',
          'What is the difference between mitosis and meiosis?',
          'Tips to score well in English grammar and essay writing',
        ],
      },
      {
        id: 'stem_specialist',
        name: 'Deep STEM & Complex Reasoning',
        description: 'Advanced mathematics, calculus, physics derivations & coding algorithms (Powered by gemini-3.1-pro-preview)',
        defaultComplexity: 'complex',
        icon: 'Brain',
        quickPrompts: [
          'Prove the Pythagorean Theorem using Euclidean geometry',
          'Derive the kinematic equation v² = u² + 2as step-by-step',
          'Explain Dijkstra\'s algorithm for shortest path in graphs',
          'Solve this stoichiometric mole-concept equation',
        ],
      },
      {
        id: 'curriculum_creator',
        name: 'Faculty Curriculum & Exam Assistant',
        description: 'Assists teachers with lesson plans, question paper rubrics, and educational exercises',
        defaultComplexity: 'complex',
        icon: 'BookOpen',
        quickPrompts: [
          'Draft a 45-minute lesson plan for Class 10 Light Reflection',
          'Create 5 multi-tiered questions on Polynomials with solutions',
          'Design an active learning group activity for English prose',
          'Generate a grading rubric for a Science laboratory practical',
        ],
      },
      {
        id: 'parent_advisor',
        name: 'Parent Guidance & Student Counselor',
        description: 'Advice for parents on study routines, exam stress management & developmental milestones',
        defaultComplexity: 'general',
        icon: 'HeartHandshake',
        quickPrompts: [
          'How can I help my child prepare for board exams without excessive stress?',
          'Strategies to reduce screen time and improve focused homework study habits',
          'How to effectively discuss term exam performance with subject teachers',
          'Nutritional and sleep recommendations during exam week',
        ],
      },
      {
        id: 'school_admin',
        name: 'Institutional Administration Officer',
        description: 'Rapid drafting of school circulars, compliance notices & examination directives',
        defaultComplexity: 'fast',
        icon: 'Building2',
        quickPrompts: [
          'Draft a circular announcing the Mid-Term Examination schedule',
          'Compose a notice regarding upcoming parent-teacher conference (PTM)',
          'Generate institutional guidelines on examination hall conduct',
          'Draft a memo on monsoon school holiday schedule',
        ],
      },
    ],
    complexityTiers: [
      {
        id: 'fast',
        name: 'Fast Mode',
        model: 'gemini-3-flash-preview',
        badge: '⚡ Fast (gemini-3-flash-preview)',
        description: 'Ultra-low latency for quick definitions, rapid lookups & instant Q&A',
      },
      {
        id: 'general',
        name: 'Balanced Mode',
        model: 'gemini-3.5-flash',
        badge: '⭐ General (gemini-3.5-flash)',
        description: 'Optimal intelligence and speed for general study, tutoring & discussions',
      },
      {
        id: 'complex',
        name: 'Deep Reasoning Mode',
        model: 'gemini-3.8-flash',
        badge: '🧠 Complex (gemini-3.8-flash)',
        description: 'Maximum depth for complex multi-step reasoning, mathematical proofs & syllabus design',
      },
    ],
  });
});

app.post('/api/ai/chat', requireAuth, async (req, res) => {
  const { message, history, roleId, taskComplexity, userContext } = req.body;

  if (!message || typeof message !== 'string' || message.trim().length === 0) {
    return res.status(400).json({ error: 'Valid message string is required' });
  }

  try {
    const result = await geminiPool.multiTurnChat({
      message: message.trim(),
      history: Array.isArray(history) ? history : [],
      roleId: roleId || 'academic_tutor',
      taskComplexity: taskComplexity || 'general',
      userContext: userContext || {},
    });

    res.json(result);
  } catch (err: any) {
    console.error('[API /api/ai/chat] Error handling chat message:', err);
    res.status(500).json({
      error: 'Failed to process chat response',
      details: err?.message || 'Gemini service encountered an issue',
      fallbackReply: 'The AI tutor service is momentarily refreshing. Please retry your question.',
    });
  }
});

// ==========================================
// ISOLATED PER-USER AI CONVERSATION THREADS (MAX 3 PER USER)
// ==========================================
app.get('/api/ai/threads', requireAuth, (req, res) => {
  const userId = req.user.id;
  enforceUserThreadRetention(userId);
  const userThreads = aiThreads
    .filter((t) => t.userId === userId)
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  res.json({ threads: userThreads });
});

app.post('/api/ai/threads', requireAuth, (req, res) => {
  const userId = req.user.id;
  const { title, roleId, subject } = req.body;
  
  const newThread: AIConversationThread = {
    id: `thread-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    userId,
    title: (title || 'New Academic Discussion').trim(),
    roleId: roleId || 'academic_tutor',
    subject: subject || 'General',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messages: [],
  };

  aiThreads.unshift(newThread);
  enforceUserThreadRetention(userId);
  res.status(201).json({ thread: newThread });
});

app.get('/api/ai/threads/:id', requireAuth, (req, res) => {
  const userId = req.user.id;
  const thread = aiThreads.find((t) => t.id === req.params.id);
  if (!thread) {
    return res.status(404).json({ error: 'Conversation thread not found' });
  }
  // Enforce privacy: users cannot view another user's conversation threads
  if (thread.userId !== userId) {
    return res.status(403).json({ error: 'Access denied: This conversation belongs to another user.' });
  }
  res.json({ thread });
});

app.post('/api/ai/threads/:id/messages', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const thread = aiThreads.find((t) => t.id === req.params.id);
  if (!thread) {
    return res.status(404).json({ error: 'Conversation thread not found' });
  }
  if (thread.userId !== userId) {
    return res.status(403).json({ error: 'Access denied: This conversation belongs to another user.' });
  }

  const { message, taskComplexity, roleId } = req.body;
  if (!message || typeof message !== 'string' || message.trim().length === 0) {
    return res.status(400).json({ error: 'Message content is required' });
  }

  const userMsg: AIMessage = {
    id: `msg-${Date.now()}-u`,
    role: 'user',
    content: message.trim(),
    timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  };
  thread.messages.push(userMsg);

  try {
    const user = users.find((u) => u.id === userId);
    const history = thread.messages.slice(0, -1).map((m) => ({
      role: m.role,
      content: m.content,
      text: m.content,
    }));

    const aiResult = await geminiPool.multiTurnChat({
      message: message.trim(),
      history,
      roleId: roleId || thread.roleId || 'academic_tutor',
      taskComplexity: taskComplexity || 'general',
      userContext: {
        name: user?.name,
        role: user?.role,
        class: user?.classId,
        subject: thread.subject,
      },
    });

    const modelMsg: AIMessage = {
      id: `msg-${Date.now()}-m`,
      role: 'model',
      content: aiResult.reply,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      modelUsed: aiResult.modelUsed,
      suggestedFollowUps: aiResult.suggestedFollowUps,
    };

    thread.messages.push(modelMsg);
    thread.updatedAt = new Date().toISOString();
    
    // Auto-label thread title based on first query
    if (thread.title === 'New Academic Discussion' && message.trim().length > 0) {
      thread.title = message.trim().slice(0, 36) + (message.trim().length > 36 ? '...' : '');
    }

    res.json({ message: modelMsg, thread });
  } catch (err: any) {
    console.error('[API /api/ai/threads/messages] Error calling Gemini:', err);
    res.status(500).json({
      error: 'Failed to generate AI tutor response',
      details: err?.message || 'Gemini service error',
    });
  }
});

app.delete('/api/ai/threads/:id', requireAuth, (req, res) => {
  const userId = req.user.id;
  const threadIndex = aiThreads.findIndex((t) => t.id === req.params.id);
  if (threadIndex === -1) {
    return res.status(404).json({ error: 'Conversation thread not found' });
  }
  if (aiThreads[threadIndex].userId !== userId) {
    return res.status(403).json({ error: 'Access denied: You cannot delete another user\'s thread.' });
  }

  const deleted = aiThreads.splice(threadIndex, 1)[0];
  res.json({ message: 'Conversation thread permanently deleted', threadId: deleted.id });
});

// ==========================================
// COMPREHENSIVE SCHOOL & EXAM ANALYTICS REPORT
// ==========================================
app.get('/api/admin/reports/school-analytics', requireAuth, requireRole('superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const [teachersRes, studentsRes, parentsRes, subsRes, pgClasses, pgDivisions, examsRes, pgSubjects] = await Promise.all([
        repos.userAuth.listUsers({ role: 'teacher' }, { page: 1, limit: 1 }),
        repos.userAuth.listUsers({ role: 'student' }, { page: 1, limit: 5000 }),
        repos.userAuth.listUsers({ role: 'parent' }, { page: 1, limit: 1 }),
        repos.attemptsAndSubmissions.listSubmissions({}, { page: 1, limit: 5000 }),
        repos.academicStructure.listClasses(true),
        repos.academicStructure.listDivisions(undefined, true),
        repos.exams.listExams({}, { page: 1, limit: 2000 }),
        repos.academicStructure.listSubjects(),
      ]);
      const students = studentsRes.items;
      const activeSubs = subsRes.items.filter((s) => !s.rescheduled && !s.deleted);
      const allPercentages = activeSubs.map((s) => Number(s.percentage) || 0).filter((p) => !isNaN(p));
      const overallAverageScore = allPercentages.length > 0
        ? Math.round((allPercentages.reduce((a, b) => a + b, 0) / allPercentages.length) * 10) / 10
        : 0;
      const overallPassCount = allPercentages.filter((p) => p >= 40).length;
      const overallPassRate = allPercentages.length > 0
        ? Math.round((overallPassCount / allPercentages.length) * 1000) / 10
        : 0;
      const studentAvgs = students
        .map((s) => {
          const sSubs = activeSubs.filter((sub) => sub.studentId === s.id);
          if (sSubs.length === 0) return null;
          return sSubs.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / sSubs.length;
        })
        .filter((v): v is number => v !== null);
      const gradeBuckets = [
        { grade: 'A1', range: '91% - 100%', description: 'Outstanding', min: 91, max: 100 },
        { grade: 'A2', range: '81% - 90%', description: 'Excellent', min: 81, max: 90.999 },
        { grade: 'B1', range: '71% - 80%', description: 'Very Good', min: 71, max: 80.999 },
        { grade: 'B2', range: '61% - 70%', description: 'Good', min: 61, max: 70.999 },
        { grade: 'C1', range: '51% - 60%', description: 'Fair', min: 51, max: 60.999 },
        { grade: 'C2', range: '41% - 50%', description: 'Average', min: 41, max: 50.999 },
        { grade: 'D', range: '33% - 40%', description: 'Pass Threshold', min: 33, max: 40.999 },
        { grade: 'E', range: 'Below 33%', description: 'Remedial Support Required', min: 0, max: 32.999 },
      ];
      const totalGraded = studentAvgs.length || 1;
      const cbseGradeDistribution = gradeBuckets.map((b) => {
        const count = studentAvgs.filter((avg) => avg >= b.min && avg <= b.max).length;
        return { grade: b.grade, range: b.range, description: b.description, count, percentage: Math.round((count / totalGraded) * 1000) / 10 };
      });
      const classDivisionStats = pgClasses.map((c) => {
        const classDivs = pgDivisions.filter((d) => d.classId === c.id);
        return {
          classId: c.id,
          className: c.name,
          divisions: classDivs.map((div) => {
            const divStudents = students.filter((s) => s.classId === c.id && s.divisionId === div.id);
            const divExams = examsRes.items.filter((ex) => ex.classId === c.id);
            const divSubmissions = activeSubs.filter((sub) => divStudents.some((s) => s.id === sub.studentId));
            const avgScore = divSubmissions.length > 0
              ? Math.round(divSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / divSubmissions.length)
              : 0;
            const passCount = divSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
            return {
              divisionId: div.id,
              divisionName: div.name,
              studentCount: divStudents.length,
              totalExamsConducted: divExams.length,
              totalSubmissions: divSubmissions.length,
              averageScorePercentage: avgScore,
              passRatePercentage: divSubmissions.length > 0 ? Math.round((passCount / divSubmissions.length) * 100) : 0,
            };
          }),
        };
      });
      const subjectPerformance = pgSubjects.map((sub) => {
        const subExams = examsRes.items.filter((e) => e.subjectId === sub.id);
        const subExamIds = new Set(subExams.map((e) => e.id));
        const subSubmissions = activeSubs.filter((s) => subExamIds.has(s.examId));
        const avgScore = subSubmissions.length > 0
          ? Math.round(subSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / subSubmissions.length)
          : 0;
        const passCount = subSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
        return {
          subjectId: sub.id,
          subjectName: sub.name,
          subjectCode: sub.code,
          totalExams: subExams.length,
          totalEvaluations: subSubmissions.length,
          averageScore: avgScore,
          passRatePercentage: subSubmissions.length > 0 ? Math.round((passCount / subSubmissions.length) * 100) : 0,
        };
      });
      const studentProgressList = students.map((s) => {
        const sSubmissions = activeSubs.filter((sub) => sub.studentId === s.id);
        const avgScore = sSubmissions.length > 0
          ? Math.round(sSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / sSubmissions.length)
          : 0;
        const cls = pgClasses.find((c) => c.id === s.classId);
        const div = pgDivisions.find((d) => d.id === s.divisionId);
        let standing = 'No Attempts Yet';
        if (sSubmissions.length > 0) {
          standing = avgScore >= 90 ? 'Diamond Scholar (Distinction)'
            : avgScore >= 75 ? 'Gold Scholar (First Class)'
            : avgScore >= 60 ? 'Silver Scholar (Second Class)'
            : avgScore >= 40 ? 'Pass'
            : 'Needs Improvement';
        }
        return {
          id: s.id,
          rollNo: s.rollNo || 'N/A',
          name: s.name,
          className: cls?.name || 'N/A',
          divisionName: div?.name || 'N/A',
          examsAttempted: sSubmissions.length,
          averagePercentage: avgScore,
          bonusPoints: s.bonusPoints ?? 0,
          standing,
        };
      });
      const hierarchicalPerformance = pgClasses.map((c) => {
        const classDivs = pgDivisions.filter((d) => d.classId === c.id);
        const classStudents = students.filter((s) => s.classId === c.id);
        const classExams = examsRes.items.filter((ex) => ex.classId === c.id);
        const classSubmissions = activeSubs.filter((sub) => classStudents.some((s) => s.id === sub.studentId));
        const classAvg = classSubmissions.length > 0
          ? Math.round(classSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / classSubmissions.length)
          : 0;
        const classPassCount = classSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
        const classPassRate = classSubmissions.length > 0 ? Math.round((classPassCount / classSubmissions.length) * 100) : 0;
        const divisionsData = classDivs.map((div) => {
          const divStudents = classStudents.filter((s) => s.divisionId === div.id);
          const divStudentIds = new Set(divStudents.map((s) => s.id));
          const divSubmissions = classSubmissions.filter((sub) => divStudentIds.has(sub.studentId));
          const divAvg = divSubmissions.length > 0
            ? Math.round(divSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / divSubmissions.length)
            : 0;
          const divPassCount = divSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
          const divPassRate = divSubmissions.length > 0 ? Math.round((divPassCount / divSubmissions.length) * 100) : 0;
          const subjectStats = pgSubjects.map((subj) => {
            const subjExams = classExams.filter((e) => e.subjectId === subj.id && (e.isAllDivisions || e.divisionId === div.id));
            const subjExamIds = new Set(subjExams.map((e) => e.id));
            const subjSubs = divSubmissions.filter((s) => subjExamIds.has(s.examId));
            const pcts = subjSubs.map((s) => Number(s.percentage) || 0);
            const subjAvg = pcts.length > 0 ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) : 0;
            const subjPass = pcts.filter((p) => p >= 40).length;
            return {
              subjectId: subj.id,
              subjectName: subj.name,
              subjectCode: subj.code,
              icon: subj.icon || 'BookOpen',
              totalExams: subjExams.length,
              totalEvaluations: subjSubs.length,
              averageScore: subjAvg,
              highestScore: pcts.length > 0 ? Math.max(...pcts) : 0,
              lowestScore: pcts.length > 0 ? Math.min(...pcts) : 0,
              passRatePercentage: subjSubs.length > 0 ? Math.round((subjPass / subjSubs.length) * 100) : 0,
              totalPassed: subjPass,
              totalFailed: subjSubs.length - subjPass,
            };
          });
          return {
            divisionId: div.id,
            divisionName: div.name,
            roomNumber: div.roomNumber || 'N/A',
            studentCount: divStudents.length,
            totalSubmissions: divSubmissions.length,
            averageScorePercentage: divAvg,
            passRatePercentage: divPassRate,
            subjects: subjectStats,
          };
        });
        return {
          classId: c.id,
          className: c.name,
          level: c.level,
          totalDivisions: classDivs.length,
          totalStudents: classStudents.length,
          totalSubmissions: classSubmissions.length,
          averageScore: classAvg,
          overallAverageScore: classAvg,
          overallPassRate: classPassRate,
          divisions: divisionsData,
        };
      });
      return res.json({
        generatedAt: new Date().toISOString(),
        summary: {
          totalStudents: students.length,
          totalTeachers: teachersRes.total,
          totalParents: parentsRes.total,
          totalClasses: pgClasses.length,
          totalExams: examsRes.total,
          totalSubmissions: activeSubs.length,
          overallAverageScore,
          overallPassRate,
          flaggedMalpracticeCount: activeSubs.filter((s) => s.cheatingFlagged).length,
        },
        cbseGradeDistribution,
        classDivisionStats,
        subjectPerformance,
        hierarchicalPerformance,
        studentProgressList,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const teachersCount = users.filter((u) => u.role === 'teacher').length;
  const students = users.filter((u) => u.role === 'student');
  const parentsCount = users.filter((u) => u.role === 'parent').length;

  // Real overall averages from actual active submissions only (no fabricated defaults)
  const activeSubs = getActiveSubmissions();
  const allPercentages = activeSubs.map((s) => Number(s.percentage) || 0).filter((p) => !isNaN(p));
  const overallAverageScore = allPercentages.length > 0
    ? Math.round((allPercentages.reduce((a, b) => a + b, 0) / allPercentages.length) * 10) / 10
    : 0;
  const overallPassCount = allPercentages.filter((p) => p >= 40).length;
  const overallPassRate = allPercentages.length > 0
    ? Math.round((overallPassCount / allPercentages.length) * 1000) / 10
    : 0;

  // Real CBSE grade distribution computed from student average percentages
  const studentAvgs = students.map((s) => {
    const sSubs = activeSubs.filter((sub) => sub.studentId === s.id);
    if (sSubs.length === 0) return null;
    return sSubs.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / sSubs.length;
  }).filter((v): v is number => v !== null);

  const gradeBuckets = [
    { grade: 'A1', range: '91% - 100%', description: 'Outstanding', min: 91, max: 100 },
    { grade: 'A2', range: '81% - 90%', description: 'Excellent', min: 81, max: 90.999 },
    { grade: 'B1', range: '71% - 80%', description: 'Very Good', min: 71, max: 80.999 },
    { grade: 'B2', range: '61% - 70%', description: 'Good', min: 61, max: 70.999 },
    { grade: 'C1', range: '51% - 60%', description: 'Fair', min: 51, max: 60.999 },
    { grade: 'C2', range: '41% - 50%', description: 'Average', min: 41, max: 50.999 },
    { grade: 'D', range: '33% - 40%', description: 'Pass Threshold', min: 33, max: 40.999 },
    { grade: 'E', range: 'Below 33%', description: 'Remedial Support Required', min: 0, max: 32.999 },
  ];
  const totalGraded = studentAvgs.length || 1;
  const cbseGradeDistribution = gradeBuckets.map((b) => {
    const count = studentAvgs.filter((avg) => avg >= b.min && avg <= b.max).length;
    return {
      grade: b.grade,
      range: b.range,
      description: b.description,
      count,
      percentage: Math.round((count / totalGraded) * 1000) / 10,
    };
  });

  // Class & division stats — real data only
  const classDivisionStats = classes.map((c) => {
    const classDivs = divisions.filter((d) => d.classId === c.id);
    return {
      classId: c.id,
      className: c.name,
      divisions: classDivs.map((div) => {
        const divStudents = students.filter((s) => s.classId === c.id && s.divisionId === div.id);
        const divExams = exams.filter((ex) => ex.targetClassId === c.id || ex.classId === c.id);
        const divSubmissions = activeSubs.filter((sub) =>
          divStudents.some((s) => s.id === sub.studentId)
        );
        const avgScore = divSubmissions.length > 0
          ? Math.round(divSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / divSubmissions.length)
          : 0;
        const passCount = divSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
        const passRate = divSubmissions.length > 0
          ? Math.round((passCount / divSubmissions.length) * 100)
          : 0;

        return {
          divisionId: div.id,
          divisionName: div.name,
          studentCount: divStudents.length,
          totalExamsConducted: divExams.length,
          totalSubmissions: divSubmissions.length,
          averageScorePercentage: avgScore,
          passRatePercentage: passRate,
        };
      }),
    };
  });

  // Student progress — real averages only; standing only when data exists
  const studentProgressList = students.map((s) => {
    const sSubmissions = activeSubs.filter((sub) => sub.studentId === s.id);
    const avgScore = sSubmissions.length > 0
      ? Math.round(sSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / sSubmissions.length)
      : 0;
    const cls = classes.find((c) => c.id === s.classId);
    const div = divisions.find((d) => d.id === s.divisionId);

    let standing = 'No Attempts Yet';
    if (sSubmissions.length > 0) {
      standing = avgScore >= 90 ? 'Diamond Scholar (Distinction)'
        : avgScore >= 75 ? 'Gold Scholar (First Class)'
        : avgScore >= 60 ? 'Silver Scholar (Second Class)'
        : avgScore >= 40 ? 'Pass'
        : 'Needs Improvement';
    }

    return {
      id: s.id,
      rollNo: s.rollNo || 'N/A',
      name: s.name,
      className: cls?.name || 'N/A',
      divisionName: div?.name || 'N/A',
      examsAttempted: sSubmissions.length,
      averagePercentage: avgScore,
      bonusPoints: s.bonusPoints ?? 0,
      standing,
    };
  });

  // Subject performance — real data only
  const subjectPerformance = subjects.map((subj) => {
    const subjExams = exams.filter((e) => e.subjectId === subj.id);
    const examIds = new Set(subjExams.map((e) => e.id));
    const subjSubmissions = submissions.filter((sub) => examIds.has(sub.examId));
    const avg = subjSubmissions.length > 0
      ? Math.round(subjSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / subjSubmissions.length)
      : 0;
    const passCount = subjSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
    const passRate = subjSubmissions.length > 0
      ? Math.round((passCount / subjSubmissions.length) * 100)
      : 0;

    return {
      subjectId: subj.id,
      subjectName: subj.name,
      subjectCode: subj.code,
      totalExams: subjExams.length,
      totalEvaluations: subjSubmissions.length,
      averageScore: avg,
      passRatePercentage: passRate,
    };
  });

  // Hierarchical performance — real data only
  const hierarchicalPerformance = classes.map((c) => {
    const classDivs = divisions.filter((d) => d.classId === c.id);
    const classStudents = students.filter((s) => s.classId === c.id);
    const classExams = exams.filter((ex) => ex.targetClassId === c.id || ex.classId === c.id);
    const classSubmissions = submissions.filter((sub) =>
      classStudents.some((s) => s.id === sub.studentId)
    );
    const classAvg = classSubmissions.length > 0
      ? Math.round(classSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / classSubmissions.length)
      : 0;
    const classPassCount = classSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
    const classPassRate = classSubmissions.length > 0
      ? Math.round((classPassCount / classSubmissions.length) * 100)
      : 0;

    const divisionsData = classDivs.map((div) => {
      const divStudents = classStudents.filter((s) => s.divisionId === div.id);
      const divStudentIds = new Set(divStudents.map((s) => s.id));
      const divSubmissions = classSubmissions.filter((sub) => divStudentIds.has(sub.studentId));
      const divAvg = divSubmissions.length > 0
        ? Math.round(divSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / divSubmissions.length)
        : 0;
      const divPassCount = divSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
      const divPassRate = divSubmissions.length > 0
        ? Math.round((divPassCount / divSubmissions.length) * 100)
        : 0;

      const subjectsData = subjects.map((subj) => {
        const subjExams = classExams.filter(
          (e) =>
            e.subjectId === subj.id &&
            (!e.targetDivisionId || e.targetDivisionId === 'all' || e.targetDivisionId === div.id || e.divisionId === div.id)
        );
        const subjExamIds = new Set(subjExams.map((e) => e.id));
        const subjSubmissions = divSubmissions.filter(
          (sub) => subjExamIds.has(sub.examId) || sub.subjectName === subj.name || (sub as any).subjectId === subj.id
        );
        const subCount = subjSubmissions.length;
        const avgScore = subCount > 0
          ? Math.round(subjSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / subCount)
          : 0;
        const passedCount = subjSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
        const passRate = subCount > 0 ? Math.round((passedCount / subCount) * 100) : 0;
        const highestScore = subCount > 0 ? Math.max(...subjSubmissions.map((s) => Number(s.percentage) || 0)) : 0;
        const lowestScore = subCount > 0 ? Math.min(...subjSubmissions.map((s) => Number(s.percentage) || 0)) : 0;

        return {
          subjectId: subj.id,
          subjectName: subj.name,
          subjectCode: subj.code,
          icon: subj.icon || 'BookOpen',
          totalExams: subjExams.length,
          totalEvaluations: subCount,
          averageScore: avgScore,
          passRatePercentage: passRate,
          highestScore,
          lowestScore,
          totalPassed: passedCount,
          totalFailed: subCount - passedCount,
        };
      });

      return {
        divisionId: div.id,
        divisionName: div.name,
        roomNumber: div.roomNumber || 'N/A',
        studentCount: divStudents.length,
        totalSubmissions: divSubmissions.length,
        averageScorePercentage: divAvg,
        passRatePercentage: divPassRate,
        subjects: subjectsData,
      };
    });

    return {
      classId: c.id,
      className: c.name,
      level: c.level,
      totalDivisions: classDivs.length,
      totalStudents: classStudents.length,
      totalExams: classExams.length,
      totalSubmissions: classSubmissions.length,
      overallAverage: classAvg,
      overallPassRate: classPassRate,
      divisions: divisionsData,
    };
  });

  // Class & Division breakdown for report cards — real pass rates
  const classDivisionBreakdown = classDivisionStats.flatMap((cls) =>
    cls.divisions.map((div) => ({
      className: cls.className,
      divisionName: div.divisionName,
      studentCount: div.studentCount,
      testsConducted: div.totalExamsConducted,
      totalSubmissions: div.totalSubmissions,
      averagePercentage: div.averageScorePercentage,
      passRate: div.passRatePercentage ?? 0,
    }))
  );

  // Real proctoring numbers (no padding)
  const cleanSubmissions = submissions.filter((s) => !s.cheatingFlagged).length;
  const windowBlurIncidents = cheatingAudits.filter((a) => a.action === 'focus_loss' || a.action === 'tab_switch').length;
  const fullscreenExits = cheatingAudits.filter((a) => a.action === 'fullscreen_exit').length;
  const complianceRate = submissions.length > 0
    ? Math.round((cleanSubmissions / submissions.length) * 1000) / 10
    : 100;

  // School config (single source of truth for branding)
  const schoolConfig = {
    schoolName: 'Nexus Ranaji English Medium High School',
    boardAffiliation: 'Central Board of Secondary Education (CBSE)',
    affiliationCode: '41029',
    schoolCode: '10482',
    academicYear: academicYears?.find((ay: any) => ay.isCurrent)?.name || '2026-2027',
  };

  res.json({
    generatedAt: new Date().toISOString(),
    ...schoolConfig,
    reportReferenceNumber: `NRES/EXAM/${schoolConfig.academicYear.replace('-', '-')}/REP-${Date.now().toString().slice(-4)}`,
    examinationCycle: 'Term 1 & Term 2 Annual Assessment Report',
    summary: {
      totalTeachers: teachersCount,
      totalStudents: students.length,
      totalParents: parentsCount,
      totalExamsConducted: exams.length,
      totalSubmissionsEvaluated: submissions.length,
      overallPassRate,
      overallAverageScore,
      totalActiveClasses: classes.length,
      totalDivisions: divisions.length,
      systemCheatingIncidents: cheatingAudits.length,
    },
    overview: {
      totalTeachers: teachersCount,
      totalStudents: students.length,
      totalParents: parentsCount,
      totalExamsCreated: exams.length,
      totalSubmissionsRecorded: submissions.length,
      totalActiveClasses: classes.length,
      totalDivisions: divisions.length,
      systemCheatingIncidents: cheatingAudits.length,
    },
    cbseGradeDistribution,
    proctoringAudit: {
      totalProctoredSessions: submissions.length,
      cleanSubmissions,
      flaggedViolations: cheatingAudits.length,
      windowBlurIncidents,
      fullscreenExits,
      complianceRate: `${complianceRate}%`,
    },
    classDivisionBreakdown,
    classDivisionStats,
    studentProgressList: (() => {
      const { limit, offset } = parsePagination(req, 500, 2000);
      return studentProgressList.slice(offset, offset + limit);
    })(),
    pagination: (() => {
      const { limit, offset } = parsePagination(req, 500, 2000);
      return {
        total: studentProgressList.length,
        limit,
        offset,
        hasMore: offset + limit < studentProgressList.length,
      };
    })(),
    subjectPerformance,
    hierarchicalPerformance,
  });
});

// ==========================================
// Centralized Notifications API Endpoints
// ==========================================
app.get('/api/notifications', requireAuth, async (req, res) => {
  await emitApproachingExamNotifications();
  if (isPostgresMode()) {
    try {
      const caller = req.user;
      const repos = runtimeStorage.getRepositories();
      const linkedChildIds = caller.role === 'parent' ? await repos.userAuth.getLinkedChildIds(caller.id) : [];
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
      const allVisible = await repos.notifications.listVisibleForUser(
        { userId: caller.id, role: caller.role, linkedChildIds },
        { page: 1, limit: 1000 }
      );
      const normalized = allVisible.items.map((n: any) => ({
        ...n,
        timestamp: n.timestamp || n.createdAt || new Date().toISOString(),
      }));
      const unreadCount = normalized.filter((n) => !n.read).length;
      const paged = paginateArray(normalized, { query: { page: String(page), limit: String(limit) } } as any);
      return res.json({
        notifications: paged.items,
        unreadCount,
        pagination: paged.pagination,
        total: paged.pagination.total,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const caller = req.user;
  const linkedChildIds = getParentLinkedChildIds(caller);

  const userNotifications = (appNotifications || [])
    .filter((n) => isNotificationVisibleToUser(caller, n, linkedChildIds))
    .map((n) => ({
      ...n,
      timestamp: n.timestamp || n.createdAt || new Date().toISOString(),
      read: isNotificationReadByUser(n, caller.id),
    }));

  const unreadCount = userNotifications.filter((n) => !n.read).length;
  const { items, pagination } = paginateArray(userNotifications, req);
  res.json({
    notifications: items,
    unreadCount,
    pagination,
    total: pagination.total,
  });
});

// Admin: Notification Management Overview (History + Read/Delivery Stats)
app.get('/api/admin/notifications/overview', requireAuth, requireRole('superadmin'), async (_req, res) => {
  try {
    if (isPostgresMode()) {
      const resRows = await pool.query(
        `SELECT n.id, n.title, n.message, n.category, n.target_role, n.target_user_id,
                n.link_tab, n.link_id, n.metadata, n.event_key, n.created_at,
                COUNT(nr.user_id)::int AS read_count
         FROM notifications n
         LEFT JOIN notification_reads nr ON nr.notification_id = n.id
         GROUP BY n.id
         ORDER BY n.created_at DESC
         LIMIT 200`
      );
      const notifications = resRows.rows.map((r: any) => ({
        id: r.id,
        title: r.title,
        message: r.message,
        category: r.category,
        targetRole: r.target_role,
        targetUserId: r.target_user_id,
        linkTab: r.link_tab,
        linkId: r.link_id,
        metadata: r.metadata || {},
        timestamp: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        readCount: Number(r.read_count || 0),
      }));
      return res.json({ notifications, total: notifications.length });
    }
    const notifications = (appNotifications || []).slice(0, 200).map((n: any) => ({
      ...n,
      timestamp: n.timestamp || n.createdAt || new Date().toISOString(),
      readCount: Array.isArray(n.readBy) ? n.readBy.length : n.read ? 1 : 0,
    }));
    return res.json({ notifications, total: notifications.length });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

// Admin: Broadcast Targeted Announcement / Urgent Notification
app.post('/api/admin/notifications/broadcast', requireAuth, requireRole('superadmin'), async (req, res) => {
  try {
    const { title, message, roles, classId, divisionId, urgent, linkTab } = req.body || {};
    if (!title || !message) {
      return res.status(400).json({ error: 'Title and message are required.' });
    }
    const targetRoles: string[] =
      Array.isArray(roles) && roles.length > 0 ? roles.map((r) => String(r).toLowerCase()) : ['all'];
    const cleanClassId = typeof classId === 'string' && classId.trim() ? classId.trim() : '';
    const cleanDivId = typeof divisionId === 'string' && divisionId.trim() ? divisionId.trim() : '';
    const isUrgent = Boolean(urgent);
    const allUsersList = await loadAllUsersForNotifications();
    const broadcastId = `bcast-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    let deliveredCount = 0;

    for (const u of allUsersList) {
      if (!u || u.role === 'superadmin') continue;
      if (u.accountStatus && u.accountStatus !== 'active') continue;
      const roleMatch = targetRoles.includes('all') || targetRoles.includes(u.role);
      if (!roleMatch) continue;

      if (cleanClassId) {
        if (u.role === 'student') {
          if (u.classId !== cleanClassId) continue;
          if (cleanDivId && cleanDivId !== 'all' && u.divisionId !== cleanDivId) continue;
        } else if (u.role === 'teacher') {
          if (!canTeacherAccessClass(u, cleanClassId)) continue;
        } else if (u.role === 'parent') {
          const children = allUsersList.filter(
            (c) => c.role === 'student' && ((Array.isArray(u.childrenIds) && u.childrenIds.includes(c.id)) || c.parentId === u.id)
          );
          const matchChild = children.some(
            (c) => c.classId === cleanClassId && (!cleanDivId || cleanDivId === 'all' || c.divisionId === cleanDivId)
          );
          if (!matchChild) continue;
        }
      }

      if (
        await persistNotification({
          title: isUrgent ? `URGENT: ${String(title).trim()}` : String(title).trim(),
          message: String(message).trim(),
          category: isUrgent ? 'admin' : 'announcement',
          targetRole: u.role,
          targetUserId: u.id,
          linkTab: linkTab || 'notices',
          linkId: broadcastId,
          metadata: {
            broadcastId,
            urgent: isUrgent,
            classId: cleanClassId || undefined,
            divisionId: cleanDivId || undefined,
            senderId: req.user.id,
          },
          eventKey: `admin_bcast:${broadcastId}:${u.id}`,
        })
      ) {
        deliveredCount++;
      }
    }

    if (!isPostgresMode() && deliveredCount > 0) saveStateToDisk();
    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: 'superadmin',
      action: 'admin_notification_broadcast',
      targetType: 'notification',
      targetId: broadcastId,
      details: { targetRoles, classId: cleanClassId || null, urgent: isUrgent, deliveredCount },
    });

    return res.status(201).json({
      success: true,
      broadcastId,
      deliveredCount,
      message: `Broadcast delivered to ${deliveredCount} recipient(s).`,
    });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

// Admin: Grant/Revoke Faculty permission to publish school-wide notices
app.patch('/api/admin/users/:id/notice-permission', requireAuth, requireRole('superadmin'), async (req, res) => {
  try {
    const { id } = req.params;
    const allow = Boolean(req.body?.canPublishSchoolNotices);
    if (isPostgresMode()) {
      await ensurePhase10Schema();
      const upd = await pool.query(
        `UPDATE users SET can_publish_school_notices = $1 WHERE id = $2 AND role = 'teacher' RETURNING id`,
        [allow, id]
      );
      if (upd.rowCount === 0) return res.status(404).json({ error: 'Faculty account not found.' });
    } else {
      const teacher = users.find((u) => u.id === id && u.role === 'teacher');
      if (!teacher) return res.status(404).json({ error: 'Faculty account not found.' });
      facultySchoolNoticePermissionStore[id] = allow;
      saveStateToDisk();
    }
    await persistNotification({
      title: allow ? 'School-Wide Notice Permission Granted' : 'School-Wide Notice Permission Revoked',
      message: allow
        ? 'Admin has granted your faculty account permission to publish school-wide notices.'
        : 'Admin has restricted your notice publishing to assigned classes only.',
      category: 'admin',
      targetRole: 'teacher',
      targetUserId: id,
      linkTab: 'notices',
      linkId: id,
      metadata: { eventType: 'notice_permission_changed', canPublishSchoolNotices: allow },
      eventKey: `notice_perm:${id}:${Date.now()}`,
    });
    return res.json({ success: true, userId: id, canPublishSchoolNotices: allow });
  } catch (err: any) {
    return sendPgRouteError(res, err);
  }
});

// Background scheduled job for time-based exam reminders (24h, 15m, and Starting Now)
const examNotificationScheduler = setInterval(() => {
  void emitApproachingExamNotifications();
}, 30_000);
if (typeof examNotificationScheduler.unref === 'function') {
  examNotificationScheduler.unref();
}

app.patch('/api/notifications/:id/read', requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const caller = req.user;
      const repos = runtimeStorage.getRepositories();
      const linkedChildIds = caller.role === 'parent' ? await repos.userAuth.getLinkedChildIds(caller.id) : [];
      const notif = await repos.notifications.findById(id, undefined, {
        userId: caller.id,
        role: caller.role,
        linkedChildIds,
      });
      if (!notif) {
        return res.status(404).json({ error: 'Notification not found' });
      }
      await repos.notifications.markReadForUser(id, caller.id, undefined, {
        role: caller.role,
        linkedChildIds,
      });
      return res.json({
        success: true,
        notification: {
          ...notif,
          read: true,
        },
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const caller = req.user;
  const notif = (appNotifications || []).find((n) => n.id === id);
  if (!notif) {
    return res.status(404).json({ error: 'Notification not found' });
  }

  const linkedChildIds = getParentLinkedChildIds(caller);
  if (!isNotificationVisibleToUser(caller, notif, linkedChildIds)) {
    return res.status(403).json({ error: 'Access denied: you are not authorized to update this notification.' });
  }

  markNotificationReadForUser(notif, caller.id);
  saveStateToDisk();
  return res.json({
    success: true,
    notification: {
      ...notif,
      read: isNotificationReadByUser(notif, caller.id),
    },
  });
});

app.post('/api/notifications/read-all', requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const caller = req.user;
      const repos = runtimeStorage.getRepositories();
      const linkedChildIds = caller.role === 'parent' ? await repos.userAuth.getLinkedChildIds(caller.id) : [];
      const visible = await repos.notifications.listVisibleForUser(
        { userId: caller.id, role: caller.role, linkedChildIds },
        { page: 1, limit: 1000 }
      );
      await repos.notifications.markAllReadForUser(
        caller.id,
        visible.items.map((n) => n.id)
      );
      return res.json({ success: true });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const caller = req.user;
  const linkedChildIds = getParentLinkedChildIds(caller);

  (appNotifications || []).forEach((n) => {
    if (isNotificationVisibleToUser(caller, n, linkedChildIds)) {
      markNotificationReadForUser(n, caller.id);
    }
  });
  saveStateToDisk();

  res.json({ success: true });
});

app.post('/api/notifications', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { title, message, category, targetRole, targetUserId, linkTab, linkId, metadata } = req.body;
      if (!title || !message) {
        return res.status(400).json({ error: 'Title and message are required' });
      }
      const repos = runtimeStorage.getRepositories();
      const cleanTargetUid = typeof targetUserId === 'string' && targetUserId.trim().length > 0 ? targetUserId.trim() : undefined;
      if (req.user.role === 'teacher' && cleanTargetUid) {
        const targetUser = await repos.userAuth.findById(cleanTargetUid);
        if (!targetUser) return res.status(404).json({ error: 'Target user not found.' });
        if (targetUser.role === 'student' && !canTeacherAccessClass(req.user, targetUser.classId)) {
          return res.status(403).json({ error: 'Teachers cannot send targeted notifications to students outside assigned classes.' });
        }
      }
      const newNotif = {
        id: `notif-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
        title,
        message,
        category: category || 'announcement',
        targetRole: targetRole || 'all',
        targetUserId: cleanTargetUid,
        linkTab: linkTab || 'exams',
        linkId,
        metadata: metadata || {},
        legacyReadAll: false,
        createdAt: new Date().toISOString(),
      };
      await repos.notifications.createIfNotExists(newNotif);
      return res.status(201).json({ success: true, notification: { ...newNotif, read: false, readBy: [] } });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { title, message, category, targetRole, targetUserId, linkTab, linkId, metadata } = req.body;
  if (!title || !message) {
    return res.status(400).json({ error: 'Title and message are required' });
  }

  const cleanTargetUid = typeof targetUserId === 'string' && targetUserId.trim().length > 0 ? targetUserId.trim() : undefined;
  if (req.user.role === 'teacher' && cleanTargetUid) {
    const targetUser = users.find((u) => u.id === cleanTargetUid);
    if (!targetUser) {
      return res.status(404).json({ error: 'Target user not found.' });
    }
    if (targetUser.role === 'student' && !canTeacherAccessClass(req.user, targetUser.classId)) {
      return res.status(403).json({ error: 'Teachers cannot send targeted notifications to students outside assigned classes.' });
    }
  }

  const newNotif = {
    id: `notif-${Date.now()}`,
    title,
    message,
    category: category || 'announcement',
    targetRole: targetRole || 'all',
    targetUserId: cleanTargetUid,
    linkTab: linkTab || 'exams',
    linkId,
    metadata: metadata || {},
    timestamp: new Date().toISOString(),
    read: false,
    readBy: [],
  };

  appNotifications.unshift(newNotif);
  saveStateToDisk();
  res.status(201).json({ success: true, notification: newNotif });
});

// Student Window Blur Cheating Audit Logger
app.post('/api/student/cheating-event', requireAuth, requireRole('student'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { examId, reason, eventId } = req.body;
      const student = req.user;
      const repos = runtimeStorage.getRepositories();
      const exam = await repos.exams.findById(examId);
      if (!exam) return res.status(404).json({ error: 'Exam not found' });
      const { matchesClass, matchesDiv } = doesExamMatchStudent(exam, student);
      if (exam.status !== 'published' || !matchesClass || !matchesDiv) {
        return res.status(403).json({ error: 'Not authorized to access this exam.', locked: true });
      }
      const existingSub = await repos.attemptsAndSubmissions.findActiveSubmission(exam.id, student.id);
      if (existingSub) {
        return res.status(403).json({ error: 'Exam already submitted.', locked: true });
      }
      const now = new Date();
      if (now < new Date(exam.startTime) || now > new Date(exam.endTime)) {
        return res.status(403).json({ error: 'Examination window is not active.', locked: true });
      }
      const attempt = await repos.attemptsAndSubmissions.createOrGetAttempt({
        id: `att-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        examId: exam.id,
        studentId: student.id,
        startedAt: now.toISOString(),
        savedAnswers: {},
        serverViolationCount: 0,
        processedEventIds: [],
        status: 'in_progress',
        rescheduled: false,
      });
      if (attempt.status === 'completed' || attempt.status === 'expired') {
        return res.status(403).json({ error: 'Cannot log proctoring event on a closed or expired attempt.', locked: true, attemptStatus: attempt.status });
      }
      const timing = getAttemptTiming(exam, attempt, Date.now());
      if (timing.isBeyondGrace) {
        return res.status(403).json({ error: 'Examination timer has expired.', locked: true, expired: true });
      }
      const rawEventKey = eventId || req.headers['idempotency-key'] || req.body?.idempotencyKey;
      const cleanEventId = typeof rawEventKey === 'string' && rawEventKey.trim().length > 0 ? rawEventKey.trim() : `evt-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const result = await repos.attemptsAndSubmissions.recordProctoringEvent({
        auditId: `cht-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
        examId: exam.id,
        studentId: student.id,
        eventId: cleanEventId,
        studentName: student.name,
        studentRollNo: student.rollNo || 'NRES-ST-001',
        examTitle: exam.title,
        reason: reason || 'Window focus loss',
      });
      return res.json({
        message: result.duplicate ? 'Duplicate proctoring event acknowledged without inflation' : 'Proctoring event recorded',
        duplicate: result.duplicate,
        actionTaken: result.actionTaken,
        violationCount: result.violationCount,
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { examId, violationCount, reason, eventId } = req.body;
  const student = req.user;
  const exam = exams.find((e) => e.id === examId);
  const eligibility = canStudentTakeExam(student, exam);
  if (!eligibility.allowed) {
    return res.status(eligibility.status).json({ error: eligibility.error, locked: eligibility.status === 403 });
  }

  let attempt = getActiveExamAttempt(exam.id, student.id);
  if (!attempt) {
    attempt = {
      id: `att-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      examId: exam.id,
      studentId: student.id,
      startedAt: new Date().toISOString(),
      savedAnswers: {},
      serverViolationCount: 0,
      processedEventIds: [],
      status: 'in_progress',
    };
    examAttempts.push(attempt);
  }

  if (attempt.status === 'completed' || attempt.status === 'expired') {
    return res.status(403).json({
      error: 'Cannot log proctoring event on a closed or expired attempt.',
      locked: true,
      attemptStatus: attempt.status,
    });
  }

  const timing = getAttemptTiming(exam, attempt, Date.now());
  if (timing.isBeyondGrace) {
    return res.status(403).json({
      error: 'Examination timer has expired.',
      locked: true,
      expired: true,
    });
  }

  const rawEventKey = eventId || req.headers['idempotency-key'] || req.body?.idempotencyKey;
  const cleanEventId = typeof rawEventKey === 'string' && rawEventKey.trim().length > 0 ? rawEventKey.trim() : '';
  if (!Array.isArray(attempt.processedEventIds)) {
    attempt.processedEventIds = [];
  }
  if (cleanEventId && attempt.processedEventIds.includes(cleanEventId)) {
    const currentCount = Number(attempt.serverViolationCount) || 0;
    const currentAction = currentCount >= 3 ? 'Flagged & Force-Submitted' : currentCount === 2 ? 'Warning 2' : 'Warning 1';
    return res.json({
      message: 'Duplicate proctoring event acknowledged without inflation',
      duplicate: true,
      actionTaken: currentAction,
      violationCount: currentCount,
    });
  }

  const attemptAuditCount = getExamCheatingAuditsForAttempt(student.id, exam.id, attempt.id).length;
  const previousCount = Math.max(Number(attempt.serverViolationCount) || 0, attemptAuditCount);
  const requestedCount = Number(violationCount);
  const nextViolationCount = Math.max(
    previousCount + 1,
    Number.isFinite(requestedCount) ? Math.floor(requestedCount) : 1
  );
  attempt.serverViolationCount = nextViolationCount;
  if (cleanEventId) {
    attempt.processedEventIds.push(cleanEventId);
    if (attempt.processedEventIds.length > 100) {
      attempt.processedEventIds.shift();
    }
  }

  const action = nextViolationCount >= 3 ? 'Flagged & Force-Submitted' : nextViolationCount === 2 ? 'Warning 2' : 'Warning 1';

  cheatingAudits.unshift({
    id: `cht-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
    attemptId: attempt.id,
    superseded: false,
    eventId: cleanEventId || null,
    timestamp: new Date().toISOString(),
    studentId: student.id,
    studentName: student.name,
    studentRollNo: student.rollNo || 'NRES-ST-001',
    examId: exam.id,
    examTitle: exam.title,
    violationCount: nextViolationCount,
    actionTaken: action,
    details: reason || `Window blur focus switch detected (#${nextViolationCount})`,
  });
  if (cheatingAudits.length > 500) cheatingAudits.pop();

  saveStateToDisk();
  res.json({
    message: 'Window blur audit recorded',
    actionTaken: action,
    violationCount: nextViolationCount,
  });
});

// Support Ticket Helpdesk System: Open -> In Progress -> Resolved
app.get('/api/tickets', requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const user = req.user;
      if (user.role !== 'parent' && user.role !== 'teacher' && user.role !== 'superadmin') {
        return res.status(403).json({ error: 'Not authorized to view support tickets' });
      }
      const list = await runtimeStorage.getRepositories().communications.listSupportTickets(
        user.role === 'parent'
          ? { parentId: user.id }
          : user.role === 'teacher'
          ? { recipientId: user.id }
          : {},
        undefined,
        { id: user.id, role: user.role }
      );
      const { items, pagination } = paginateArray(list, req);
      return res.json({ tickets: items, pagination, total: pagination.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const user = req.user;

  let list = supportTickets;
  if (user.role === 'parent') {
    list = supportTickets.filter((t) => t.parentId === user.id);
  } else if (user.role === 'teacher') {
    list = supportTickets.filter((t) => t.recipientId === user.id);
  } else if (user.role !== 'superadmin') {
    return res.status(403).json({ error: 'Not authorized to view support tickets' });
  }

  const { items, pagination } = paginateArray(list, req);
  res.json({ tickets: items, pagination, total: pagination.total });
});

app.post('/api/tickets', requireAuth, requireRole('parent', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { studentId, recipientId, subject, category, message, priority } = req.body;
      const repos = runtimeStorage.getRepositories();
      const parent =
        req.user.role === 'parent'
          ? req.user
          : req.body.parentId
          ? await repos.userAuth.findById(String(req.body.parentId))
          : null;
      if (!parent || parent.role !== 'parent') {
        return res.status(400).json({ error: 'Parent account is required to open a support ticket' });
      }
      const student = studentId ? await repos.userAuth.findById(String(studentId)) : null;
      const parentChildIds = await repos.userAuth.getLinkedChildIds(parent.id);
      if (!student || student.role !== 'student' || !parentChildIds.includes(student.id)) {
        return res.status(403).json({ error: 'You may only open tickets for your linked children' });
      }
      const cleanRecipientId = typeof recipientId === 'string' ? recipientId.trim() : '';
      if (!cleanRecipientId) {
        return res.status(400).json({ error: 'Assigned subject teacher recipientId is required.' });
      }
      const rawRecipient = await repos.userAuth.findById(cleanRecipientId);
      const recipient = rawRecipient ? await hydratePgUserForAuth(rawRecipient) : null;
      if (!recipient) {
        return res.status(404).json({ error: 'Selected teacher recipient was not found.' });
      }
      if (recipient.role !== 'teacher') {
        return res.status(400).json({ error: "Inquiries must be directed to your child's assigned subject teachers, not management." });
      }
      if (!canTeacherAccessClass(recipient, student.classId)) {
        return res.status(403).json({ error: "Selected teacher is not assigned to your child's class." });
      }
      if (!subject || !message) {
        return res.status(400).json({ error: 'Subject and message are required' });
      }
      const [allCls, allDiv] = await Promise.all([
        repos.academicStructure.listClasses(),
        repos.academicStructure.listDivisions(),
      ]);
      const cls = allCls.find((c) => c.id === student.classId);
      const div = allDiv.find((d) => d.id === student.divisionId);
      const created = await repos.communications.createSupportTicket(
        {
          id: `tkt-${Date.now().toString().slice(-4)}-${crypto.randomBytes(2).toString('hex')}`,
          parentId: parent.id,
          studentId: student.id,
          recipientId: recipient.id,
          subject,
          category: category || 'Subject Academic Query',
          message,
          status: 'Open',
          priority: priority || 'medium',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        undefined,
        { id: req.user.id, role: req.user.role, linkedChildIds: parentChildIds }
      );
      return res.status(201).json({
        message: 'Support query submitted successfully',
        ticket: {
          ...created,
          parentName: parent.name,
          studentName: student.name,
          studentClass: `${cls?.name || 'N/A'} - ${div?.name || 'N/A'}`,
          recipientName: recipient.name,
          recipientRole: 'teacher',
          replies: [],
        },
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { studentId, recipientId, subject, category, message, priority } = req.body;
  const parent = req.user.role === 'parent' ? req.user : users.find((u) => u.id === req.body.parentId && u.role === 'parent');
  if (!parent) {
    return res.status(400).json({ error: 'Parent account is required to open a support ticket' });
  }

  const student = users.find((u) => u.id === studentId && u.role === 'student');
  if (!student || !canParentAccessStudent(parent, student)) {
    return res.status(403).json({ error: 'You may only open tickets for your linked children' });
  }

  const cleanRecipientId = typeof recipientId === 'string' ? recipientId.trim() : '';
  if (!cleanRecipientId) {
    return res.status(400).json({ error: 'Assigned subject teacher recipientId is required.' });
  }
  const recipient = users.find((u) => u.id === cleanRecipientId);
  if (!recipient) {
    return res.status(404).json({ error: 'Selected teacher recipient was not found.' });
  }
  if (recipient.role !== 'teacher') {
    return res.status(400).json({ error: 'Inquiries must be directed to your child\'s assigned subject teachers, not management.' });
  }
  if (!canTeacherAccessClass(recipient, student.classId)) {
    return res.status(403).json({ error: 'Selected teacher is not assigned to your child\'s class.' });
  }

  if (!subject || !message) {
    return res.status(400).json({ error: 'Subject and message are required' });
  }

  // Prevent duplicate submission of identical open tickets
  const isDuplicate = supportTickets.some(
    (t) =>
      t.parentId === parent.id &&
      t.studentId === student.id &&
      t.subject.trim().toLowerCase() === subject.trim().toLowerCase() &&
      t.message.trim().toLowerCase() === message.trim().toLowerCase() &&
      t.status === 'Open'
  );
  if (isDuplicate) {
    return res.status(409).json({ error: 'A ticket with this exact subject and message is already open. Please wait for faculty response.' });
  }

  const cls = classes.find((c) => c.id === student.classId);
  const div = divisions.find((d) => d.id === student.divisionId);

  const newTicket = {
    id: `tkt-${Date.now().toString().slice(-4)}`,
    parentId: parent.id,
    parentName: parent.name,
    studentId: student.id,
    studentName: student.name,
    studentClass: `${cls?.name || 'N/A'} - ${div?.name || 'N/A'}`,
    recipientId: recipient.id,
    recipientName: recipient.name,
    recipientRole: 'teacher',
    subject,
    category: category || 'Subject Academic Query',
    message,
    status: 'Open',
    priority: priority || 'medium',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    replies: [],
  };

  supportTickets.unshift(newTicket);
  saveStateToDisk();
  res.status(201).json({ message: 'Support query submitted successfully', ticket: newTicket });
});

// Permanent deletion of support queries
app.delete('/api/tickets/:id', requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const ticketRepo = (runtimeStorage.getRepositories().communications as any).supportTickets;
      const existing = await ticketRepo.findById(id, undefined, { id: req.user.id, role: req.user.role });
      if (!existing) {
        return res.status(404).json({ error: 'Ticket query not found' });
      }
      await ticketRepo.deleteSupportTicket(id, undefined, { id: req.user.id, role: req.user.role });
      return res.json({ message: 'Query record permanently deleted', ticket: existing });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const index = supportTickets.findIndex((t) => t.id === id);
  if (index === -1) {
    return res.status(404).json({ error: 'Ticket query not found' });
  }

  const ticket = supportTickets[index];
  const user = req.user;
  const canDelete =
    user.role === 'superadmin' ||
    (user.role === 'parent' && ticket.parentId === user.id) ||
    (user.role === 'teacher' && ticket.recipientId === user.id);
  if (!canDelete) {
    return res.status(403).json({ error: 'Not authorized to delete this ticket' });
  }

  const deleted = supportTickets.splice(index, 1)[0];
  saveStateToDisk();
  res.json({ message: 'Query record permanently deleted', ticket: deleted });
});

app.post('/api/tickets/:id/reply', requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const { message } = req.body;
      const sender = req.user;
      if (!message) return res.status(400).json({ error: 'Message cannot be empty' });
      const repos = runtimeStorage.getRepositories();
      const reply = {
        id: `rep-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
        senderId: sender.id,
        senderName: sender.name,
        senderRole: sender.role,
        message,
        timestamp: new Date().toISOString(),
      };
      await repos.communications.addTicketReply(id, reply, undefined, { id: sender.id, role: sender.role });
      const updated = await (repos.communications as any).supportTickets.findById(id, undefined, { id: sender.id, role: sender.role });
      return res.status(201).json({ message: 'Reply added', ticket: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const { message } = req.body;
  const sender = req.user;

  const ticket = supportTickets.find((t) => t.id === id);
  if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
  if (!message) return res.status(400).json({ error: 'Message cannot be empty' });

  const canReply =
    sender.role === 'superadmin' ||
    (sender.role === 'parent' && ticket.parentId === sender.id) ||
    (sender.role === 'teacher' && ticket.recipientId === sender.id);
  if (!canReply) {
    return res.status(403).json({ error: 'Not authorized to reply to this ticket' });
  }

  const reply = {
    id: `rep-${Date.now()}`,
    senderId: sender.id,
    senderName: sender.name,
    senderRole: sender.role,
    message,
    timestamp: new Date().toISOString(),
  };

  ticket.replies = ticket.replies || [];
  ticket.replies.push(reply);
  ticket.updatedAt = new Date().toISOString();

  // If replied by teacher/management and ticket was Open, advance to In Progress
  if ((sender.role === 'teacher' || sender.role === 'superadmin') && ticket.status === 'Open') {
    ticket.status = 'In Progress';
  }

  saveStateToDisk();
  res.status(201).json({ message: 'Reply added', ticket });
});

app.patch('/api/tickets/:id/status', requireAuth, requireRole('teacher', 'superadmin'), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id } = req.params;
      const { status } = req.body;
      const normStatus =
        typeof status === 'string'
          ? status.toLowerCase() === 'resolved'
            ? 'Resolved'
            : status.toLowerCase() === 'in progress'
            ? 'In Progress'
            : status.toLowerCase() === 'open'
            ? 'Open'
            : status
          : status;
      if (!['Open', 'In Progress', 'Resolved'].includes(normStatus)) {
        return res.status(400).json({ error: 'Invalid status. Must be Open, In Progress, or Resolved' });
      }
      const updated = await (runtimeStorage.getRepositories().communications as any).supportTickets.updateTicketStatus(
        id,
        normStatus as 'Open' | 'In Progress' | 'Resolved',
        undefined,
        { id: req.user.id, role: req.user.role }
      );
      if (!updated) return res.status(404).json({ error: 'Ticket not found' });
      return res.json({ message: `Ticket status updated to ${normStatus}`, ticket: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const { status } = req.body;
  const ticket = supportTickets.find((t) => t.id === id);
  if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

  if (req.user.role === 'teacher' && ticket.recipientId !== req.user.id) {
    return res.status(403).json({ error: 'Not authorized to update the status of a ticket assigned to another faculty member.' });
  }

  const normStatus = typeof status === 'string'
    ? status.toLowerCase() === 'resolved' ? 'Resolved'
    : status.toLowerCase() === 'in progress' ? 'In Progress'
    : status.toLowerCase() === 'open' ? 'Open' : status
    : status;

  if (!['Open', 'In Progress', 'Resolved'].includes(normStatus)) {
    return res.status(400).json({ error: 'Invalid status. Must be Open, In Progress, or Resolved' });
  }

  ticket.status = normStatus;
  ticket.updatedAt = new Date().toISOString();
  saveStateToDisk();
  res.json({ message: 'Status updated', ticket });
});

// Reset / Seed demonstration helper — superadmin only
app.post('/api/system/reset-demo', requireAuth, requireRole('superadmin'), (req, res) => {
  if (isPostgresMode()) {
    return res.status(400).json({ error: 'Demo state reset is disabled in PostgreSQL mode.' });
  }
  res.json({ message: 'System state active' });
});

// ==========================================
// SUPABASE / POSTGRESQL DATABASE MANAGEMENT APIS
// ==========================================

app.get('/api/database/status', requireAuth, requireRole('superadmin'), async (req, res) => {
  const storageHealth = await runtimeStorage.healthCheck();
  const configured = storageHealth.mode === 'postgres';
  const host = configured ? storageHealth.host : getDatabaseHost();

  res.json({
    configured,
    storageMode: storageHealth.mode,
    connected: storageHealth.ok,
    engine: configured ? 'postgres_adapter' : 'local_json_adapter',
    host: host || 'Local Container Storage',
    healthy: storageHealth.ok,
    stats: {
      users: users.length,
      exams: exams.length,
      submissions: submissions.length,
      questions: questionBank.length,
      notices: schoolNotices.length
    }
  });
});

app.post('/api/database/connect', (req, res) => {
  return res.status(403).json({
    error: 'Runtime database configuration is disabled in production. Database connection is managed via environment variables (DATABASE_URL) only.'
  });
});

app.post('/api/database/sync', requireAuth, requireRole('superadmin'), async (req, res) => {
  opsMetrics.recordSecurityEvent('admin_action');
  opsLogger.security({
    event: 'ADMIN_DB_ACTION',
    action: 'database_sync',
    requestId: (req as any).requestId || null,
    userId: (req as any).user?.id || null,
    role: (req as any).user?.role || null,
  });
  try {
    if (!isDatabaseConfigured()) {
      return res.status(400).json({ error: 'No PostgreSQL database is currently configured.' });
    }
    const payload = getSystemStatePayload();
    const ok = await saveStateToPostgres(payload);
    if (!ok) {
      return res.status(500).json({ error: 'Failed to write state snapshot to Supabase.' });
    }
    res.json({
      success: true,
      message: 'Successfully synchronized all system data to Supabase Cloud PostgreSQL!',
      timestamp: new Date().toISOString()
    });
  } catch (err: any) {
    res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Failed to sync with database' : (err.message || 'Failed to sync with database') });
  }
});

app.post('/api/database/run-migrations', requireAuth, requireRole('superadmin'), async (req, res) => {
  opsMetrics.recordSecurityEvent('admin_action');
  opsLogger.security({
    event: 'ADMIN_DB_ACTION',
    action: 'database_run_migrations',
    requestId: (req as any).requestId || null,
    userId: (req as any).user?.id || null,
    role: (req as any).user?.role || null,
  });
  try {
    if (!isDatabaseConfigured()) {
      return res.status(400).json({ error: 'Cannot run migrations without DATABASE_URL configured.' });
    }
    const result = await runAllMigrations();
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Migration execution failed' : (err.message || 'Migration execution failed') });
  }
});

// Superadmin-protected aggregate operational metrics endpoint (no credentials or school PII)
app.get('/api/admin/ops/metrics', requireAuth, requireRole('superadmin'), async (_req, res) => {
  try {
    const storageHealth = await runtimeStorage.healthCheck();
    let fileCount = 0;
    let totalBytes = 0;
    try {
      if (fs.existsSync(UPLOAD_DIR)) {
        for (const entry of fs.readdirSync(UPLOAD_DIR)) {
          const full = path.join(UPLOAD_DIR, entry);
          const st = fs.statSync(full);
          if (st.isFile()) {
            fileCount += 1;
            totalBytes += st.size;
          }
        }
      }
    } catch {
      // Non-fatal: omit partial count if directory unreadable
    }
    let backupStatus: {
      configured: boolean;
      lastBackupAt: string | null;
      status: string;
      sizeBytes?: number | null;
      sha256Prefix?: string | null;
    } = {
      configured: false,
      lastBackupAt: null,
      status: 'not_recorded',
    };
    try {
      const statusFile = path.resolve(process.cwd(), 'backups', 'last-backup-status.json');
      if (fs.existsSync(statusFile)) {
        const parsed = JSON.parse(fs.readFileSync(statusFile, 'utf-8'));
        backupStatus = {
          configured: true,
          lastBackupAt: parsed.lastBackupAt ?? parsed.createdAt ?? null,
          status: String(parsed.status || (parsed.ok ? 'ok' : 'failed')),
          sizeBytes: typeof parsed.sizeBytes === 'number' ? parsed.sizeBytes : null,
          sha256Prefix: typeof parsed.sha256 === 'string' ? parsed.sha256.slice(0, 12) : null,
        };
      }
    } catch {
      backupStatus = { configured: false, lastBackupAt: null, status: 'unreadable' };
    }
    const snapshot = opsMetrics.getSnapshot(
      {
        mode: storageHealth.mode,
        initialized: runtimeStorage.isInitialized(),
        healthy: storageHealth.ok,
        latencyMs: storageHealth.latencyMs,
        pool: runtimeStorage.getPoolStats(),
      },
      {
        uploadStorage: { fileCount, totalBytes },
        backupStatus,
      }
    );
    res.json(snapshot);
  } catch {
    res.status(500).json({ error: 'Failed to collect operational metrics' });
  }
});

// Liveness probes (process alive & not shutting down; independent of database connectivity)
app.get(['/livez', '/api/health/live'], (_req, res) => {
  if (isShuttingDown) {
    return res.status(503).json({ status: 'shutting_down' });
  }
  return res.status(200).json({
    status: 'alive',
    uptimeSeconds: Math.round(process.uptime()),
  });
});

// Readiness & compatibility health probes (require initialized storage and healthy DB)
app.get(['/readyz', '/api/health/ready', '/healthz', '/api/health'], async (_req, res) => {
  if (isShuttingDown) {
    return res.status(503).json({ status: 'unhealthy', error: 'Server is shutting down' });
  }
  if (!runtimeStorage.isInitialized()) {
    return res.status(503).json({ status: 'unhealthy', storageMode: 'uninitialized', error: 'Storage not initialized' });
  }
  try {
    const storageHealth = await runtimeStorage.healthCheck();
    if (storageHealth.ok) {
      return res.status(200).json({
        status: 'ok',
        storageMode: storageHealth.mode,
        initialized: true,
      });
    }
    return res.status(503).json({ status: 'unhealthy', storageMode: storageHealth.mode, error: 'Database check failed' });
  } catch {
    return res.status(503).json({ status: 'unhealthy', error: 'Database unavailable' });
  }
});

// Explicit 404 for unhandled API endpoints so they never return Vite HTML
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: `API endpoint ${req.method} ${req.path} not found` });
});

// Global Centralized Error Handler returning { error, requestId }
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  const requestId = (req as any).requestId || `err_${Date.now()}`;
  const statusCode = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  opsLogger.error({
    event: 'GLOBAL_ERROR_HANDLER',
    requestId,
    method: req.method,
    path: req.path,
    error: sanitizeLogText(err?.message || 'Internal Server Error'),
    status: statusCode,
  });

  if (res.headersSent) {
    return next(err);
  }

  const clientError =
    process.env.NODE_ENV === 'production' && statusCode >= 500
      ? 'Internal Server Error'
      : sanitizeLogText(err?.message || 'Internal Server Error');

  res.status(statusCode).json({
    error: clientError,
    requestId,
  });
});

// Process-level uncaught exception & unhandled rejection handlers
process.on('uncaughtException', (err: Error) => {
  opsLogger.error({
    event: 'UNCAUGHT_EXCEPTION',
    error: sanitizeLogText(err.message),
    stack: sanitizeLogText(err.stack || ''),
  });
  try {
    if (runtimeStorage.isInitialized() && runtimeStorage.getMode() === 'json') {
      saveStateToDisk();
    }
  } catch {
    // Ignore
  }
  process.exit(1);
});

process.on('unhandledRejection', (reason: any) => {
  opsLogger.error({
    event: 'UNHANDLED_REJECTION',
    reason: sanitizeLogText(reason?.message || String(reason)),
    stack: reason?.stack ? sanitizeLogText(String(reason.stack)) : undefined,
  });
  try {
    if (runtimeStorage.isInitialized() && runtimeStorage.getMode() === 'json') {
      saveStateToDisk();
    }
  } catch {
    // Ignore
  }
  process.exit(1);
});

// ==========================================
// VITE MIDDLEWARE & SERVER LAUNCH
// ==========================================
async function startServer() {
  try {
    await runtimeStorage.initialize({
      env: process.env,
      stateFilePath: STATE_FILE,
      jsonHooks: {
        getSnapshot: getSystemStatePayload,
        restoreSnapshot: applyLoadedState,
        persistToDisk: saveStateToDisk,
      },
    });
    app.locals.runtimeStorage = runtimeStorage;
    app.locals.storageAdapter = runtimeStorage.getAdapter();
  } catch (err: any) {
    console.error(JSON.stringify({
      event: 'STORAGE_INITIALIZATION_FAILED',
      error: err?.message || 'Storage initialization failed',
    }));
    process.exit(1);
  }

  const distPath = path.join(process.cwd(), 'dist');
  const distIndexPath = path.join(distPath, 'index.html');
  let distExists = fs.existsSync(distIndexPath);

  // In production, if dist/index.html is missing, run Vite build on startup
  if (!distExists && process.env.NODE_ENV === 'production') {
    console.log('[Server] Production environment detected but dist/index.html not found. Building with Vite...');
    try {
      await viteBuild();
      distExists = fs.existsSync(distIndexPath);
      console.log(`[Server] Vite build completed. distExists: ${distExists}`);
    } catch (buildErr) {
      console.error('[Server] On-startup Vite build failed:', buildErr);
    }
  }

  // If dist/index.html exists, serve production static assets
  if (distExists) {
    console.log(`[Server] Serving production static files from: ${distPath}`);
    app.use(express.static(distPath));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) {
        return next();
      }
      if (fs.existsSync(distIndexPath)) {
        res.sendFile(distIndexPath, (err) => {
          if (err && !res.headersSent) {
            console.error('[Server] Failed to send index.html:', err);
            res.status(500).send('Application loading error. Please refresh.');
          }
        });
      } else {
        res.status(503).send('Application is initializing, please refresh shortly.');
      }
    });
  } else {
    // Development or fallback: mount Vite dev middleware
    console.log('[Server] Mounting Vite development / on-demand middleware...');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    opsLogger.info({
      event: 'SERVER_STARTED',
      port: PORT,
      storageMode: runtimeStorage.isInitialized() ? runtimeStorage.getMode() : 'uninitialized',
    });
  });
  server.requestTimeout = 0; // Allow multi-minute streaming uploads up to 500 MB
  server.headersTimeout = 120000;
  server.keepAliveTimeout = 65000;

  // Graceful SIGTERM & SIGINT Termination
  const gracefulShutdown = (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    opsLogger.info({ event: 'SHUTDOWN_SIGNAL_RECEIVED', signal, inFlightRequests });

    if (runtimeStorage.isInitialized() && runtimeStorage.getMode() === 'json') {
      saveStateToDisk();
    }

    server.close(async () => {
      opsLogger.info({ event: 'SERVER_HTTP_CLOSED' });
      try {
        await runtimeStorage.shutdown();
      } catch {
        // Ignore storage shutdown error
      }
      try {
        if (pool) {
          await pool.end();
        }
      } catch (e) {
        // Ignore pool close error
      }
      process.exit(0);
    });

    setTimeout(() => {
      opsLogger.error({ event: 'FORCED_SHUTDOWN_TIMEOUT' });
      process.exit(1);
    }, 10000).unref();
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

startServer();
