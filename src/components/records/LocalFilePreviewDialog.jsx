'use client';

import { useEffect, useRef, useState } from 'react';
import { MoveDiagonal2 } from 'lucide-react';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import FilePreviewPane from '@/components/records/FilePreviewPane';
import { cn } from '@/lib/utils';

/** The smallest the window can be dragged to, and the gap kept at the edges. */
const MIN = { width: 360, height: 320 };
const EDGE = 16;
/** One press of an arrow key on the handle. */
const STEP = 40;

const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));

const fitToScreen = ({ width, height }) => ({
  width: clamp(width, MIN.width, window.innerWidth - EDGE),
  height: clamp(height, MIN.height, window.innerHeight - EDGE),
});

/**
 * Look at a picked file before saving it. `file` is the browser `File`, or null
 * when closed. Rotation is hidden: a turn made here would not reach the file
 * that gets uploaded.
 *
 * Opens large, and the corner handle resizes it.
 */
export default function LocalFilePreviewDialog({ file, onClose }) {
  const contentRef = useRef(null);
  /** null until the member resizes: the CSS default applies. */
  const [size, setSize] = useState(null);
  const [drag, setDrag] = useState(null);

  // Each opening starts at the default again.
  useEffect(() => {
    if (!file) {
      setSize(null);
      setDrag(null);
    }
  }, [file]);

  const currentSize = () => {
    const { offsetWidth, offsetHeight } = contentRef.current;
    return { width: offsetWidth, height: offsetHeight };
  };

  const startDrag = (e) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDrag({ x: e.clientX, y: e.clientY, ...currentSize() });
  };

  const moveDrag = (e) => {
    if (!drag) return;
    // Doubled: the window is centred, so it grows on both sides at once and the
    // corner would otherwise trail the pointer at half speed.
    setSize(fitToScreen({
      width: drag.width + 2 * (e.clientX - drag.x),
      height: drag.height + 2 * (e.clientY - drag.y),
    }));
  };

  const resizeByKey = (e) => {
    const delta = {
      ArrowRight: [STEP, 0], ArrowLeft: [-STEP, 0], ArrowDown: [0, STEP], ArrowUp: [0, -STEP],
    }[e.key];
    if (!delta) return;
    e.preventDefault();
    const now = currentSize();
    setSize(fitToScreen({ width: now.width + delta[0], height: now.height + delta[1] }));
  };

  return (
    <Dialog open={!!file} onOpenChange={(open) => !open && onClose()}>
      {file && (
        <DialogContent
          ref={contentRef}
          aria-describedby={undefined}
          className="flex h-[90vh] max-h-none w-[calc(100%-1rem)] max-w-none flex-col border-border/50 bg-card/95 pb-7 backdrop-blur-md sm:w-[85vw]"
          style={size ? { width: size.width, height: size.height } : undefined}
        >
          <DialogHeader className="border-b border-border/30 pb-3 pt-4">
            <DialogTitle className="truncate text-lg font-bold">Preview: {file.name}</DialogTitle>
          </DialogHeader>
          {/* Ignores the pointer while resizing: a PDF frame would swallow it. */}
          <div className={cn('mt-3 flex min-h-0 flex-1 flex-col', drag && 'pointer-events-none select-none')}>
            <FilePreviewPane
              className="min-h-0 flex-1"
              fill
              allowRotate={false}
              source={{ kind: 'file', file }}
            />
          </div>
          <button
            type="button"
            aria-label="Resize window"
            title="Drag to resize"
            data-dialog-close="true"
            className="absolute bottom-1 right-1 hidden cursor-nwse-resize touch-none rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground focus:outline-none focus:ring-2 focus:ring-ring sm:block"
            onPointerDown={startDrag}
            onPointerMove={moveDrag}
            onPointerUp={() => setDrag(null)}
            onPointerCancel={() => setDrag(null)}
            onKeyDown={resizeByKey}
          >
            <MoveDiagonal2 size={16} />
          </button>
        </DialogContent>
      )}
    </Dialog>
  );
}
