import React, { useEffect, useState } from 'react';
import {
  Shield,
  Search,
  CheckCircle2,
  XCircle,
  PauseCircle,
  PlayCircle,
  LogOut,
  AlertCircle,
  RefreshCw,
} from 'lucide-react';
import { apiClient } from '../../lib/apiClient';

interface AdminAccountManagementProps {
  onAccountChanged?: () => void;
}

export const AdminAccountManagement: React.FC<AdminAccountManagementProps> = ({ onAccountChanged }) => {
  const [accounts, setAccounts] = useState<any[]>([]);
  const [roleFilter, setRoleFilter] = useState<'all' | 'student' | 'teacher' | 'parent'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'pending' | 'active' | 'suspended' | 'inactive' | 'rejected'>('all');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadAccounts = async () => {
    setLoading(true);
    try {
      const res = await apiClient.get('/api/admin/accounts', {
        params: {
          role: roleFilter,
          status: statusFilter,
          search: search.trim() || undefined,
        },
      });
      if (res.ok && Array.isArray(res.data?.accounts)) {
        setAccounts(res.data.accounts);
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAccounts();
  }, [roleFilter, statusFilter]);

  const handleAction = async (
    account: any,
    endpoint: string,
    payload: Record<string, any> = {},
    promptLabel?: string
  ) => {
    const reason = promptLabel
      ? window.prompt(promptLabel, '')
      : payload.reason || 'Administrative action';
    if (promptLabel && (!reason || !reason.trim())) return;

    setNotice(null);
    try {
      const res = await apiClient.post(endpoint, {
        ...payload,
        reason: reason?.trim() || 'Administrative action',
      });
      if (!res.ok) {
        throw new Error(res.data?.error || 'Action failed');
      }
      setNotice({ type: 'success', text: res.data?.message || `Updated ${account.name}` });
      await loadAccounts();
      onAccountChanged?.();
    } catch (err: any) {
      setNotice({ type: 'error', text: err?.message || 'Action failed' });
    }
  };

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4 shadow-xs">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 className="font-serif font-bold text-slate-900 dark:text-slate-100 text-base flex items-center gap-2">
            <Shield className="w-4 h-4 text-amber-500" />
            Unified Account Control &amp; Approvals ({accounts.length})
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Approve/reject registrations, suspend or activate Student/Faculty/Parent accounts, and force logout individual sessions.
          </p>
        </div>
        <div className="flex items-center gap-2 self-start flex-wrap">
          <button
            type="button"
            onClick={() => {
              setRoleFilter('student');
              setStatusFilter('pending');
            }}
            className={`px-3 py-1.5 rounded-xl border text-xs font-semibold cursor-pointer ${
              roleFilter === 'student' && statusFilter === 'pending'
                ? 'bg-amber-500 text-slate-950 border-amber-500'
                : 'border-amber-500/40 text-amber-700 dark:text-amber-300 bg-amber-500/10'
            }`}
          >
            Pending Student Registrations
          </button>
          <button
            type="button"
            onClick={loadAccounts}
            className="px-3 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {notice && (
        <div
          className={`p-3 rounded-xl text-xs flex items-center gap-2 border ${
            notice.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
              : 'bg-rose-500/10 border-rose-500/30 text-rose-700 dark:text-rose-300'
          }`}
        >
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{notice.text}</span>
        </div>
      )}

      {/* Search & Filters */}
      <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
        <div className="sm:col-span-2 relative">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && loadAccounts()}
            placeholder="Search by name, admission/employee ID, class, or role..."
            className="w-full pl-8 pr-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
          />
        </div>
        <select
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value as any)}
          className="px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
        >
          <option value="all">All Roles</option>
          <option value="student">Students</option>
          <option value="teacher">Faculty</option>
          <option value="parent">Parents</option>
        </select>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as any)}
          className="px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
        >
          <option value="all">All Statuses</option>
          <option value="pending">Pending Approval</option>
          <option value="active">Active</option>
          <option value="suspended">Suspended</option>
          <option value="inactive">Inactive</option>
          <option value="rejected">Rejected</option>
        </select>
      </div>

      {/* Accounts Table */}
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
              <th className="py-2.5 px-3 font-semibold">User &amp; Role</th>
              <th className="py-2.5 px-3 font-semibold">Identifier / Class</th>
              <th className="py-2.5 px-3 font-semibold">Status &amp; Last Login</th>
              <th className="py-2.5 px-3 font-semibold text-right">Admin Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {accounts.map((acc) => (
              <tr key={acc.id} className="hover:bg-slate-50 dark:hover:bg-slate-950/50">
                <td className="py-3 px-3">
                  <div className="font-bold text-slate-900 dark:text-slate-100">{acc.name}</div>
                  <div className="text-[11px] font-mono text-slate-500">
                    {acc.username} &bull; <span className="uppercase">{acc.role}</span>
                  </div>
                </td>
                <td className="py-3 px-3 font-mono text-[11px]">
                  {acc.rollNo || acc.employeeId || acc.phone || acc.email || '—'}
                  {acc.classId && (
                    <span className="block text-slate-400">
                      Class: {acc.classId}
                      {acc.divisionId ? ` (${acc.divisionId})` : ''}
                    </span>
                  )}
                  {acc.role === 'student' && acc.officialRecordMatch && (
                    <span
                      className={`mt-1 inline-block px-2 py-0.5 rounded-full text-[10px] font-sans font-semibold ${
                        acc.officialRecordMatch === 'matched'
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : acc.officialRecordMatch === 'mismatch'
                          ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          : 'bg-slate-500/15 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      {acc.officialRecordMatch === 'matched'
                        ? 'Matches Official Record'
                        : acc.officialRecordMatch === 'mismatch'
                        ? `Mismatch (Official: ${acc.officialRecord?.expectedName || acc.officialRecord?.identifier || ''} / ${acc.officialRecord?.classId || ''})`
                        : 'Not in Official Records'}
                    </span>
                  )}
                </td>
                <td className="py-3 px-3">
                  <span
                    className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                      acc.accountStatus === 'active'
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : acc.accountStatus === 'pending'
                        ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                    }`}
                  >
                    {acc.accountStatus}
                  </span>
                  {acc.statusReason && (
                    <span className="block text-[10px] text-slate-400 mt-0.5">{acc.statusReason}</span>
                  )}
                  <span className="block text-[10px] text-slate-400">
                    Last login: {acc.lastLoginAt ? new Date(acc.lastLoginAt).toLocaleString() : 'Never'}
                  </span>
                </td>
                <td className="py-3 px-3 text-right">
                  <div className="flex items-center justify-end gap-1.5 flex-wrap">
                    {acc.accountStatus === 'pending' && (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            handleAction(
                              acc,
                              `/api/admin/accounts/${acc.id}/approve`,
                              {},
                              `Enter approval note for ${acc.name}:`
                            )
                          }
                          className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-semibold flex items-center gap-1 cursor-pointer"
                        >
                          <CheckCircle2 className="w-3 h-3" /> Approve
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            handleAction(
                              acc,
                              `/api/admin/accounts/${acc.id}/reject`,
                              {},
                              `Enter rejection reason for ${acc.name}:`
                            )
                          }
                          className="px-2.5 py-1 rounded-lg bg-rose-600 text-white font-semibold flex items-center gap-1 cursor-pointer"
                        >
                          <XCircle className="w-3 h-3" /> Reject
                        </button>
                      </>
                    )}
                    {acc.accountStatus === 'active' && (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            handleAction(
                              acc,
                              `/api/admin/accounts/${acc.id}/status`,
                              { status: 'suspended' },
                              `Enter suspension reason for ${acc.name}:`
                            )
                          }
                          className="px-2.5 py-1 rounded-lg border border-amber-500/50 text-amber-700 dark:text-amber-300 font-semibold flex items-center gap-1 cursor-pointer"
                        >
                          <PauseCircle className="w-3 h-3" /> Suspend
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            handleAction(
                              acc,
                              `/api/admin/accounts/${acc.id}/status`,
                              { status: 'inactive' },
                              `Enter deactivation reason for ${acc.name}:`
                            )
                          }
                          className="px-2.5 py-1 rounded-lg border border-slate-400/50 text-slate-700 dark:text-slate-300 font-semibold flex items-center gap-1 cursor-pointer"
                        >
                          <XCircle className="w-3 h-3" /> Deactivate
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            handleAction(
                              acc,
                              `/api/admin/accounts/${acc.id}/force-logout`,
                              {},
                              `Enter Force Logout reason for ${acc.name}:`
                            )
                          }
                          className="px-2.5 py-1 rounded-lg border border-rose-500/50 text-rose-700 dark:text-rose-300 font-semibold flex items-center gap-1 cursor-pointer"
                        >
                          <LogOut className="w-3 h-3" /> Force Logout
                        </button>
                      </>
                    )}
                    {(acc.accountStatus === 'suspended' || acc.accountStatus === 'inactive') && (
                      <button
                        type="button"
                        onClick={() =>
                          handleAction(
                            acc,
                            `/api/admin/accounts/${acc.id}/status`,
                            { status: 'active' },
                            `Enter restoration reason for ${acc.name}:`
                          )
                        }
                        className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <PlayCircle className="w-3 h-3" /> Restore
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {accounts.length === 0 && (
              <tr>
                <td colSpan={4} className="py-6 text-center text-slate-400">
                  No accounts match the current filter.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
