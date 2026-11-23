import React, { useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import Modal from '../owner/Modal';
import OptionImage from '../ui/OptionImage';
import { resolveProductImageUrl } from '../../utils/productImages.js';

export default function ProductImageViewer({ src, fallback, images, name }) {
  const [index, setIndex] = useState(null);
  const trigger = useRef(null);
  const touch = useRef(null);
  const gallery = [...new Set([...images, src || fallback].filter(Boolean).map(url => resolveProductImageUrl(url)))];
  const step = direction => setIndex(current => Math.max(0, Math.min(gallery.length - 1, current + direction)));

  function onKeyDown(event) {
    if (index === null || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    step(event.key === 'ArrowLeft' ? -1 : 1);
  }

  function endSwipe(event) {
    const start = touch.current;
    touch.current = null;
    if (!start || event.touches.length) return;
    const end = event.changedTouches[0];
    const dx = end.clientX - start.clientX;
    if (Math.abs(dx) >= 40 && Math.abs(dx) > Math.abs(end.clientY - start.clientY)) step(dx < 0 ? 1 : -1);
  }

  return <div className="h-full w-full" onKeyDown={onKeyDown}>
    <button type="button" ref={trigger} aria-label="Open image viewer" aria-haspopup="dialog"
      className="block h-full w-full cursor-zoom-in" onClick={() => setIndex(Math.max(0, gallery.indexOf(resolveProductImageUrl(src || fallback))))}>
      <OptionImage src={src} fallback={fallback} alt={name} className="h-full w-full object-contain" width="720" height="720" />
    </button>
    <Modal isOpen={index !== null} title="Product images" size="3xl" presentation="product-images" returnFocusRef={trigger} onClose={() => setIndex(null)}>
      <div className="product-viewer-photo" onTouchStart={event => { touch.current = event.touches.length === 1 ? event.touches[0] : null; }}
        onTouchEnd={endSwipe} onTouchCancel={() => { touch.current = null; }}>
        <OptionImage src={gallery[index]} fallback={fallback} alt={name} />
      </div>
      {gallery.length > 1 && <div className="flex shrink-0 items-center justify-center gap-4 pt-2">
        <button type="button" className="grid h-11 w-11 place-items-center rounded-lg border aria-disabled:opacity-40" aria-label="Previous image" aria-disabled={index === 0} onClick={() => step(-1)}><ChevronLeft /></button>
        <span aria-live="polite">{index + 1} / {gallery.length}</span>
        <button type="button" className="grid h-11 w-11 place-items-center rounded-lg border aria-disabled:opacity-40" aria-label="Next image" aria-disabled={index === gallery.length - 1} onClick={() => step(1)}><ChevronRight /></button>
      </div>}
    </Modal>
  </div>;
}
