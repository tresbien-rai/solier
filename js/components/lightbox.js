/**
 * Lightweight image lightbox modal (MM-02).
 *
 * Displays any uploaded or generated image at full viewport fit with a clean
 * header (filename, download action, close button). Dismisses on Escape,
 * backdrop click, or the close button. No native dialogs, no `transition: all`.
 */

import { escapeHtml } from '../util/format.js';

let activeLightbox = null;

export function closeImageLightbox() {
    if (!activeLightbox) return;
    const { overlay, onKeyDown, prevFocus } = activeLightbox;
    document.removeEventListener('keydown', onKeyDown);
    overlay.remove();
    activeLightbox = null;
    if (prevFocus && typeof prevFocus.focus === 'function') {
        try { prevFocus.focus({ preventScroll: true }); } catch { /* detached */ }
    }
}

/**
 * Open an image in a full-screen lightbox overlay.
 * @param {string} src - Image URL (Drive `?inline=1` URL or object/data URL)
 * @param {{ alt?: string, filename?: string, downloadUrl?: string }} [opts]
 */
export function openImageLightbox(src, opts = {}) {
    if (!src) return;
    closeImageLightbox();

    const prevFocus = document.activeElement;
    const filename = opts.filename || opts.alt || 'image';
    const downloadHref = opts.downloadUrl || src;

    const overlay = document.createElement('div');
    overlay.className = 'media-lightbox';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', filename);
    overlay.innerHTML = `
        <div class="media-lightbox-bar">
            <span class="media-lightbox-title">${escapeHtml(filename)}</span>
            <div class="media-lightbox-actions">
                <a class="media-lightbox-btn" href="${escapeHtml(downloadHref)}" download="${escapeHtml(filename)}">Download</a>
                <button type="button" class="media-lightbox-btn media-lightbox-close" aria-label="Close">×</button>
            </div>
        </div>
        <div class="media-lightbox-stage">
            <img class="media-lightbox-img" src="${escapeHtml(src)}" alt="${escapeHtml(opts.alt || filename)}">
        </div>
    `;

    const closeBtn = overlay.querySelector('.media-lightbox-close');
    closeBtn.addEventListener('click', closeImageLightbox);
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay || e.target.classList.contains('media-lightbox-stage')) {
            closeImageLightbox();
        }
    });

    const onKeyDown = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            closeImageLightbox();
        }
    };
    document.addEventListener('keydown', onKeyDown);

    document.body.appendChild(overlay);
    activeLightbox = { overlay, onKeyDown, prevFocus };
    closeBtn.focus({ preventScroll: true });
}
