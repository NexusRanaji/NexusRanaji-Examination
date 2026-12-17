import React, { useState, useEffect } from 'react';
import { 
  Bell, 
  Calendar, 
  Tag, 
  AlertCircle, 
  Sparkles, 
  CheckCircle2, 
  ChevronRight, 
  Search, 
  X, 
  User, 
  Pin,
  Maximize2
} from 'lucide-react';
import { SchoolNotice } from '../../types';
import { apiClient } from '../../lib/apiClient';

interface NoticeBoardWidgetProps {
  targetAudience?: 'All' | 'Students' | 'Parents' | 'Teachers' | 'Faculty' | string;
  className?: string;
  isFullSection?: boolean;
  enableFacultyCreate?: boolean;
  assignedSubjects?: Array<string | { classId: string; divisionId?: string; subjectId?: string }>;
}

export const NoticeBoardWidget: React.FC<NoticeBoardWidgetProps> = ({
  targetAudience,
  className = '',
  isFullSection = false,
  enableFacultyCreate = false,
  assignedSubjects = [],
}) => {
  const normalizedAssignments = assignedSubjects.filter(
    (a): a is { classId: string; divisionId?: string; subjectId?: string } => typeof a === 'object' && a !== null && 'classId' in a
  );
  const [notices, setNotices] = useState<SchoolNotice[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [dateFilter, setDateFilter] = useState<string>('');
  const [selectedNotice, setSelectedNotice] = useState<SchoolNotice | null>(null);

  // Faculty class-notice creation state
  const [showCreate, setShowCreate] = useState(false);
  const [fTitle, setFTitle] = useState('');
  const [fContent, setFContent] = useState('');
  const [fCategory, setFCategory] = useState('Academic Notice');
  const [fAudience, setFAudience] = useState<'Students' | 'Parents' | 'Students and Parents'>('Students and Parents');
  const [fClassId, setFClassId] = useState(normalizedAssignments[0]?.classId || '');
  const [fDivId, setFDivId] = useState(normalizedAssignments[0]?.divisionId || '');
  const [fExpiresAt, setFExpiresAt] = useState('');
  const [fUrgent, setFUrgent] = useState(false);
  const [fSubmitting, setFSubmitting] = useState(false);
  const [fMsg, setFMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [classes, setClasses] = useState<any[]>([]);
  const [divisions, setDivisions] = useState<any[]>([]);

  const fetchNotices = async () => {
    try {
      setLoading(true);
      const res = await apiClient.get('/api/notices');
      if (res.ok && res.data) {
        const data = res.data;
        const rawNotices: SchoolNotice[] = data.notices || [];
        // Filter by audience if specified, while retaining 'All'
        const filtered = targetAudience
          ? rawNotices.filter((n) => {
              const aud = (n.targetAudience || 'All').toLowerCase();
              const target = targetAudience.toLowerCase();
              if (aud === 'all') return true;
              if (target.includes('teacher') || target.includes('faculty')) {
                return aud.includes('teacher') || aud.includes('faculty') || aud === 'all';
              }
              if (target.includes('student')) {
                return aud.includes('student') || aud === 'all';
              }
              if (target.includes('parent')) {
                return aud.includes('parent') || aud === 'all';
              }
              return aud === target;
            })
          : rawNotices;

        setNotices(filtered);
      }
    } catch (err) {
      console.error('Failed to load notice board:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchNotices();
    if (enableFacultyCreate) {
      apiClient.get('/api/auth/registration-options', { skipAuth: true }).then((res) => {
        if (res.ok && res.data) {
          setClasses(res.data.classes || []);
          setDivisions(res.data.divisions || []);
          if (!fClassId && normalizedAssignments[0]?.classId) {
            setFClassId(normalizedAssignments[0].classId);
          } else if (!fClassId && res.data.classes?.[0]?.id) {
            setFClassId(res.data.classes[0].id);
          }
        }
      }).catch(() => undefined);
    }
  }, [targetAudience, enableFacultyCreate]);

  const handleOpenNotice = async (notice: SchoolNotice) => {
    setSelectedNotice(notice);
    if (!notice.read) {
      setNotices((prev) => prev.map((n) => (n.id === notice.id ? { ...n, read: true } : n)));
      await apiClient.post(`/api/notices/${notice.id}/read`, {}).catch(() => undefined);
    }
  };

  const handleCreateFacultyNotice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fTitle.trim() || !fContent.trim()) return;
    setFSubmitting(true);
    setFMsg(null);
    try {
      const res = await apiClient.post('/api/notices', {
        title: fTitle.trim(),
        content: fContent.trim(),
        category: fCategory,
        targetAudience: fAudience,
        classId: fClassId || undefined,
        divisionId: fDivId || undefined,
        expiresAt: fExpiresAt || undefined,
        priority: fUrgent ? 'urgent' : 'normal',
      });
      if (!res.ok) throw new Error(res.data?.error || 'Failed to submit notice.');
      setFMsg({ type: 'ok', text: res.data?.message || 'Faculty notice submitted for Admin approval.' });
      setFTitle('');
      setFContent('');
      setFExpiresAt('');
      setFUrgent(false);
      await fetchNotices();
    } catch (err: any) {
      setFMsg({ type: 'err', text: err?.message || 'Unable to submit notice.' });
    } finally {
      setFSubmitting(false);
    }
  };

  const getCategoryStyle = (cat: string) => {
    switch (cat) {
      case 'Exam Schedule':
        return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30';
      case 'Urgent Alert':
        return 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30';
      case 'Academic Notice':
        return 'bg-blue-500/15 text-blue-700 dark:text-blue-300 border-blue-500/30';
      default:
        return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30';
    }
  };

  const filteredNotices = notices.filter((n) => {
    const matchSearch =
      (n.title || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
      (n.content || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
      (n.authorName || '').toLowerCase().includes(searchTerm.toLowerCase());
    const matchCat = selectedCategory === 'all' || n.category === selectedCategory;
    const matchDate = !dateFilter || (n.createdAt && String(n.createdAt).slice(0, 10) === dateFilter);
    return matchSearch && matchCat && matchDate;
  });

  const displayNotices = isFullSection ? filteredNotices : filteredNotices.slice(0, 4);

  return (
    <div className={`bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-6 sm:p-7 shadow-sm space-y-5 transition-colors ${className}`}>
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
            <Bell className="w-4 h-4 stroke-[1.8]" />
          </div>
          <div>
            <h3 className="text-base font-serif font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              Official Institutional Circulars &amp; Notices
              {targetAudience && (
                <span className="text-[10px] uppercase font-sans font-bold px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                  {targetAudience}
                </span>
              )}
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Broadcast announcements released by School Management and Academic Council.
            </p>
          </div>
        </div>

        {isFullSection && (
          <div className="flex items-center gap-2 flex-wrap">
            {enableFacultyCreate && (
              <button
                type="button"
                onClick={() => setShowCreate((prev) => !prev)}
                className="px-3 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs cursor-pointer"
              >
                {showCreate ? 'Hide Notice Form' : '+ Create Class Notice'}
              </button>
            )}
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-slate-400" />
              <input
                type="text"
                placeholder="Search circulars..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl pl-8 pr-3 py-1.5 text-xs text-slate-800 dark:text-slate-200 outline-none w-44 sm:w-52"
              />
            </div>
            <select
              value={selectedCategory}
              onChange={(e) => setSelectedCategory(e.target.value)}
              className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200 outline-none"
            >
              <option value="all">All Categories</option>
              <option value="Academic Notice">Academic Notice</option>
              <option value="Exam Schedule">Exam Schedule</option>
              <option value="Urgent Alert">Urgent Alert</option>
              <option value="General Announcement">General Announcement</option>
            </select>
            <input
              type="date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              aria-label="Filter notices by date"
              className="bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200 outline-none"
            />
          </div>
        )}
      </div>

      {enableFacultyCreate && showCreate && (
        <form onSubmit={handleCreateFacultyNotice} className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950/70 border border-amber-500/30 space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-bold uppercase tracking-wider text-amber-600 dark:text-amber-400">
              Publish Class / Division Notice (Requires Admin Approval)
            </h4>
          </div>
          {fMsg && (
            <div className={`p-2.5 rounded-xl text-xs border ${fMsg.type === 'ok' ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300' : 'bg-rose-500/10 border-rose-500/30 text-rose-700 dark:text-rose-300'}`}>
              {fMsg.text}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <input
              type="text"
              required
              value={fTitle}
              onChange={(e) => setFTitle(e.target.value)}
              placeholder="Notice Title *"
              className="px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            />
            <select
              value={fCategory}
              onChange={(e) => setFCategory(e.target.value)}
              className="px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            >
              <option value="Academic Notice">Academic Notice</option>
              <option value="Exam Schedule">Exam Schedule</option>
              <option value="Urgent Alert">Urgent Alert</option>
              <option value="General Announcement">General Announcement</option>
            </select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <select
              value={fClassId}
              onChange={(e) => setFClassId(e.target.value)}
              required
              className="px-2.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            >
              <option value="">Select Class *</option>
              {(normalizedAssignments.length > 0
                ? classes.filter((c) => normalizedAssignments.some((a) => a.classId === c.id))
                : classes
              ).map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
            <select
              value={fDivId}
              onChange={(e) => setFDivId(e.target.value)}
              className="px-2.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            >
              <option value="">All Assigned Divisions</option>
              {divisions.filter((d) => !fClassId || d.classId === fClassId).map((d) => (
                <option key={d.id} value={d.id}>{d.name}</option>
              ))}
            </select>
            <select
              value={fAudience}
              onChange={(e) => setFAudience(e.target.value as any)}
              className="px-2.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            >
              <option value="Students and Parents">Students &amp; Parents</option>
              <option value="Students">Students Only</option>
              <option value="Parents">Parents Only</option>
            </select>
            <input
              type="date"
              value={fExpiresAt}
              onChange={(e) => setFExpiresAt(e.target.value)}
              title="Optional Expiry Date"
              className="px-2.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
            />
          </div>
          <textarea
            required
            rows={3}
            value={fContent}
            onChange={(e) => setFContent(e.target.value)}
            placeholder="Write class notice instructions..."
            className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
          />
          <div className="flex items-center justify-between gap-3">
            <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
              <input type="checkbox" checked={fUrgent} onChange={(e) => setFUrgent(e.target.checked)} />
              <span>Urgent Notice</span>
            </label>
            <button
              type="submit"
              disabled={fSubmitting}
              className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs cursor-pointer disabled:opacity-50"
            >
              {fSubmitting ? 'Submitting...' : 'Submit Notice for Approval'}
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="py-8 text-center text-xs text-slate-400">
          Loading institutional circulars...
        </div>
      ) : displayNotices.length === 0 ? (
        <div className="py-8 text-center text-xs text-slate-400 bg-slate-50 dark:bg-slate-950/40 rounded-2xl border border-slate-100 dark:border-slate-800/80">
          No official circulars currently posted for this audience.
        </div>
      ) : (
        <div className={`grid ${isFullSection ? 'grid-cols-1 md:grid-cols-2 lg:grid-cols-3' : 'grid-cols-1 md:grid-cols-2'} gap-4`}>
          {displayNotices.map((notice) => (
            <div
              key={notice.id}
              onClick={() => handleOpenNotice(notice)}
              className={`border rounded-2xl p-4 sm:p-5 flex flex-col justify-between hover:border-amber-500/50 hover:shadow-md transition-all cursor-pointer group ${
                notice.priority === 'urgent' || notice.category === 'Urgent Alert'
                  ? 'bg-rose-500/5 border-rose-500/40'
                  : 'bg-slate-50 dark:bg-slate-950/70 border-slate-200 dark:border-slate-800'
              }`}
            >
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-md border uppercase tracking-wider ${getCategoryStyle(
                        notice.category
                      )}`}
                    >
                      {notice.category}
                    </span>
                    {!notice.read && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-amber-500 text-slate-950">
                        NEW
                      </span>
                    )}
                    {notice.status && notice.status !== 'approved' && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-amber-500/15 text-amber-700 dark:text-amber-300 uppercase">
                        {notice.status.replace('_', ' ')}
                      </span>
                    )}
                  </div>

                  <span className="text-[10px] text-slate-400 dark:text-slate-500 flex items-center gap-1 font-mono">
                    <Calendar className="w-3 h-3" />
                    {new Date(notice.createdAt).toLocaleDateString([], {
                      month: 'short',
                      day: 'numeric',
                    })}
                  </span>
                </div>

                <h4 className="text-sm font-serif font-bold text-slate-900 dark:text-slate-100 group-hover:text-amber-600 dark:group-hover:text-amber-400 transition-colors line-clamp-2">
                  {notice.title}
                </h4>

                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed line-clamp-3">
                  {notice.content}
                </p>
              </div>

              <div className="mt-4 pt-3 border-t border-slate-200/60 dark:border-slate-800/80 flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400">
                <span className="flex items-center gap-1">
                  <User className="w-3 h-3 text-slate-400" />
                  <strong className="text-slate-700 dark:text-slate-200">{notice.authorName}</strong>
                </span>
                <span className="font-semibold uppercase tracking-wider text-amber-600 dark:text-amber-400 flex items-center gap-1">
                  <span>Read Notice</span>
                  <ChevronRight className="w-3 h-3 group-hover:translate-x-0.5 transition-transform" />
                </span>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Full Notice View Modal */}
      {selectedNotice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl max-w-lg w-full p-6 sm:p-7 space-y-4 shadow-2xl animate-in zoom-in-95">
            <div className="flex items-start justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div className="space-y-1">
                <span
                  className={`text-[10px] font-bold px-2 py-0.5 rounded-md border uppercase tracking-wider ${getCategoryStyle(
                    selectedNotice.category
                  )}`}
                >
                  {selectedNotice.category}
                </span>
                <h3 className="font-serif font-bold text-slate-900 dark:text-slate-100 text-lg">
                  {selectedNotice.title}
                </h3>
              </div>
              <button
                onClick={() => setSelectedNotice(null)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-1"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 pb-2 border-b border-slate-100 dark:border-slate-800">
              <span>Released by: <strong className="text-slate-800 dark:text-slate-200">{selectedNotice.authorName}</strong></span>
              <span>{new Date(selectedNotice.createdAt).toLocaleString()}</span>
            </div>

            <div className="py-2 text-xs text-slate-700 dark:text-slate-300 leading-relaxed whitespace-pre-wrap max-h-60 overflow-y-auto">
              {selectedNotice.content}
            </div>

            <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <span className="text-[11px] text-slate-400">
                Audience: <strong className="text-amber-600 dark:text-amber-400 font-semibold">{selectedNotice.targetAudience}</strong>
              </span>
              <button
                onClick={() => setSelectedNotice(null)}
                className="px-4 py-2 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold rounded-xl hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors"
              >
                Close Circular
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
