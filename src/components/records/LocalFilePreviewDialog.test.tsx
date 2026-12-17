import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

vi.mock('@/components/records/FilePreviewPane', () => ({
  default: () => <div>pane</div>,
}));

import LocalFilePreviewDialog from './LocalFilePreviewDialog';

const file = new File(['x'], 'agreement.pdf', { type: 'application/pdf' });

/** jsdom lays nothing out, so the window is told how big it is. */
const sizeAs = (el: HTMLElement, width: number, height: number) => {
  Object.defineProperty(el, 'offsetWidth', { value: width, configurable: true });
  Object.defineProperty(el, 'offsetHeight', { value: height, configurable: true });
};

const open = () => {
  Object.assign(window, { innerWidth: 1600, innerHeight: 900 });
  render(<LocalFilePreviewDialog file={file} onClose={vi.fn()} />);
  const dialog = screen.getByRole('dialog');
  sizeAs(dialog, 1000, 600);
  return { dialog, handle: screen.getByLabelText('Resize window') };
};

describe('LocalFilePreviewDialog', () => {
  it('resizes from the corner handle, growing on both sides of centre', () => {
    const { dialog, handle } = open();

    fireEvent.pointerDown(handle, { clientX: 100, clientY: 100 });
    fireEvent.pointerMove(handle, { clientX: 150, clientY: 130 });

    expect(dialog.style.width).toBe('1100px');
    expect(dialog.style.height).toBe('660px');
  });

  it('never grows past the screen', () => {
    const { dialog, handle } = open();

    fireEvent.pointerDown(handle, { clientX: 0, clientY: 0 });
    fireEvent.pointerMove(handle, { clientX: 5000, clientY: 5000 });

    expect(dialog.style.width).toBe('1584px');
    expect(dialog.style.height).toBe('884px');
  });

  it('can be resized with the arrow keys', () => {
    const { dialog, handle } = open();

    fireEvent.keyDown(handle, { key: 'ArrowRight' });

    expect(dialog.style.width).toBe('1040px');
  });
});
