/**
 * Lightweight image lightbox modal with zoom & pan (MM-02 / Pass 1 polish).
 *
 * Displays any uploaded or generated image at full viewport fit with zoom
 * controls (−, %, +, scroll-wheel, click-to-toggle 2×, drag-to-pan when zoomed),
 * download action, and close button. Dismisses on Escape, backdrop click, or ×.
 * No native dialogs, no `transition: all`.
 */

import { escapeHtml } from '../util/format.js';
import { t } from '../i18n.js';

let activeLightbox = null;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;
const DRAG_THRESHOLD_PX = 4;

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
    const filename = opts.filename || opts.alt || t('lightbox.imageFallback', {}, 'Image');
    const downloadHref = opts.downloadUrl || src;
    const zoomControlsAria = escapeHtml(t('lightbox.zoomControlsAria', {}, 'Zoom controls'));
    const zoomOutTitle = escapeHtml(t('lightbox.zoomOutTitle', {}, 'Zoom out (−)'));
    const zoomOutAria = escapeHtml(t('lightbox.zoomOutAria', {}, 'Zoom out'));
    const resetZoomTitle = escapeHtml(t('lightbox.resetZoomTitle', {}, 'Reset zoom (0)'));
    const resetZoomAria = escapeHtml(t('lightbox.resetZoomAria', {}, 'Reset zoom'));
    const zoomInTitle = escapeHtml(t('lightbox.zoomInTitle', {}, 'Zoom in (+)'));
    const zoomInAria = escapeHtml(t('lightbox.zoomInAria', {}, 'Zoom in'));
    const downloadLabel = escapeHtml(t('common.download', {}, 'Download'));
    const closeLabel = escapeHtml(t('common.close', {}, 'Close'));

    const overlay = document.createElement('div');
    overlay.className = 'media-lightbox';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', filename);
    overlay.innerHTML = `
        <div class="media-lightbox-bar">
            <span class="media-lightbox-title">${escapeHtml(filename)}</span>
            <div class="media-lightbox-actions">
                <div class="media-lightbox-zoom-group" role="group" aria-label="${zoomControlsAria}">
                    <button type="button" class="media-lightbox-btn media-lightbox-zoom-out" title="${zoomOutTitle}" aria-label="${zoomOutAria}">−</button>
                    <button type="button" class="media-lightbox-btn media-lightbox-zoom-reset" title="${resetZoomTitle}" aria-label="${resetZoomAria}">100%</button>
                    <button type="button" class="media-lightbox-btn media-lightbox-zoom-in" title="${zoomInTitle}" aria-label="${zoomInAria}">+</button>
                </div>
                <a class="media-lightbox-btn" href="${escapeHtml(downloadHref)}" download="${escapeHtml(filename)}">${downloadLabel}</a>
                <button type="button" class="media-lightbox-btn media-lightbox-close" title="${closeLabel}" aria-label="${closeLabel}">×</button>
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
    let pinched = false;
    let dragPointerId = null;
    let downX = 0;
    let downY = 0;
    let startPanX = 0;
    let startPanY = 0;
    let pinchStartDist = 0;
    let pinchStartScale = 1;
    const activePointers = new Map();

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

    const getPinchDistance = () => {
        const pts = [...activePointers.values()];
        if (pts.length < 2) return 0;
        return Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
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

    stage.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (activePointers.size === 2) {
            dragging = false;
            dragPointerId = null;
            pinched = true;
            pinchStartDist = getPinchDistance();
            pinchStartScale = scale;
            applyTransform();
            return;
        }

        if (activePointers.size === 1) {
            moved = false;
            pinched = false;
            if (e.target === img || img.contains(e.target)) {
                dragPointerId = e.pointerId;
                downX = e.clientX;
                downY = e.clientY;
                startPanX = panX;
                startPanY = panY;
                if (scale > 1 && typeof img.setPointerCapture === 'function') {
                    try { img.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
                }
            }
        }
    });

    stage.addEventListener('pointermove', (e) => {
        if (activePointers.has(e.pointerId)) {
            activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        }

        if (activePointers.size === 2 && pinchStartDist > 0) {
            const dist = getPinchDistance();
            if (dist > 0) {
                setZoom(pinchStartScale * (dist / pinchStartDist));
            }
            return;
        }

        if (e.pointerId !== dragPointerId) return;
        const dx = e.clientX - downX;
        const dy = e.clientY - downY;
        if (scale > 1 && (dragging || Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX)) {
            moved = true;
            dragging = true;
            panX = startPanX + dx;
            panY = startPanY + dy;
            applyTransform();
        }
    });

    const finishPointer = (e) => {
        activePointers.delete(e.pointerId);
        if (activePointers.size < 2) {
            pinchStartDist = 0;
        }
        if (e.pointerId === dragPointerId) {
            dragging = false;
            dragPointerId = null;
            applyTransform();
        }
        if (pinched && activePointers.size === 1) {
            // Avoid snapping to a single-finger drag mid-release after a pinch.
            dragPointerId = null;
        }
    };

    stage.addEventListener('pointerup', finishPointer);
    stage.addEventListener('pointercancel', finishPointer);

    img.addEventListener('lostpointercapture', (e) => {
        activePointers.delete(e.pointerId);
        if (e.pointerId === dragPointerId) {
            dragging = false;
            dragPointerId = null;
            applyTransform();
        }
    });

    img.addEventListener('click', (e) => {
        e.stopPropagation();
        if (moved || pinched) {
            moved = false;
            pinched = false;
            return;
        }
        setZoom(scale > 1 ? 1 : 2);
    });

    overlay.addEventListener('click', (e) => {
        if (moved || pinched) {
            moved = false;
            pinched = false;
            return;
        }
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
    activeLightbox = { overlay, onKeyDown, prevFocus };
    closeBtn.focus({ preventScroll: true });
}
