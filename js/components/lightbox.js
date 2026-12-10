/**
 * Lightweight image lightbox modal with zoom & pan (MM-02 / Pass 1 polish).
 *
 * Displays any uploaded or generated image at full viewport fit with zoom
 * controls (−, %, +, scroll-wheel, click-to-toggle 2×, drag-to-pan when zoomed),
 * download action, and close button. Dismisses on Escape, backdrop click, or ×.
 * No native dialogs, no `transition: all`.
 */

import { escapeHtml } from '../util/format.js';

let activeLightbox = null;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;

export function closeImageLightbox() {
    if (!activeLightbox) return;
    const { overlay, onKeyDown, onMouseMove, onMouseUp, prevFocus } = activeLightbox;
    document.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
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
                <div class="media-lightbox-zoom-group" role="group" aria-label="Zoom controls">
                    <button type="button" class="media-lightbox-btn media-lightbox-zoom-out" title="Zoom out (−)" aria-label="Zoom out">−</button>
                    <button type="button" class="media-lightbox-btn media-lightbox-zoom-reset" title="Reset zoom (0)">100%</button>
                    <button type="button" class="media-lightbox-btn media-lightbox-zoom-in" title="Zoom in (+)" aria-label="Zoom in">+</button>
                </div>
                <a class="media-lightbox-btn" href="${escapeHtml(downloadHref)}" download="${escapeHtml(filename)}">Download</a>
                <button type="button" class="media-lightbox-btn media-lightbox-close" aria-label="Close">×</button>
            </div>
        </div>
        <div class="media-lightbox-stage">
            <img class="media-lightbox-img" src="${escapeHtml(src)}" alt="${escapeHtml(opts.alt || filename)}" draggable="false">
        </div>
    `;

    const img = overlay.querySelector('.media-lightbox-img');
    const stage = overlay.querySelector('.media-lightbox-stage');
    const zoomOutBtn = overlay.querySelector('.media-lightbox-zoom-out');
    const zoomResetBtn = overlay.querySelector('.media-lightbox-zoom-reset');
    const zoomInBtn = overlay.querySelector('.media-lightbox-zoom-in');
    const closeBtn = overlay.querySelector('.media-lightbox-close');

    let scale = 1;
    let panX = 0;
    let panY = 0;
    let dragging = false;
    let moved = false;
    let dragStartX = 0;
    let dragStartY = 0;

    const applyTransform = () => {
        if (scale <= 1) {
            panX = 0;
            panY = 0;
        }
        img.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
        img.classList.toggle('is-zoomed', scale > 1);
        img.classList.toggle('is-dragging', dragging);
        zoomResetBtn.textContent = `${Math.round(scale * 100)}%`;
        zoomOutBtn.disabled = scale <= MIN_ZOOM;
        zoomInBtn.disabled = scale >= MAX_ZOOM;
    };

    const setZoom = (next) => {
        scale = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(next * 100) / 100));
        applyTransform();
    };

    zoomOutBtn.addEventListener('click', () => setZoom(scale - ZOOM_STEP));
    zoomInBtn.addEventListener('click', () => setZoom(scale + ZOOM_STEP));
    zoomResetBtn.addEventListener('click', () => setZoom(1));
    closeBtn.addEventListener('click', closeImageLightbox);

    stage.addEventListener('wheel', (e) => {
        e.preventDefault();
        const delta = e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP;
        setZoom(scale + delta);
    }, { passive: false });

    img.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        moved = false;
        if (scale > 1) {
            dragging = true;
            dragStartX = e.clientX - panX;
            dragStartY = e.clientY - panY;
            applyTransform();
        }
    });

    const onMouseMove = (e) => {
        if (!dragging) return;
        moved = true;
        panX = e.clientX - dragStartX;
        panY = e.clientY - dragStartY;
        applyTransform();
    };

    const onMouseUp = () => {
        if (!dragging) return;
        dragging = false;
        applyTransform();
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);

    img.addEventListener('click', (e) => {
        e.stopPropagation();
        if (moved) { moved = false; return; }
        setZoom(scale > 1 ? 1 : 2);
    });

    overlay.addEventListener('click', (e) => {
        if (e.target === overlay || e.target === stage) {
            closeImageLightbox();
        }
    });

    const onKeyDown = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            closeImageLightbox();
        } else if (e.key === '+' || e.key === '=') {
            e.preventDefault();
            setZoom(scale + ZOOM_STEP);
        } else if (e.key === '-' || e.key === '_') {
            e.preventDefault();
            setZoom(scale - ZOOM_STEP);
        } else if (e.key === '0') {
            e.preventDefault();
            setZoom(1);
        }
    };
    document.addEventListener('keydown', onKeyDown);

    document.body.appendChild(overlay);
    applyTransform();
    activeLightbox = { overlay, onKeyDown, onMouseMove, onMouseUp, prevFocus };
    closeBtn.focus({ preventScroll: true });
}
