// Share dialog modal: card preview, caption, optional GPS privacy toggle, and action buttons.
import { t } from '../i18n';
import type { ShareAction, ShareFeedback, ShareOptions } from '../types';
import { el, shareIcon } from './dom';

export interface ShareDialogOptions {
  isTouch: boolean;
  hasTruth(): boolean;
  sharePreview(opts?: ShareOptions): HTMLCanvasElement | null;
  shareCaption(opts?: ShareOptions): string;
  onShare(action: ShareAction, opts?: ShareOptions, previewCard?: HTMLCanvasElement | null): Promise<ShareFeedback>;
}

export interface ShareDialogHandle {
  open(): void;
  close(): void;
  isOpen(): boolean;
  refreshPreview(): void;
  clearPreview(): void;
  renderStaticCopy(): void;
}

export function createShareDialog(opts: ShareDialogOptions): ShareDialogHandle {
  const shareOrder: [ShareAction, boolean?][] = [];
  if (opts.isTouch && 'share' in navigator) {
    shareOrder.push(['native', true]);
  }
  shareOrder.push(['x'], ['linkedin'], ['copy'], ['copy-text'], ['save']);
  // ?debug adds a way to hand over raw timings, for checking accuracy against a known location
  const query = new URLSearchParams(location.search);
  if (query.has('debug') || (query.has('v2') && !query.has('sim') && !query.has('all'))) {
    shareOrder.push(['data']);
  }

  const shareDialog = el('dialog', 'sol-about sol-share-dialog');
  shareDialog.setAttribute('aria-labelledby', 'sol-share-title');
  const shareBody = el('div', 'sol-about-body');
  const shareHead = el('div', 'sol-about-head');
  const shareTitle = el('h2');
  shareTitle.id = 'sol-share-title';
  const shareClose = el('button', 'sol-btn sol-btn-minimal', undefined, { type: 'button' });
  shareClose.addEventListener('click', () => shareDialog.close());
  shareHead.append(shareTitle, shareClose);

  const sharePreview = el('div', 'sol-share-preview');
  const shareCaptionEl = el('p', 'sol-share-caption', '');
  const shareTruthWrap = el('label', 'sol-share-opt');
  shareTruthWrap.hidden = true;
  const shareTruthCheck = document.createElement('input');
  shareTruthCheck.type = 'checkbox';
  shareTruthCheck.checked = true;
  const shareTruthText = el('span');
  shareTruthWrap.append(shareTruthCheck, shareTruthText);

  const shareActions = el('div', 'sol-share-actions');
  const shareMessage = el('p', 'sol-share-message', '', { role: 'status', 'aria-live': 'polite' });
  const shareActionBtns: HTMLButtonElement[] = [];
  const shareItemRefs: { action: ShareAction; titleEl: HTMLElement; subEl: HTMLElement }[] = [];
  let currentPreviewCanvas: HTMLCanvasElement | null = null;
  let shareBusy = false;
  let shareGen = 0;
  let backdropDown = false;

  const getShareOpts = (): ShareOptions => ({
    includeTruth: shareTruthCheck.checked,
  });

  const drawPreview = () => {
    const shareOpts = getShareOpts();
    shareTruthWrap.hidden = !opts.hasTruth();
    const image = opts.sharePreview(shareOpts);
    currentPreviewCanvas = image;
    if (image) {
      try {
        const img = document.createElement('img');
        img.className = 'sol-share-img';
        img.src = image.toDataURL('image/png');
        img.alt = t().shareCardAria;
        img.width = image.width;
        img.height = image.height;
        sharePreview.replaceChildren(img);
      } catch {
        image.setAttribute('role', 'img');
        image.setAttribute('aria-label', t().shareCardAria);
        sharePreview.replaceChildren(image);
      }
    } else {
      sharePreview.replaceChildren();
    }
    shareCaptionEl.textContent = opts.shareCaption(shareOpts);
  };

  shareTruthCheck.addEventListener('change', () => {
    if (shareDialog.open) drawPreview();
  });

  for (const [action, primary] of shareOrder) {
    const item = el('button', primary ? 'sol-menu-item is-primary' : 'sol-menu-item', undefined, { type: 'button' });
    const words = el('span', 'sol-share-words');
    const titleEl = el('span', 'sol-menu-title');
    const subEl = el('span', 'sol-menu-sub');
    words.append(titleEl, subEl);
    item.append(shareIcon(action), words);
    shareItemRefs.push({ action, titleEl, subEl });
    item.addEventListener('click', () => {
      if (shareBusy) return;
      const gen = ++shareGen;
      shareBusy = true;
      for (const b of shareActionBtns) b.disabled = true;
      shareMessage.textContent = '';
      shareMessage.classList.remove('is-error');
      opts
        .onShare(action, getShareOpts(), currentPreviewCanvas)
        .then((res) => {
          if (gen !== shareGen) return;
          shareMessage.textContent = res.text;
          shareMessage.classList.toggle('is-error', Boolean(res.error));
        })
        .catch(() => {
          if (gen !== shareGen) return;
          shareMessage.textContent = t().shareMsgGenericErr;
          shareMessage.classList.add('is-error');
        })
        .finally(() => {
          if (gen !== shareGen) return;
          shareBusy = false;
          for (const b of shareActionBtns) b.disabled = false;
          if (shareDialog.open) item.focus();
        });
    });
    shareActionBtns.push(item);
    shareActions.append(item);
  }
  shareBody.append(shareHead, sharePreview, shareCaptionEl, shareTruthWrap, shareActions, shareMessage);
  shareDialog.append(shareBody);
  shareDialog.addEventListener('pointerdown', (e) => {
    backdropDown = e.target === shareDialog;
  });
  shareDialog.addEventListener('click', (e) => {
    const close = backdropDown && e.target === shareDialog;
    backdropDown = false;
    if (close) shareDialog.close();
  });
  document.body.append(shareDialog);

  const clearPreview = () => {
    currentPreviewCanvas = null;
    sharePreview.replaceChildren();
  };

  shareDialog.addEventListener('close', () => {
    shareGen++;
    shareBusy = false;
    for (const b of shareActionBtns) b.disabled = false;
    clearPreview();
  });

  function renderStaticCopy(): void {
    const s = t();
    shareTitle.textContent = s.shareTitle;
    shareClose.textContent = s.closeBtn;
    shareTruthText.textContent = s.shareIncludeTruth;
    for (const ref of shareItemRefs) {
      const copy = s.shareItems[ref.action];
      ref.titleEl.textContent = copy.title;
      ref.subEl.textContent = copy.sub;
    }
    if (shareDialog.open) drawPreview();
  }

  return {
    open() {
      shareGen++;
      shareBusy = false;
      for (const b of shareActionBtns) b.disabled = false;
      shareMessage.textContent = '';
      shareMessage.classList.remove('is-error');
      drawPreview();
      if (!shareDialog.open) shareDialog.showModal();
    },
    close() {
      if (shareDialog.open) shareDialog.close();
    },
    isOpen: () => shareDialog.open,
    refreshPreview() {
      if (shareDialog.open) drawPreview();
    },
    clearPreview,
    renderStaticCopy,
  };
}
