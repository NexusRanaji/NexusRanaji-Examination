import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';

const PROD_DB_PATH = path.resolve('data', 'nexus_school_db.json');
const STAGING_DIR = path.resolve('staging');
const STAGING_DB_PATH = path.resolve(process.env.STAGING_DB_FILE || path.join(STAGING_DIR, 'nexus_staging_db.json'));
const STAGING_ENV_PATH = path.resolve('.env.staging');
const STAGING_CREDS_PATH = path.join(STAGING_DIR, 'STAGING_CREDENTIALS.local.txt');

if (STAGING_DB_PATH === PROD_DB_PATH) {
  console.error('REFUSING TO RUN: STAGING_DB_FILE must never point to data/nexus_school_db.json');
  process.exit(1);
}

fs.mkdirSync(path.dirname(STAGING_DB_PATH), { recursive: true });
fs.mkdirSync(STAGING_DIR, { recursive: true });

function generateTempPassword(prefix: string): string {
  return `${prefix}!${crypto.randomBytes(6).toString('base64url')}`;
}

const resetEnv = process.argv.includes('--reset-env') || !fs.existsSync(STAGING_ENV_PATH);
if (resetEnv) {
  const jwtSecret = crypto.randomBytes(32).toString('hex');
  const envContent = [
    '# Local staging configuration (gitignored - do not commit)',
    'NODE_ENV=production',
    'PORT=3100',
    `DB_FILE=${path.relative(process.cwd(), STAGING_DB_PATH).replace(/\\/g, '/')}`,
    'DATABASE_URL=',
    `JWT_SECRET=${jwtSecret}`,
    '',
  ].join('\n');
  fs.writeFileSync(STAGING_ENV_PATH, envContent, 'utf-8');
}

const pwdAdmin = generateTempPassword('UatAdm');
const pwdTAlpha = generateTempPassword('UatTchA');
const pwdTBeta = generateTempPassword('UatTchB');
const pwdStu1 = generateTempPassword('UatStu1');
const pwdStu2 = generateTempPassword('UatStu2');
const pwdStu3 = generateTempPassword('UatStu3');
const pwdPar1 = generateTempPassword('UatPar1');
const pwdPar2 = generateTempPassword('UatPar2');

const now = Date.now();
const isoOffsetMinutes = (mins: number) => new Date(now + mins * 60_000).toISOString();

const classes = [
  { id: 'uat-cls-10', name: 'UAT Standard 10', level: 10, archived: false },
  { id: 'uat-cls-9', name: 'UAT Standard 9', level: 9, archived: false },
];

const divisions = [
  { id: 'uat-div-10a', classId: 'uat-cls-10', name: 'Division A', archived: false },
  { id: 'uat-div-10b', classId: 'uat-cls-10', name: 'Division B', archived: false },
  { id: 'uat-div-9a', classId: 'uat-cls-9', name: 'Division A', archived: false },
];

const subjects = [
  { id: 'uat-sub-phy', name: 'UAT Physics', code: 'UAT-PHY-10', icon: 'Atom' },
  { id: 'uat-sub-math', name: 'UAT Mathematics', code: 'UAT-MTH-10', icon: 'Calculator' },
  { id: 'uat-sub-cs', name: 'UAT Computer Science', code: 'UAT-CS-09', icon: 'Cpu' },
];

const classSubjects = [
  { classId: 'uat-cls-10', subjectId: 'uat-sub-phy' },
  { classId: 'uat-cls-10', subjectId: 'uat-sub-math' },
  { classId: 'uat-cls-9', subjectId: 'uat-sub-cs' },
];

const users = [
  {
    id: 'uat-usr-admin',
    name: 'UAT Superadmin',
    username: 'uat.admin',
    email: 'uat.admin@staging.invalid',
    role: 'superadmin',
    password: bcrypt.hashSync(pwdAdmin, 10),
    mustChangePassword: false,
    createdAt: new Date(now).toISOString(),
  },
  {
    id: 'uat-usr-teacher-alpha',
    name: 'UAT Teacher Alpha',
    username: 'uat.teacher.alpha',
    email: 'uat.teacher.alpha@staging.invalid',
    role: 'teacher',
    password: bcrypt.hashSync(pwdTAlpha, 10),
    mustChangePassword: false,
    assignedSubjects: [
      { classId: 'uat-cls-10', divisionId: 'uat-div-10a', subjectId: 'uat-sub-phy' },
      { classId: 'uat-cls-10', divisionId: 'uat-div-10a', subjectId: 'uat-sub-math' },
      { classId: 'uat-cls-10', divisionId: 'uat-div-10b', subjectId: 'uat-sub-phy' },
    ],
    createdAt: new Date(now).toISOString(),
  },
  {
    id: 'uat-usr-teacher-beta',
    name: 'UAT Teacher Beta',
    username: 'uat.teacher.beta',
    email: 'uat.teacher.beta@staging.invalid',
    role: 'teacher',
    password: bcrypt.hashSync(pwdTBeta, 10),
    mustChangePassword: false,
    assignedSubjects: [
      { classId: 'uat-cls-9', divisionId: 'uat-div-9a', subjectId: 'uat-sub-cs' },
    ],
    createdAt: new Date(now).toISOString(),
  },
  {
    id: 'uat-usr-parent-one',
    name: 'UAT Parent One',
    username: 'uat.parent.one',
    email: 'uat.parent.one@staging.invalid',
    phone: '9000001001',
    role: 'parent',
    password: bcrypt.hashSync(pwdPar1, 10),
    mustChangePassword: false,
    childrenIds: ['uat-usr-student-one', 'uat-usr-student-two'],
    createdAt: new Date(now).toISOString(),
  },
  {
    id: 'uat-usr-parent-two',
    name: 'UAT Parent Two',
    username: 'uat.parent.two',
    email: 'uat.parent.two@staging.invalid',
    phone: '9000001002',
    role: 'parent',
    password: bcrypt.hashSync(pwdPar2, 10),
    mustChangePassword: false,
    childrenIds: ['uat-usr-student-three'],
    createdAt: new Date(now).toISOString(),
  },
  {
    id: 'uat-usr-student-one',
    name: 'UAT Student One',
    username: 'uat.student.one',
    email: 'uat.student.one@staging.invalid',
    role: 'student',
    classId: 'uat-cls-10',
    divisionId: 'uat-div-10a',
    rollNo: 'UAT-10A-01',
    parentId: 'uat-usr-parent-one',
    password: bcrypt.hashSync(pwdStu1, 10),
    mustChangePassword: false,
    bonusPoints: 0,
    createdAt: new Date(now).toISOString(),
  },
  {
    id: 'uat-usr-student-two',
    name: 'UAT Student Two',
    username: 'uat.student.two',
    email: 'uat.student.two@staging.invalid',
    role: 'student',
    classId: 'uat-cls-10',
    divisionId: 'uat-div-10b',
    rollNo: 'UAT-10B-02',
    parentId: 'uat-usr-parent-one',
    password: bcrypt.hashSync(pwdStu2, 10),
    mustChangePassword: false,
    bonusPoints: 0,
    createdAt: new Date(now).toISOString(),
  },
  {
    id: 'uat-usr-student-three',
    name: 'UAT Student Three',
    username: 'uat.student.three',
    email: 'uat.student.three@staging.invalid',
    role: 'student',
    classId: 'uat-cls-9',
    divisionId: 'uat-div-9a',
    rollNo: 'UAT-9A-03',
    parentId: 'uat-usr-parent-two',
    password: bcrypt.hashSync(pwdStu3, 10),
    mustChangePassword: false,
    bonusPoints: 0,
    createdAt: new Date(now).toISOString(),
  },
];

const questionBank = [
  {
    id: 'uat-qb-1',
    text: 'What is the SI unit of force?',
    type: 'single',
    options: [
      { id: 'opt-n', text: 'Newton' },
      { id: 'opt-j', text: 'Joule' },
      { id: 'opt-w', text: 'Watt' },
    ],
    correctAnswer: 'opt-n',
    points: 5,
    marks: 5,
    subjectId: 'uat-sub-phy',
    classId: 'uat-cls-10',
    chapterName: 'Laws of Motion',
    difficulty: 'easy',
    teacherId: 'uat-usr-teacher-alpha',
    inQuestionBank: true,
    createdAt: new Date(now).toISOString(),
  },
  {
    id: 'uat-qb-2',
    text: 'Calculate acceleration due to gravity on Earth (m/s^2).',
    type: 'numerical',
    options: [],
    correctAnswer: 9.81,
    tolerance: 0.02,
    points: 5,
    marks: 5,
    subjectId: 'uat-sub-phy',
    classId: 'uat-cls-10',
    chapterName: 'Gravitation',
    difficulty: 'medium',
    teacherId: 'uat-usr-teacher-alpha',
    inQuestionBank: true,
    createdAt: new Date(now).toISOString(),
  },
];

const exams = [
  {
    id: 'uat-exam-10a-mixed',
    title: 'UAT Physics Mixed Assessment (10-A)',
    description: 'Staging UAT exam covering single-choice, multi-select, numerical, and subjective questions.',
    subjectId: 'uat-sub-phy',
    subjectName: 'UAT Physics',
    classId: 'uat-cls-10',
    targetClassId: 'uat-cls-10',
    className: 'UAT Standard 10',
    divisionId: 'uat-div-10a',
    targetDivisionId: 'uat-div-10a',
    divisionName: 'Division A',
    teacherId: 'uat-usr-teacher-alpha',
    teacherName: 'UAT Teacher Alpha',
    status: 'published',
    startTime: isoOffsetMinutes(-15),
    endTime: isoOffsetMinutes(240),
    durationMinutes: 30,
    passingScore: 40,
    totalMarks: 20,
    questionCount: 4,
    questions: [
      {
        id: 'uat-q1',
        text: 'What is the SI unit of force?',
        type: 'single',
        options: [
          { id: 'a', text: 'Newton' },
          { id: 'b', text: 'Joule' },
        ],
        correctAnswer: 'a',
        points: 5,
        marks: 5,
      },
      {
        id: 'uat-q2',
        text: 'Select all vector quantities:',
        type: 'multi',
        options: [
          { id: 'a', text: 'Velocity' },
          { id: 'b', text: 'Mass' },
          { id: 'c', text: 'Acceleration' },
        ],
        correctAnswer: ['a', 'c'],
        points: 5,
        marks: 5,
      },
      {
        id: 'uat-q3',
        text: 'Value of g on Earth (m/s^2):',
        type: 'numerical',
        options: [],
        correctAnswer: 9.81,
        tolerance: 0.02,
        points: 5,
        marks: 5,
      },
      {
        id: 'uat-q4',
        text: 'Briefly state Newtons Second Law of Motion.',
        type: 'subjective',
        options: [],
        points: 5,
        marks: 5,
      },
    ],
    createdAt: new Date(now).toISOString(),
  },
  {
    id: 'uat-exam-10-all',
    title: 'UAT Combined Class 10 Quiz (All Divisions)',
    description: 'Accessible to both Division A and Division B students for multi-child parent review UAT.',
    subjectId: 'uat-sub-phy',
    subjectName: 'UAT Physics',
    classId: 'uat-cls-10',
    targetClassId: 'uat-cls-10',
    className: 'UAT Standard 10',
    divisionId: 'all',
    targetDivisionId: 'all',
    divisionName: 'All Divisions',
    teacherId: 'uat-usr-teacher-alpha',
    teacherName: 'UAT Teacher Alpha',
    status: 'published',
    startTime: isoOffsetMinutes(-15),
    endTime: isoOffsetMinutes(240),
    durationMinutes: 20,
    passingScore: 40,
    totalMarks: 10,
    questionCount: 2,
    questions: [
      {
        id: 'uat-qa-1',
        text: 'The Earth orbits the Sun.',
        type: 'true_false',
        options: [
          { id: 'opt-true', text: 'True' },
          { id: 'opt-false', text: 'False' },
        ],
        correctAnswer: 'opt-true',
        points: 5,
        marks: 5,
      },
      {
        id: 'uat-qa-2',
        text: 'SI unit of energy is ___',
        type: 'fill_blank',
        options: [],
        correctAnswer: 'Joule',
        points: 5,
        marks: 5,
      },
    ],
    createdAt: new Date(now).toISOString(),
  },
  {
    id: 'uat-exam-9a-cs',
    title: 'UAT Class 9 Computer Science Quiz',
    description: 'Class 9 restricted exam for cross-class isolation UAT.',
    subjectId: 'uat-sub-cs',
    subjectName: 'UAT Computer Science',
    classId: 'uat-cls-9',
    targetClassId: 'uat-cls-9',
    className: 'UAT Standard 9',
    divisionId: 'uat-div-9a',
    targetDivisionId: 'uat-div-9a',
    divisionName: 'Division A',
    teacherId: 'uat-usr-teacher-beta',
    teacherName: 'UAT Teacher Beta',
    status: 'published',
    startTime: isoOffsetMinutes(-15),
    endTime: isoOffsetMinutes(240),
    durationMinutes: 20,
    passingScore: 40,
    totalMarks: 10,
    questionCount: 1,
    questions: [
      {
        id: 'uat-q9-1',
        text: 'How many bits are in 1 byte?',
        type: 'numerical',
        options: [],
        correctAnswer: 8,
        tolerance: 0,
        points: 10,
        marks: 10,
      },
    ],
    createdAt: new Date(now).toISOString(),
  },
  {
    id: 'uat-exam-10a-draft',
    title: 'UAT Draft Physics Exam (Unpublished)',
    description: 'Draft exam for testing teacher publication and student draft-hiding.',
    subjectId: 'uat-sub-phy',
    subjectName: 'UAT Physics',
    classId: 'uat-cls-10',
    targetClassId: 'uat-cls-10',
    className: 'UAT Standard 10',
    divisionId: 'uat-div-10a',
    targetDivisionId: 'uat-div-10a',
    divisionName: 'Division A',
    teacherId: 'uat-usr-teacher-alpha',
    teacherName: 'UAT Teacher Alpha',
    status: 'draft',
    startTime: isoOffsetMinutes(-15),
    endTime: isoOffsetMinutes(240),
    durationMinutes: 20,
    passingScore: 40,
    totalMarks: 5,
    questionCount: 1,
    questions: [
      {
        id: 'uat-qd-1',
        text: 'Draft sample question',
        type: 'short',
        options: [],
        correctAnswer: 'Test',
        points: 5,
        marks: 5,
      },
    ],
    createdAt: new Date(now).toISOString(),
  },
];

const stagingDb = {
  users,
  classes,
  divisions,
  subjects,
  classSubjects,
  exams,
  questionBank,
  submissions: [],
  submissionAudits: [],
  examAttempts: [],
  cheatingAudits: [],
  studyMaterials: [],
  schoolNotices: [],
  supportTickets: [],
  appNotifications: [],
  academicConfig: {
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
    ],
  },
  auditLogs: [],
};

fs.writeFileSync(STAGING_DB_PATH, JSON.stringify(stagingDb, null, 2), 'utf-8');

const credsReport = [
  'NEXUS RANAJI — LOCAL STAGING SYNTHETIC CREDENTIALS (GITIGNORED)',
  `Generated at: ${new Date(now).toISOString()}`,
  `Staging DB: ${path.relative(process.cwd(), STAGING_DB_PATH)}`,
  '',
  'Role          | Username           | Password             | Scope',
  '--------------+--------------------+----------------------+-----------------------------------------',
  `superadmin    | uat.admin          | ${pwdAdmin.padEnd(20)} | Full institution`,
  `teacher       | uat.teacher.alpha  | ${pwdTAlpha.padEnd(20)} | uat-cls-10 (10-A & 10-B), Physics/Math`,
  `teacher       | uat.teacher.beta   | ${pwdTBeta.padEnd(20)} | uat-cls-9 (9-A), Computer Science`,
  `student       | uat.student.one    | ${pwdStu1.padEnd(20)} | uat-cls-10 / uat-div-10a`,
  `student       | uat.student.two    | ${pwdStu2.padEnd(20)} | uat-cls-10 / uat-div-10b`,
  `student       | uat.student.three  | ${pwdStu3.padEnd(20)} | uat-cls-9 / uat-div-9a`,
  `parent        | uat.parent.one     | ${pwdPar1.padEnd(20)} | Linked: uat.student.one & uat.student.two`,
  `parent        | uat.parent.two     | ${pwdPar2.padEnd(20)} | Linked: uat.student.three`,
  '',
  'Do NOT commit or share this file outside local UAT testing.',
].join('\n');

fs.writeFileSync(STAGING_CREDS_PATH, credsReport, 'utf-8');

console.log('Staging database initialized safely:', path.relative(process.cwd(), STAGING_DB_PATH));
console.log('Staging credentials written to gitignored file:', path.relative(process.cwd(), STAGING_CREDS_PATH));
