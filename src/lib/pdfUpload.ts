import { getAuthToken } from '../services/auth';

export const MAX_PDF_BYTES = 524_288_000; // 500 MB exact

const API_BASE_URL = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');

export interface PdfUploadResponse {
  filename: string;
  url: string;
  size: number;
  contentType: string;
  visibility: 'public' | 'private';
}

export function formatFileSizeMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function uploadPdfWithProgress(
  file: File,
  options: {
    visibility?: 'public' | 'private';
    onProgress?: (percent: number, loadedBytes: number, totalBytes: number) => void;
    signal?: AbortSignal;
  } = {}
): Promise<PdfUploadResponse> {
  if (!file) {
    return Promise.reject(new Error('Please select a PDF file.'));
  }
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  if (!isPdf) {
    return Promise.reject(new Error('Only PDF files (.pdf) are allowed.'));
  }
  if (file.size === 0) {
    return Promise.reject(new Error('Selected PDF file is empty (0 bytes).'));
  }
  if (file.size > MAX_PDF_BYTES) {
    return Promise.reject(
      new Error(
        `File "${file.name}" (${formatFileSizeMb(file.size)}) exceeds the 500 MB maximum upload limit (524,288,000 bytes).`
      )
    );
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const visibility = options.visibility || 'private';
    const endpoint = `${API_BASE_URL}/api/storage/upload-pdf?visibility=${encodeURIComponent(visibility)}`;

    xhr.open('POST', endpoint, true);
    const token = getAuthToken();
    if (token) {
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    }

    if (options.signal) {
      options.signal.addEventListener('abort', () => xhr.abort(), { once: true });
    }

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && options.onProgress) {
        const pct = Math.min(100, Math.round((evt.loaded / evt.total) * 100));
        options.onProgress(pct, evt.loaded, evt.total);
      }
    };

    xhr.onload = () => {
      let data: any = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data as PdfUploadResponse);
      } else {
        reject(new Error(data?.error || `PDF upload failed (HTTP ${xhr.status}).`));
      }
    };

    xhr.onerror = () => {
      reject(new Error('Network error during PDF upload. Please check your connection and retry.'));
    };

    xhr.onabort = () => {
      reject(new Error('PDF upload was cancelled.'));
    };

    const formData = new FormData();
    formData.append('visibility', visibility);
    formData.append('file', file, file.name);
    xhr.send(formData);
  });
}

export async function openAuthorizedPdf(url: string, filename: string): Promise<void> {
  const fullUrl = url.startsWith('/') && API_BASE_URL ? `${API_BASE_URL}${url}` : url;
  const token = getAuthToken();
  const res = await fetch(fullUrl, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    throw new Error(`Unable to retrieve PDF (HTTP ${res.status}).`);
  }
  const blob = await res.blob();
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
}
