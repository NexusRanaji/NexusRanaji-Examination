import React, { useEffect, useState } from 'react';
import {
  Bell,
  CheckCheck,
  Award,
  Clock,
  BookOpen,
  Shield,
  Send,
  RefreshCw,
  ChevronRight,
  AlertCircle,
  Play,
} from 'lucide-react';
import { NotificationItem, UserCredential } from '../../types';
import { apiClient } from '../../lib/apiClient';

interface NotificationHistoryViewProps {
  currentUser: UserCredential;
  onNavigateTab: (tab: string, linkId?: string, item?: NotificationItem) => void;
}

export const NotificationHistoryView: React.FC<NotificationHistoryViewProps> = ({
  currentUser,
  onNavigateTab,
}) => {
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [readFilter, setReadFilter] = useState<'all' | 'unread'>('all');

  // Admin broadcast state
  const [overviewItems, setOverviewItems] = useState<any[]>([]);
  const [bTitle, setBTitle] = useState('');
  const [bMessage, setBMessage] = useState('');
  const [bRoles, setBRoles] = useState<'all' | 'student' | 'teacher' | 'parent'>('all');
  const [bClassId, setBClassId] = useState('');
  const [bUrgent, setBUrgent] = useState(false);
  const [classes, setClasses] = useState<any[]>([]);
  const [bSending, setBSending] = useState(false);
  const [bNotice, setBNotice] = useState<string | null>(null);

  const loadData = async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await apiClient.get('/api/notifications', { params: { limit: 100 } });
      if (res.ok && res.data) {
        setNotifications(Array.isArray(res.data.notifications) ? res.data.notifications : []);
        setUnreadCount(typeof res.data.unreadCount === 'number' ? res.data.unreadCount : 0);
      } else {
        setErrorMsg(res.data?.error || 'Failed to load notifications.');
      }

      if (currentUser.role === 'superadmin') {
        const [ovRes, optRes] = await Promise.all([
          apiClient.get('/api/admin/notifications/overview'),
          apiClient.get('/api/auth/registration-options', { skipAuth: true }),
        ]);
        if (ovRes.ok && Array.isArray(ovRes.data?.notifications)) {
          setOverviewItems(ovRes.data.notifications);
        }
        if (optRes.ok && Array.isArray(optRes.data?.classes)) {
          setClasses(optRes.data.classes);
        }
      }
    } catch {
      setErrorMsg('Network error loading notifications.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [currentUser.id]);

  const handleMarkRead = async (id: string) => {
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, read: true } : n)));
    setUnreadCount((prev) => Math.max(0, prev - 1));
    await apiClient.request(`/api/notifications/${id}/read`, { method: 'PATCH' }).catch(() => undefined);
  };

  const handleMarkAllRead = async () => {
    setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
    setUnreadCount(0);
    await apiClient.post('/api/notifications/read-all', {}).catch(() => undefined);
  };

  const handleAdminBroadcast = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bTitle.trim() || !bMessage.trim()) return;
    setBSending(true);
    setBNotice(null);
    try {
      const res = await apiClient.post('/api/admin/notifications/broadcast', {
        title: bTitle.trim(),
        message: bMessage.trim(),
        roles: bRoles === 'all' ? ['all'] : [bRoles],
        classId: bClassId || undefined,
        urgent: bUrgent,
      });
      if (!res.ok) throw new Error(res.data?.error || 'Failed to send broadcast');
      setBNotice(res.data?.message || 'Announcement sent successfully.');
      setBTitle('');
      setBMessage('');
      setBUrgent(false);
      await loadData();
    } catch (err: any) {
      setBNotice(err?.message || 'Failed to broadcast announcement.');
    } finally {
      setBSending(false);
    }
  };

  const filtered = notifications.filter((n) => {
    if (readFilter === 'unread' && n.read) return false;
    if (categoryFilter !== 'all' && n.category !== categoryFilter) return false;
    return true;
  });

  const getIcon = (cat?: string) => {
    if (cat === 'result') return Award;
    if (cat === 'deadline') return Clock;
    if (cat === 'admin') return Shield;
    if (cat === 'announcement') return BookOpen;
    return Bell;
  };

  return (
    <div className="space-y-6">
      {currentUser.role === 'superadmin' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
            <div className="flex items-center gap-2">
              <Send className="w-4 h-4 text-amber-500" />
              <h3 className="font-serif font-bold text-slate-900 dark:text-slate-100 text-base">
                Send Institutional Notification
              </h3>
            </div>
            {bNotice && (
              <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-800 dark:text-amber-300">
                {bNotice}
              </div>
            )}
            <form onSubmit={handleAdminBroadcast} className="space-y-3">
              <input
                type="text"
                required
                value={bTitle}
                onChange={(e) => setBTitle(e.target.value)}
                placeholder="Announcement Title"
                className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              />
              <textarea
                required
                rows={3}
                value={bMessage}
                onChange={(e) => setBMessage(e.target.value)}
                placeholder="Write notification message for selected portals or classes..."
                className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
              />
              <div className="grid grid-cols-2 gap-2">
                <select
                  value={bRoles}
                  onChange={(e) => setBRoles(e.target.value as any)}
                  className="px-2.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
                >
                  <option value="all">All Portals</option>
                  <option value="student">Students Only</option>
                  <option value="teacher">Faculty Only</option>
                  <option value="parent">Parents Only</option>
                </select>
                <select
                  value={bClassId}
                  onChange={(e) => setBClassId(e.target.value)}
                  className="px-2.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
                >
                  <option value="">All Classes</option>
                  {classes.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={bUrgent}
                  onChange={(e) => setBUrgent(e.target.checked)}
                />
                <span>Mark as Urgent Announcement</span>
              </label>
              <button
                type="submit"
                disabled={bSending}
                className="w-full py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs cursor-pointer disabled:opacity-50"
              >
                {bSending ? 'Sending...' : 'Send Notification'}
              </button>
            </form>
          </div>

          <div className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-3">
            <h3 className="font-serif font-bold text-slate-900 dark:text-slate-100 text-base">
              System Notification Delivery &amp; Read History ({overviewItems.length})
            </h3>
            <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {overviewItems.slice(0, 30).map((item) => (
                <div key={item.id} className="py-2.5 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-bold text-slate-900 dark:text-slate-100 truncate">{item.title}</div>
                    <div className="text-[11px] text-slate-500 truncate">{item.message}</div>
                    <div className="text-[10px] font-mono text-slate-400 mt-0.5">
                      Role: {item.targetRole} &bull; {new Date(item.timestamp).toLocaleString()}
                    </div>
                  </div>
                  <span className="px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 text-[10px] font-bold shrink-0">
                    Read: {item.readCount ?? 0}
                  </span>
                </div>
              ))}
              {overviewItems.length === 0 && (
                <p className="py-6 text-center text-slate-400">No system notifications recorded yet.</p>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
          <div>
            <h2 className="text-lg font-serif font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Bell className="w-5 h-5 text-amber-500" />
              All Notifications ({notifications.length})
              {unreadCount > 0 && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-300 font-bold">
                  {unreadCount} unread
                </span>
              )}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Complete persistent notification history for your {currentUser.role} account.
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="px-2.5 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
            >
              <option value="all">All Categories</option>
              <option value="exam">Exams</option>
              <option value="deadline">Reminders</option>
              <option value="result">Results</option>
              <option value="announcement">Notices</option>
              <option value="admin">Admin Updates</option>
            </select>
            <select
              value={readFilter}
              onChange={(e) => setReadFilter(e.target.value as any)}
              className="px-2.5 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs"
            >
              <option value="all">All Status</option>
              <option value="unread">Unread Only</option>
            </select>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={handleMarkAllRead}
                className="px-3 py-1.5 rounded-xl bg-amber-500 text-slate-950 font-bold text-xs flex items-center gap-1 cursor-pointer"
              >
                <CheckCheck className="w-3.5 h-3.5" /> Mark All Read
              </button>
            )}
            <button
              type="button"
              onClick={loadData}
              className="px-3 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-semibold flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
            </button>
          </div>
        </div>

        {errorMsg && (
          <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-700 dark:text-rose-300 flex items-center gap-2">
            <AlertCircle className="w-4 h-4" />
            <span>{errorMsg}</span>
          </div>
        )}

        {loading ? (
          <div className="py-10 text-center text-xs text-slate-400">Loading notifications...</div>
        ) : filtered.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-400">
            No notifications match the selected filters.
          </div>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {filtered.map((n) => {
              const Icon = getIcon(n.category);
              const isStartTest = currentUser.role === 'student' && n.metadata?.action === 'start_test';
              return (
                <div
                  key={n.id}
                  onClick={() => {
                    if (!n.read) handleMarkRead(n.id);
                    if (n.linkTab) onNavigateTab(n.linkTab, n.linkId, n);
                  }}
                  className={`py-3.5 px-3 rounded-xl flex items-start justify-between gap-3 cursor-pointer transition-colors ${
                    !n.read ? 'bg-amber-500/5 hover:bg-amber-500/10' : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0 mt-0.5">
                      <Icon className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-bold text-sm text-slate-900 dark:text-slate-100">{n.title}</span>
                        {!n.read && (
                          <span className="px-1.5 py-0.5 rounded-full bg-amber-500 text-slate-950 text-[10px] font-bold">
                            NEW
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">{n.message}</p>
                      <div className="text-[11px] font-mono text-slate-400 mt-1">
                        {new Date(n.timestamp || n.createdAt || Date.now()).toLocaleString()}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {isStartTest && (
                      <span className="px-3 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-bold flex items-center gap-1">
                        <Play className="w-3.5 h-3.5" /> Start Test
                      </span>
                    )}
                    {n.linkTab && <ChevronRight className="w-4 h-4 text-slate-400" />}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
