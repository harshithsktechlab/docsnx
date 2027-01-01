/**
 * Previewing a file that has been picked but not saved.
 *
 * The browser draws what it can from the File itself, so nothing leaves the
 * device. The rest (Word, Excel, HEIC, TIFF, a PDF on a phone) is converted by
 * POST /api/documents/preview.
 */
import { canDisplayPdf, previewKind, type PreviewKind } from '@/lib/records/inlineRender';
import { extensionOf } from '@/lib/records/uploadTypes';

const TEXT_EXTENSIONS = new Set(['.txt', '.csv', '.md', '.json']);

/** HEIC and TIFF are `image/*` too, and no browser but Safari decodes them. */
const BROWSER_IMAGES = new Set([
  'image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'image/bmp',
]);

/** How this browser can draw the file unaided, or null to ask the server. */
export function localPreviewKind(file: File): PreviewKind | null {
  // Extension first: Windows reports a .csv as an Excel file.
  if (TEXT_EXTENSIONS.has(extensionOf(file.name))) return 'text';
  const kind = previewKind(file.type);
  if (kind === 'text') return 'text';
  if (kind === 'image') return BROWSER_IMAGES.has(file.type.toLowerCase()) ? 'image' : null;
  if (kind === 'pdf') return canDisplayPdf() ? 'pdf' : null;
  return null;
}

/** Same shape as `fetchRecordBlob`; the caller revokes `url`. */
export async function fetchConvertedPreview(
  file: File,
  { page = 1, asImage = false }: { page?: number; asImage?: boolean } = {},
): Promise<{ mimeType: string; url?: string; blob?: Blob; text?: string; pageCount?: number }> {
  const body = new FormData();
  body.append('file', file);
  body.append('page', String(page));
  if (asImage) body.append('asImage', '1');

  const res = await fetch('/api/documents/preview', { method: 'POST', body });
  if (!res.ok) {
    const json = await res.json().catch(() => ({}));
    throw new Error(json.error || 'This file could not be previewed.');
  }

  const mimeType = res.headers.get('Content-Type') || 'application/octet-stream';
  const pageCount = Number(res.headers.get('X-Preview-Page-Count')) || undefined;
  if (mimeType.split(';')[0].trim() === 'text/plain') {
    return { mimeType, pageCount, text: await res.text() };
  }
  const blob = await res.blob();
  return { mimeType, pageCount, blob, url: URL.createObjectURL(blob) };
}
