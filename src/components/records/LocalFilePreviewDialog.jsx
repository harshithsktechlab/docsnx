'use client';

import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import FilePreviewPane from '@/components/records/FilePreviewPane';

/**
 * Look at a picked file before saving it. `file` is the browser `File`, or null
 * when closed. Rotation is hidden: a turn made here would not reach the file
 * that gets uploaded.
 */
export default function LocalFilePreviewDialog({ file, onClose }) {
  return (
    <Dialog open={!!file} onOpenChange={(open) => !open && onClose()}>
      {file && (
        <DialogContent aria-describedby={undefined} className="max-w-4xl max-h-[90vh] flex flex-col py-6 border-border/50 bg-card/95 backdrop-blur-md">
          <DialogHeader className="p-0 pb-4 border-b border-border/30">
            <DialogTitle className="text-lg font-bold truncate">Preview: {file.name}</DialogTitle>
          </DialogHeader>
          <FilePreviewPane
            className="mt-4 min-h-[350px] max-h-[70vh] flex-1"
            tall
            allowRotate={false}
            source={{ kind: 'file', file }}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}
