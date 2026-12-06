import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';

export interface RosterEntry {
  name: string;
  role: 'student' | 'teacher' | 'parent' | 'superadmin';
  username: string;
  email?: string;
  rollNo?: string;
  employeeId?: string;
  className?: string;
  divisionName?: string;
  linkedStudentUsername?: string;
  linkedStudentRollNo?: string;
}

export interface RosterValidationResult {
  valid: boolean;
  counts: {
    total: number;
    students: number;
    teachers: number;
    parents: number;
    superadmins: number;
  };
  classesCovered: number[];
  errors: string[];
  warnings: string[];
}

const TARGET_CLASSES = [4, 5, 6, 7, 8, 9, 10];

export function extractClassNumber(className?: string): number | null {
  if (!className) return null;
  const match = String(className).match(/\b(\d{1,2})\b/);
  return match ? Number(match[1]) : null;
}

/**
 * Validates a Phase 5 School UAT roster (supporting 60 UAT students as well as 200+ school capacity).
 * Imposes no upper student limit.
 */
export function validatePhase5Roster(entries: RosterEntry[]): RosterValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const usernames = new Set<string>();
  const emails = new Set<string>();
  const rollNos = new Set<string>();
  const studentUsernames = new Set<string>();
  const studentRolls = new Set<string>();
  const classSet = new Set<number>();

  let students = 0;
  let teachers = 0;
  let parents = 0;
  let superadmins = 0;

  // First pass: index students and check per-row uniqueness/required fields
  for (let i = 0; i < entries.length; i++) {
    const row = entries[i];
    const rowLabel = `Row ${i + 1} (${row.username || row.name || 'unnamed'})`;
    if (!row.name?.trim()) errors.push(`${rowLabel}: name is required.`);
    if (!row.username?.trim()) errors.push(`${rowLabel}: username is required.`);

    const uKey = (row.username || '').trim().toLowerCase();
    if (uKey) {
      if (usernames.has(uKey)) errors.push(`${rowLabel}: duplicate username "${row.username}".`);
      usernames.add(uKey);
    }

    const eKey = (row.email || '').trim().toLowerCase();
    if (eKey) {
      if (emails.has(eKey)) errors.push(`${rowLabel}: duplicate email "${row.email}".`);
      emails.add(eKey);
    }

    if (row.role === 'student') {
      students++;
      if (!row.rollNo?.trim()) errors.push(`${rowLabel}: student requires rollNo.`);
      if (!row.className?.trim()) errors.push(`${rowLabel}: student requires className.`);
      const rKey = (row.rollNo || '').trim().toLowerCase();
      if (rKey) {
        if (rollNos.has(rKey)) errors.push(`${rowLabel}: duplicate rollNo "${row.rollNo}".`);
        rollNos.add(rKey);
        studentRolls.add(rKey);
      }
      if (uKey) studentUsernames.add(uKey);
      const clsNum = extractClassNumber(row.className);
      if (clsNum !== null) classSet.add(clsNum);
    } else if (row.role === 'teacher') {
      teachers++;
    } else if (row.role === 'parent') {
      parents++;
    } else if (row.role === 'superadmin') {
      superadmins++;
    } else {
      errors.push(`${rowLabel}: invalid role "${row.role}".`);
    }
  }

  // Second pass: verify parent-to-student linkages
  for (let i = 0; i < entries.length; i++) {
    const row = entries[i];
    if (row.role !== 'parent') continue;
    const rowLabel = `Row ${i + 1} (${row.username})`;
    const linkedUsers = (row.linkedStudentUsername || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const linkedRolls = (row.linkedStudentRollNo || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    if (linkedUsers.length === 0 && linkedRolls.length === 0) {
      errors.push(`${rowLabel}: parent must specify linkedStudentUsername or linkedStudentRollNo.`);
      continue;
    }
    for (const lu of linkedUsers) {
      if (!studentUsernames.has(lu)) errors.push(`${rowLabel}: linkedStudentUsername "${lu}" not found among students.`);
    }
    for (const lr of linkedRolls) {
      if (!studentRolls.has(lr)) errors.push(`${rowLabel}: linkedStudentRollNo "${lr}" not found among students.`);
    }
  }

  const classesCovered = Array.from(classSet).sort((a, b) => a - b);
  for (const target of TARGET_CLASSES) {
    if (!classSet.has(target)) {
      warnings.push(`Class ${target} has 0 students in this roster.`);
    }
  }
  if (teachers === 0) errors.push('At least 1 teacher account is required for Phase 5 UAT.');
  if (superadmins === 0) warnings.push('No superadmin operator included in roster (assuming pre-existing staging operator).');

  return {
    valid: errors.length === 0,
    counts: { total: entries.length, students, teachers, parents, superadmins },
    classesCovered,
    errors,
    warnings,
  };
}

/**
 * Generates an in-memory non-PII synthetic sample roster for dry-run verification only.
 */
export function buildSyntheticDryRunRoster(studentCount = 60): RosterEntry[] {
  const entries: RosterEntry[] = [
    { name: 'DryRun Superadmin', role: 'superadmin', username: 'dryrun.admin', employeeId: 'DRY-ADM-01' },
    { name: 'DryRun Teacher 1', role: 'teacher', username: 'dryrun.teacher1', employeeId: 'DRY-FAC-01' },
    { name: 'DryRun Teacher 2', role: 'teacher', username: 'dryrun.teacher2', employeeId: 'DRY-FAC-02' },
  ];
  for (let i = 0; i < studentCount; i++) {
    const cls = TARGET_CLASSES[i % TARGET_CLASSES.length];
    const roll = `DRY-${cls}-${String(i + 1).padStart(3, '0')}`;
    const stuUser = `dryrun.stu.${i + 1}`;
    entries.push({
      name: `DryRun Student ${i + 1}`,
      role: 'student',
      username: stuUser,
      rollNo: roll,
      className: `Class ${cls}`,
      divisionName: 'Division A',
    });
    entries.push({
      name: `DryRun Parent ${i + 1}`,
      role: 'parent',
      username: `dryrun.par.${i + 1}`,
      linkedStudentUsername: stuUser,
      linkedStudentRollNo: roll,
    });
  }
  return entries;
}

function parseCliArgs(argv: string[]) {
  const args = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args.set(token, next);
        i++;
      } else {
        args.set(token, true);
      }
    }
  }
  return args;
}

function pickField(row: Record<string, any>, aliases: string[]): string {
  const keys = Object.keys(row);
  for (const alias of aliases) {
    const found = keys.find((k) => k.trim().toLowerCase() === alias.toLowerCase());
    if (found && row[found] !== undefined && row[found] !== null && String(row[found]).trim() !== '') {
      return String(row[found]).trim();
    }
  }
  return '';
}

export function loadRosterFile(absPath: string): RosterEntry[] {
  const ext = path.extname(absPath).toLowerCase();
  if (ext === '.json') {
    const parsed = JSON.parse(fs.readFileSync(absPath, 'utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  }
  if (ext === '.csv' || ext === '.xlsx' || ext === '.xls') {
    const xlsxLib = (XLSX as any).default || XLSX;
    const wb = xlsxLib.readFile(absPath);
    const firstSheet = wb.SheetNames[0];
    if (!firstSheet) return [];
    const rawRows = xlsxLib.utils.sheet_to_json(wb.Sheets[firstSheet], { defval: '' }) as Record<string, any>[];
    return rawRows.map((row) => ({
      name: pickField(row, ['Full Name', 'Name', 'Student Name', 'Teacher Name', 'FullName']),
      role: (pickField(row, ['Role', 'User Role', 'Account Type']).toLowerCase() || 'student') as RosterEntry['role'],
      username: pickField(row, ['Username', 'User ID', 'Login ID']),
      email: pickField(row, ['Email', 'Email Address', 'Institutional Email']) || undefined,
      rollNo: pickField(row, ['Roll Number', 'Roll No', 'Roll', 'RollNo']) || undefined,
      employeeId: pickField(row, ['Employee ID', 'Emp ID', 'Staff ID', 'EmpID']) || undefined,
      className: pickField(row, ['Class Name', 'Class', 'Standard', 'Grade']) || undefined,
      divisionName: pickField(row, ['Division Name', 'Division', 'Section']) || undefined,
      linkedStudentUsername: pickField(row, ['Linked Student Username', 'Student Username', 'Child Username']) || undefined,
      linkedStudentRollNo: pickField(row, ['Linked Student Roll No', 'Linked Student Roll Number', 'Student Roll No']) || undefined,
    }));
  }
  throw new Error(`Unsupported roster format "${ext}". Expected .json, .csv, .xlsx, or .xls.`);
}

export function runCli(argv: string[]): { exitCode: number; summary: string } {
  const args = parseCliArgs(argv);
  const apply = Boolean(args.get('--apply'));
  const approval = typeof args.get('--school-approval') === 'string' ? String(args.get('--school-approval')).trim() : '';
  const rosterPath = typeof args.get('--roster') === 'string' ? String(args.get('--roster')) : '';
  const sampleCount = Number(args.get('--sample-count') || 60);

  if (apply && !approval) {
    return {
      exitCode: 1,
      summary: 'REFUSED: --apply requires --school-approval "<written-approval-reference>". No accounts were created.',
    };
  }

  let roster: RosterEntry[];
  if (rosterPath) {
    const abs = path.resolve(rosterPath);
    if (!fs.existsSync(abs)) {
      return { exitCode: 1, summary: `Roster file not found: ${abs}` };
    }
    roster = loadRosterFile(abs);
  } else if (args.get('--sample-dry-run')) {
    roster = buildSyntheticDryRunRoster(sampleCount);
  } else {
    return {
      exitCode: 1,
      summary: 'Specify --roster <file.json|csv|xlsx> or --sample-dry-run [--sample-count 60|210].',
    };
  }

  const validation = validatePhase5Roster(roster);
  const mode = apply ? `APPLY_READY (Approval: ${approval})` : 'DRY_RUN (No accounts created)';
  const summary = JSON.stringify({ mode, ...validation }, null, 2);
  return { exitCode: validation.valid ? 0 : 1, summary };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('phase5-uat-workflow.ts')) {
  const res = runCli(process.argv.slice(2));
  console.log(res.summary);
  process.exit(res.exitCode);
}
