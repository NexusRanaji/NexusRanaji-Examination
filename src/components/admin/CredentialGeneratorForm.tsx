import React, { useState, useEffect } from 'react';
import { 
  Key, 
  ShieldCheck, 
  BookOpen, 
  GraduationCap, 
  Users, 
  CheckCircle2, 
  AlertTriangle, 
  Phone, 
  Mail, 
  User, 
  Lock, 
  Sparkles,
  Eye,
  EyeOff,
  Copy,
  Check,
  X,
  Download
} from 'lucide-react';
import { UserCredential, SchoolClass, Division } from '../../types';
import { apiClient } from '../../lib/apiClient';

interface CredentialGeneratorFormProps {
  classes: SchoolClass[];
  divisions: Division[];
  existingParents: UserCredential[];
  onCredentialCreated: (user: UserCredential) => void;
}

export const CredentialGeneratorForm: React.FC<CredentialGeneratorFormProps> = ({
  classes,
  divisions,
  existingParents,
  onCredentialCreated,
}) => {
  const [role, setRole] = useState<'superadmin' | 'teacher' | 'student' | 'parent'>('student');
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // Student-specific
  const [classId, setClassId] = useState(classes[0]?.id || '');
  // Initialise to first available division so the visible selection matches state from the start.
  // Without this, the browser renders the first <option> as selected but divisionId state remains ''
  // which causes the validation guard (!divisionId) to fire even when Division A is visually chosen.
  const [divisionId, setDivisionId] = useState(
    () => divisions.find((d) => d.classId === (classes[0]?.id || ''))?.id || ''
  );
  const [rollNo, setRollNo] = useState('');
  const [parentName, setParentName] = useState('');
  const [parentPhone, setParentPhone] = useState('');

  // Staff-specific
  const [employeeId, setEmployeeId] = useState('');

  // Status & loading
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [createdCredential, setCreatedCredential] = useState<{
    name: string;
    role: string;
    username: string;
    password: string;
    phone?: string;
    email?: string;
    rollNo?: string;
    employeeId?: string;
    className?: string;
  } | null>(null);
  const [copiedItem, setCopiedItem] = useState<string | null>(null);

  // Filter divisions for selected class
  const classDivisions = divisions.filter((d) => d.classId === classId);

  // When classes load asynchronously or selected class changes, keep classId and divisionId in sync.
  useEffect(() => {
    if (!classId && classes.length > 0) {
      setClassId(classes[0].id);
      return;
    }
    const firstDiv = divisions.find((d) => d.classId === classId);
    setDivisionId(firstDiv?.id || '');
  }, [classId, classes, divisions]);

  // Deduplicate existing parents list (kept for prop compatibility — not used for display)
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const _uniqueParents = Array.from(new Map(existingParents.map((p) => [p.id, p])).values());

  const generateAutoCredentials = () => {
    if (!name.trim()) return;
    const cleanName = name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const randomNum = Math.floor(100 + Math.random() * 900);
    const generatedUsername = `${role.slice(0, 3)}_${cleanName.slice(0, 8)}_${randomNum}`;
    const generatedPassword = `Nres@${Math.floor(1000 + Math.random() * 9000)}`;

    setUsername(generatedUsername);
    setPassword(generatedPassword);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMessage(null);

    // Compulsory field validation for all fields EXCEPT email
    if (!name.trim()) {
      setStatusMessage({ type: 'error', text: 'Full Name * is compulsory.' });
      return;
    }
    if (!phone.trim()) {
      setStatusMessage({ type: 'error', text: 'Mobile Contact Number * is compulsory.' });
      return;
    }
    if (!username.trim()) {
      setStatusMessage({ type: 'error', text: 'Username / ID * is compulsory. Please enter or generate one.' });
      return;
    }
    if (!password.trim() || password.trim().length < 8) {
      setStatusMessage({ type: 'error', text: 'Password * must be at least 8 characters long.' });
      return;
    }
    if (role === 'student') {
      if (!classId) {
        setStatusMessage({ type: 'error', text: 'Class * is compulsory for students.' });
        return;
      }
      if (!divisionId && classDivisions.length > 0) {
        setStatusMessage({ type: 'error', text: 'Division * is compulsory for students.' });
        return;
      }
      if (!rollNo.trim()) {
        setStatusMessage({ type: 'error', text: 'Roll Number * is compulsory for students.' });
        return;
      }
    } else if (role === 'teacher' || role === 'superadmin') {
      if (!employeeId.trim()) {
        setStatusMessage({ type: 'error', text: 'Employee / Faculty ID * is compulsory.' });
        return;
      }
    }

    setIsSubmitting(true);

    try {
      const payload: any = {
        name,
        role,
        phone: phone.trim(),
        email: email.trim(), // Server handles empty email by auto-generating
        username: username.trim(),
        password: password.trim(),
      };

      if (role === 'student') {
        payload.classId = classId;
        payload.divisionId = divisionId || (classDivisions[0]?.id || '');
        payload.rollNo = rollNo || `NRES-${Math.floor(100 + Math.random() * 900)}`;
        payload.parentName = parentName.trim();
        payload.parentPhone = parentPhone.trim();
      } else if (role === 'teacher' || role === 'superadmin') {
        payload.employeeId = employeeId || `NRES-${role === 'superadmin' ? 'ADM' : 'FAC'}-${Math.floor(100 + Math.random() * 900)}`;
      }

      const res = await apiClient.post('/api/admin/create-credential', payload);
      const data = res.data;
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to create credential');
      }

      const clearPassword = password.trim() || data.temporaryPassword || data.rawPassword || 'Nres@2025';
      const createdObj = {
        name: data.user.name,
        role: data.user.role,
        username: data.username || data.user.username || username.trim(),
        password: clearPassword,
        phone: data.user.phone || phone.trim(),
        email: data.user.email,
        rollNo: data.user.rollNo || rollNo.trim(),
        employeeId: data.user.employeeId || employeeId.trim(),
        className: classes.find((c) => c.id === (data.user.classId || classId))?.name,
      };
      setCreatedCredential(createdObj);

      // Immediately update UI list
      onCredentialCreated(data.user);

      setStatusMessage({
        type: 'success',
        text: `Successfully provisioned ${data.user.role.toUpperCase()} account for ${data.user.name} (${data.user.username || data.user.email}). Credentials active immediately!`,
      });

      // Reset form
      setName('');
      setPhone('');
      setEmail('');
      setUsername('');
      setPassword('');
      setParentName('');
      setParentPhone('');
      setRollNo('');
      setEmployeeId('');
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err.message || 'Server error occurred while creating credential.',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
      {/* Form Left Side */}
      <div className="lg:col-span-8 bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 sm:p-8 shadow-xl transition-colors">
        <div className="mb-6">
          <span className="text-xs font-bold text-amber-600 dark:text-amber-400 uppercase tracking-wider">
            RBAC Account Provisioning Engine
          </span>
          <h2 className="text-xl font-serif font-bold text-slate-900 dark:text-slate-100 mt-1">
            Programmatic Credential Generator
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            Create verified accounts for Super Admins, Teachers, Students, and Parents. Changes propagate instantly to the master directory.
          </p>
        </div>

        {statusMessage && (
          <div className={`mb-6 p-4 rounded-xl text-xs font-medium flex items-start gap-2.5 border ${
            statusMessage.type === 'success'
              ? 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-300 border-emerald-500/30'
              : 'bg-rose-500/10 text-rose-800 dark:text-rose-300 border-rose-500/30'
          }`}>
            {statusMessage.type === 'success' ? (
              <CheckCircle2 className="w-5 h-5 text-emerald-500 shrink-0" />
            ) : (
              <AlertTriangle className="w-5 h-5 text-rose-500 shrink-0" />
            )}
            <div>
              <p className="font-bold">{statusMessage.type === 'success' ? 'Credential Provisioned' : 'Action Failed'}</p>
              <p className="mt-0.5">{statusMessage.text}</p>
            </div>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-5">
          {/* Role Selection Tabs */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2">
              Select Institutional Role <span className="text-rose-500">*</span>
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              {[
                { id: 'superadmin', label: 'Super Admin', icon: ShieldCheck, color: 'hover:border-rose-500', active: 'bg-rose-500 text-white font-bold' },
                { id: 'teacher', label: 'Teacher', icon: BookOpen, color: 'hover:border-emerald-500', active: 'bg-emerald-600 text-white font-bold' },
                { id: 'student', label: 'Student', icon: GraduationCap, color: 'hover:border-amber-500', active: 'bg-amber-500 text-slate-950 font-bold' },
                { id: 'parent', label: 'Parent', icon: Users, color: 'hover:border-blue-500', active: 'bg-blue-600 text-white font-bold' },
              ].map((r) => {
                const Icon = r.icon;
                const isSelected = role === r.id;
                return (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => setRole(r.id as any)}
                    className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl border text-xs transition-all ${
                      isSelected
                        ? r.active
                        : 'bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 ' + r.color
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    <span>{r.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Full Name & Mobile Number (Compulsory) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Full Name <span className="text-rose-500">*</span>
              </label>
              <div className="relative">
                <User className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="text"
                  required
                  placeholder="e.g. Dr. Sunita Patil / Aarav Verma"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-xl pl-9 pr-3 py-2 text-xs text-slate-800 dark:text-slate-200 outline-none focus:border-amber-500"
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Mobile Number <span className="text-rose-500 font-bold">* Compulsory</span>
                </label>
                <span className="text-[10px] text-slate-400">Required for 2FA & alerts</span>
              </div>
              <div className="relative">
                <Phone className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                <input
                  type="tel"
                  required
                  placeholder="+91 98XXX XXXXX"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-xl pl-9 pr-3 py-2 text-xs text-slate-800 dark:text-slate-200 outline-none focus:border-amber-500 font-mono"
                />
              </div>
            </div>
          </div>

          {/* Optional Gmail / Email */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Institutional Email / Gmail <span className="text-slate-400 font-normal">(Optional)</span>
              </label>
              <span className="text-[10px] text-amber-600 dark:text-amber-400">
                Leave empty to auto-provision school email handle
              </span>
            </div>
            <div className="relative">
              <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="email"
                placeholder="e.g. user@nexusrana.edu (or leave blank to auto-create)"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-xl pl-9 pr-3 py-2 text-xs text-slate-800 dark:text-slate-200 outline-none focus:border-amber-500"
              />
            </div>
          </div>

          {/* Username & Password Fields */}
          <div className="p-4 bg-slate-50 dark:bg-slate-950/70 border border-slate-200 dark:border-slate-800/80 rounded-xl space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                <Key className="w-3.5 h-3.5 text-amber-500" />
                Login Credentials (Username & Password)
              </span>
              <button
                type="button"
                onClick={generateAutoCredentials}
                disabled={!name}
                className="text-[11px] text-amber-600 dark:text-amber-400 hover:text-amber-700 dark:hover:text-amber-300 font-semibold flex items-center gap-1 disabled:opacity-40 cursor-pointer"
              >
                <Sparkles className="w-3 h-3" />
                Auto-Generate
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Username / ID <span className="text-rose-500 font-bold">*</span>
                </label>
                <div className="relative">
                  <User className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                  <input
                    type="text"
                    required
                    placeholder="e.g. std_aarav_402"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-800 dark:text-slate-200 outline-none font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Initial Password <span className="text-rose-500 font-bold">*</span>
                </label>
                <div className="relative">
                  <Lock className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    placeholder="e.g. Nres@2025"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg pl-8 pr-8 py-1.5 text-xs text-slate-800 dark:text-slate-200 outline-none font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-200"
                  >
                    {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Dynamic Role-Specific Fields */}
          {role === 'student' && (
            <div className="p-4 bg-amber-50/50 dark:bg-amber-950/10 border border-amber-200 dark:border-amber-500/20 rounded-xl space-y-3">
              <span className="text-xs font-bold text-amber-700 dark:text-amber-400 uppercase tracking-wider">
                Student Enrollment Details
              </span>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                    Class / Standard <span className="text-rose-500 font-bold">*</span>
                  </label>
                  <select
                    value={classId}
                    onChange={(e) => setClassId(e.target.value)}
                    className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200 outline-none"
                  >
                    {classes.map((c) => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                    Division <span className="text-rose-500 font-bold">*</span>
                  </label>
                  <select
                    value={divisionId}
                    onChange={(e) => setDivisionId(e.target.value)}
                    className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200 outline-none"
                  >
                    {classDivisions.map((d) => (
                      <option key={d.id} value={d.id}>{d.name}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                    Roll Number <span className="text-rose-500 font-bold">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. NRES-10A-14"
                    value={rollNo}
                    onChange={(e) => setRollNo(e.target.value)}
                    className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200 outline-none font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                    Parent / Guardian Name
                  </label>
                  <input
                    type="text"
                    value={parentName}
                    onChange={(e) => setParentName(e.target.value)}
                    placeholder="e.g. Mr. Rajesh Sharma"
                    className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200 outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                    Parent Mobile Number
                  </label>
                  <input
                    type="tel"
                    value={parentPhone}
                    onChange={(e) => setParentPhone(e.target.value)}
                    placeholder="e.g. 9820111000"
                    className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200 outline-none"
                  />
                </div>
              </div>
            </div>
          )}

          {(role === 'teacher' || role === 'superadmin') && (
            <div className="p-4 bg-slate-50 dark:bg-slate-950/70 border border-slate-200 dark:border-slate-800 rounded-xl">
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                {role === 'superadmin' ? 'Administrative Directorate ID' : 'Faculty Employee ID'} <span className="text-rose-500 font-bold">*</span>
              </label>
              <input
                type="text"
                required
                placeholder={role === 'superadmin' ? 'e.g. NRES-DIR-002' : 'e.g. NRES-FAC-205'}
                value={employeeId}
                onChange={(e) => setEmployeeId(e.target.value)}
                className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-800 dark:text-slate-200 outline-none font-mono"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={isSubmitting}
            className="w-full py-3 bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-slate-950 font-bold text-xs rounded-xl shadow-lg shadow-amber-500/20 transition-all cursor-pointer flex items-center justify-center gap-2 disabled:opacity-50"
          >
            <Key className="w-4 h-4" />
            {isSubmitting ? 'Provisioning Account...' : 'Generate & Activate Credential'}
          </button>
        </form>
      </div>

      {/* Security & System Policy Box (Right Side) */}
      <div className="lg:col-span-4 space-y-4">
        <div className="bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-md transition-colors">
          <div className="w-10 h-10 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400 flex items-center justify-center mb-3">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 mb-1">
            Strict Zero Self-Registration Policy
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            Students and external users cannot self-register. All credentials must be provisioned by a verified Super Admin with cryptographic claims.
          </p>
        </div>

        <div className="bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-md transition-colors">
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-700 dark:text-slate-300 mb-2">
            Provisioning Rules
          </h4>
          <ul className="text-xs text-slate-500 dark:text-slate-400 space-y-2 list-disc list-inside">
            <li><strong className="text-slate-800 dark:text-slate-200">Mobile Compulsory:</strong> Enables instant SMS exam alerts and multi-factor safety.</li>
            <li><strong className="text-slate-800 dark:text-slate-200">Gmail Optional:</strong> If omitted, generates domain handle <code className="text-[11px] font-mono text-amber-600 dark:text-amber-400">@nexusrana.edu</code>.</li>
            <li><strong className="text-slate-800 dark:text-slate-200">Instant Sync:</strong> Adds directly into active memory without page refresh.</li>
          </ul>
        </div>
      </div>

      {/* Credential Slip Modal */}
      {createdCredential && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-in fade-in duration-150">
          <div className="bg-white dark:bg-slate-900 border border-amber-500/40 rounded-3xl max-w-md w-full p-6 sm:p-7 space-y-4 shadow-2xl relative text-left">
            <button
              type="button"
              onClick={() => setCreatedCredential(null)}
              className="absolute top-4 right-4 p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400 flex items-center justify-center">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <div>
                <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300">
                  {createdCredential.role.toUpperCase()} PROVISIONED
                </span>
                <h3 className="text-base sm:text-lg font-serif font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                  Institutional Credential Slip
                </h3>
              </div>
            </div>

            <div className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-3 text-xs">
              <div className="flex justify-between items-center pb-2 border-b border-slate-200 dark:border-slate-800">
                <span className="text-slate-500 dark:text-slate-400">Account Holder:</span>
                <strong className="text-slate-900 dark:text-slate-100">{createdCredential.name}</strong>
              </div>

              {createdCredential.rollNo && (
                <div className="flex justify-between items-center pb-2 border-b border-slate-200 dark:border-slate-800">
                  <span className="text-slate-500 dark:text-slate-400">Roll Number:</span>
                  <span className="font-mono font-bold text-amber-600 dark:text-amber-400">{createdCredential.rollNo}</span>
                </div>
              )}

              {createdCredential.employeeId && (
                <div className="flex justify-between items-center pb-2 border-b border-slate-200 dark:border-slate-800">
                  <span className="text-slate-500 dark:text-slate-400">Employee ID:</span>
                  <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">{createdCredential.employeeId}</span>
                </div>
              )}

              {createdCredential.className && (
                <div className="flex justify-between items-center pb-2 border-b border-slate-200 dark:border-slate-800">
                  <span className="text-slate-500 dark:text-slate-400">Enrolled Class:</span>
                  <span className="font-medium text-slate-800 dark:text-slate-200">{createdCredential.className}</span>
                </div>
              )}

              {/* Login Identifier / Username with 1-Click Copy */}
              <div className="flex justify-between items-center pb-2 border-b border-slate-200 dark:border-slate-800">
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">Login Username / ID:</span>
                  <span className="font-mono font-bold text-slate-900 dark:text-slate-100 text-xs sm:text-sm">{createdCredential.username}</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(createdCredential.username);
                    setCopiedItem('username');
                    setTimeout(() => setCopiedItem(null), 2000);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 font-medium text-[11px] flex items-center gap-1 cursor-pointer transition-colors"
                >
                  {copiedItem === 'username' ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedItem === 'username' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>

              {/* Password with 1-Click Copy & Show/Hide */}
              <div className="flex justify-between items-center">
                <div>
                  <span className="text-slate-500 dark:text-slate-400 block">Password:</span>
                  <span className="font-mono font-bold text-amber-600 dark:text-amber-400 text-xs sm:text-sm">
                    {showPassword ? createdCredential.password : '••••••••••••'}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors"
                    title={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(createdCredential.password);
                      setCopiedItem('password');
                      setTimeout(() => setCopiedItem(null), 2000);
                    }}
                    className="px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-[11px] flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    {copiedItem === 'password' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copiedItem === 'password' ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              </div>
            </div>

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  const slip = `NEXUS RANAJI ENGLISH SCHOOL - CREDENTIAL SLIP\nName: ${createdCredential.name}\nRole: ${createdCredential.role.toUpperCase()}\n${createdCredential.rollNo ? `Roll No: ${createdCredential.rollNo}\n` : ''}Login Username: ${createdCredential.username}\nPassword: ${createdCredential.password}\nPortal: https://nexusrana.edu/login`;
                  navigator.clipboard.writeText(slip);
                  setCopiedItem('all');
                  setTimeout(() => setCopiedItem(null), 2000);
                }}
                className="flex-1 py-2.5 px-3 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                {copiedItem === 'all' ? <Check className="w-4 h-4 text-emerald-500" /> : <Copy className="w-4 h-4" />}
                <span>{copiedItem === 'all' ? 'All Copied!' : 'Copy Full Slip'}</span>
              </button>

              <button
                type="button"
                onClick={() => setCreatedCredential(null)}
                className="flex-1 py-2.5 px-3 bg-amber-500 hover:bg-amber-400 text-slate-950 rounded-xl text-xs font-bold transition-all cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
