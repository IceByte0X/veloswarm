import { el } from './dom';
import { svgIcon } from './icons';

let activeBackdrop: HTMLElement | null = null;
let keyHandler: ((ev: KeyboardEvent) => void) | null = null;

export function closeLightbox(): void {
  if (activeBackdrop) {
    activeBackdrop.remove();
    activeBackdrop = null;
  }
  if (keyHandler) {
    window.removeEventListener('keydown', keyHandler);
    keyHandler = null;
  }
}

export function openLightbox(src: string, caption?: string): void {
  closeLightbox();

  const closeBtn = el(
    'button',
    {
      className: 'lightbox-close-btn',
      attrs: { type: 'button', 'aria-label': 'Close image preview' },
      title: '关闭预览 (Esc)',
      on: { click: () => closeLightbox() },
    },
    svgIcon('close', 18)
  );

  const img = el('img', {
    className: 'lightbox-img',
    attrs: { src, alt: caption || 'Attachment preview' },
  });

  const frame = el(
    'div',
    {
      className: 'lightbox-frame',
      on: { click: (ev) => ev.stopPropagation() },
    },
    closeBtn,
    img,
    caption ? el('div', { className: 'lightbox-caption', text: caption }) : null
  );

  const backdrop = el(
    'div',
    {
      className: 'lightbox-backdrop',
      attrs: { role: 'dialog', 'aria-modal': 'true' },
      on: { click: () => closeLightbox() },
    },
    frame
  );

  keyHandler = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      closeLightbox();
    }
  };
  window.addEventListener('keydown', keyHandler);
  document.body.appendChild(backdrop);
  activeBackdrop = backdrop;
}
