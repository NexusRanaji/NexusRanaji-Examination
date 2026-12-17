import React, { useEffect, useState } from 'react';
import { Upload, FileText, AlertCircle, CheckCircle2, RefreshCw, ExternalLink, Trash2 } from 'lucide-react';
import { apiClient } from '../../lib/apiClient';
import {
  formatFileSizeMb,
  MAX_PDF_BYTES,
  openAuthorizedPdf,
  uploadPdfWithProgress,
} from '../../lib/pdfUpload';

interface PdfUploadManagerProps {
  title?: string;
  defaultVisibility?: 'public' | 'private';
}

export const PdfUploadManager: React.FC<PdfUploadManagerProps> = ({
  title = 'PDF Document Upload (Up to 500 MB)',
  defaultVisibility = 'private',
}) => {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [loadedBytes, setLoadedBytes] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [pdfs, setPdfs] = useState<any[]>([]);

  const loadPdfs = async () => {
    try {
      const res = await apiClient.get('/api/storage/pdfs');
      if (res.ok && Array.isArray(res.data?.pdfs)) {
        setPdfs(res.data.pdfs);
      }
    } catch {
      // ignore initial list failure
    }
  };

  useEffect(() => {
    loadPdfs();
  }, []);

  const startUpload = async (fileToUpload: File) => {
    setError(null);
    setSuccessMsg(null);
    if (fileToUpload.size > MAX_PDF_BYTES) {
      setError(
        `File "${fileToUpload.name}" (${formatFileSizeMb(fileToUpload.size)}) exceeds the 500 MB limit (524,288,000 bytes).`
      );
      return;
    }

    setUploading(true);
    setProgress(0);
    setLoadedBytes(0);
    try {
      const uploaded = await uploadPdfWithProgress(fileToUpload, {
        visibility: defaultVisibility,
        onProgress: (pct, loaded) => {
          setProgress(pct);
          setLoadedBytes(loaded);
        },
      });
      setSuccessMsg(`Uploaded "${uploaded.filename}" (${formatFileSizeMb(uploaded.size)}).`);
      setSelectedFile(null);
      await loadPdfs();
    } catch (err: any) {
      setError(err?.message || 'PDF upload failed. Please retry.');
    } finally {
      setUploading(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setSelectedFile(file);
    startUpload(file);
  };

  const handleDeletePdf = async (filename: string) => {
    if (!window.confirm(`Delete "${filename}"? You can upload another PDF afterward.`)) return;
    setError(null);
    setSuccessMsg(null);
    try {
      const res = await apiClient.delete(`/api/storage/files/${encodeURIComponent(filename)}`);
      if (!res.ok) {
        throw new Error(res.data?.error || 'Failed to delete PDF.');
      }
      setSuccessMsg(`Deleted "${filename}". You can now upload another PDF.`);
      await loadPdfs();
    } catch (err: any) {
      setError(err?.message || 'Unable to delete PDF.');
    }
  };

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4 shadow-xs">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h3 className="font-serif font-bold text-slate-900 dark:text-slate-100 text-sm flex items-center gap-2">
            <FileText className="w-4 h-4 text-amber-500" />
            {title}
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Streaming multipart PDF upload &bull; Maximum 500 MB (524,288,000 bytes) per file
          </p>
        </div>

        <label className="px-3.5 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center gap-1.5 cursor-pointer shadow-xs">
          <Upload className="w-3.5 h-3.5" />
          <span>{uploading ? 'Uploading...' : 'Upload PDF (Max 500 MB)'}</span>
          <input
            type="file"
            accept=".pdf,application/pdf"
            disabled={uploading}
            onChange={handleFileChange}
            className="hidden"
          />
        </label>
      </div>

      {uploading && selectedFile && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-300">
            <span className="truncate font-medium">{selectedFile.name}</span>
            <span className="font-mono">
              {progress}% ({formatFileSizeMb(loadedBytes)} / {formatFileSizeMb(selectedFile.size)})
            </span>
          </div>
          <div className="w-full h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              className="h-full bg-amber-500 transition-all duration-150"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>
      )}

      {error && (
        <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-700 dark:text-rose-300 flex items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            {error}
          </span>
          {selectedFile && !uploading && (
            <button
              type="button"
              onClick={() => startUpload(selectedFile)}
              className="px-2.5 py-1 rounded-lg bg-rose-600 text-white font-semibold flex items-center gap-1 cursor-pointer shrink-0"
            >
              <RefreshCw className="w-3 h-3" /> Retry
            </button>
          )}
        </div>
      )}

      {successMsg && (
        <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {pdfs.length > 0 && (
        <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800">
          <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
            Uploaded PDFs ({pdfs.length})
          </p>
          <div className="space-y-1.5 max-h-48 overflow-y-auto">
            {pdfs.map((p) => (
              <div
                key={p.filename}
                className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-mono font-medium text-slate-800 dark:text-slate-200 truncate block">
                    {p.filename}
                  </span>
                  <span className="text-[10px] text-slate-400">
                    {p.size ? formatFileSizeMb(p.size) : 'Stored'} &bull; {p.isPrivate ? 'Private' : 'Public'}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() =>
                      openAuthorizedPdf(p.url, p.filename).catch((err) => setError(err?.message || 'Failed to open PDF'))
                    }
                    className="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 hover:border-amber-500 text-slate-700 dark:text-slate-200 font-semibold flex items-center gap-1 cursor-pointer"
                  >
                    <ExternalLink className="w-3 h-3" /> Open PDF
                  </button>
                  {p.canDelete !== false && (
                    <button
                      type="button"
                      onClick={() => handleDeletePdf(p.filename)}
                      title={`Delete ${p.filename}`}
                      aria-label={`Delete ${p.filename}`}
                      className="px-2.5 py-1 rounded-lg border border-rose-500/40 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 font-semibold flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" /> Delete
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
