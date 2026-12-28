/**
 * Unified Avatar Display System (UIP-14 + R-05).
 *
 * Manages the four mutually exclusive chat avatar modes:
 *   - `stage` (default): sticky persona & user portrait cards flanking the chat on
 *     desktop, smoothly updating on scroll and adapting cleanly at narrow widths.
 *   - `inline`: per-message non-sticky gutter portraits on desktop (with user photo
 *     mirrored on the right when uploaded), tucking into message headers on phone.
 *   - `floating`: classic resizable, draggable floating card over the chat area,
 *     with optional scroll-synced expression updates and clamped bounds.
 *   - `off`: all chat avatars hidden.
 *
 * Also manages the user's profile picture in the sidebar rail footer.
 * Expressions call into here one way (`expressions.js` → `avatar.js`).
 */

import { state, getEffectiveChatPersona, isArchivedConversation } from './state.js';
import { elements, getChatScroller } from './dom.js';
import { CONFIG } from './config.js';
import { API } from './api-client.js';
import { autoSaveSettings } from './settings-store.js';
import { personaDisplayName } from './persona-helpers.js';
import { getLocale, t } from './i18n.js';

export const AVATAR_MODES = ['stage', 'inline', 'floating', 'off'];
export const COMPACT_AVATAR_SIZES = ['small', 'medium', 'large'];

export const AVATAR_PRESET_PX = { small: 80, medium: 120, large: 180, xlarge: 240 };
export const STAGE_AVATAR_SIZES = { small: 96, medium: 128, large: 160 };
export const INLINE_AVATAR_SIZES = { small: 36, medium: 48, large: 64 };

export const AVATAR_CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
export const AVATAR_SIZE_MIN = 32;
export const AVATAR_SIZE_MAX = 480;
export const AVATAR_FONT_RATIO = 0.025; // px → rem for floating emoji (120px → 3rem)

let lastStageExpr = null;
let stageFadeTimer = null;
let scrollSyncRaf = 0;
let cachedUserAvatarFilename = '';
let cachedUserAvatarVersion = '';

export function bumpUserAvatarVersion(version = Date.now()) {
    cachedUserAvatarFilename = (state.profile?.avatarFilename || '').trim();
    cachedUserAvatarVersion = cachedUserAvatarFilename ? String(version || cachedUserAvatarFilename) : '';
}

export function getAvatarMode() {
    const mode = state.settings.avatarMode;
    if (AVATAR_MODES.includes(mode)) return mode;
    return state.settings.showAvatar === false ? 'off' : 'stage';
}

export function isAvatarPreset(size) {
    return Object.prototype.hasOwnProperty.call(AVATAR_PRESET_PX, size);
}

export function isAvatarCorner(pos) {
    return AVATAR_CORNERS.includes(pos);
}

export function avatarSizeToPx(size) {
    if (isAvatarPreset(size)) return AVATAR_PRESET_PX[size];
    const n = parseInt(size, 10);
    if (!Number.isFinite(n)) return AVATAR_PRESET_PX.medium;
    return Math.max(AVATAR_SIZE_MIN, Math.min(AVATAR_SIZE_MAX, n));
}

export function parseAvatarFreePos(pos) {
    if (typeof pos !== 'string') return null;
    const parts = pos.split(',');
    if (parts.length !== 2) return null;
    const x = parseFloat(parts[0]);
    const y = parseFloat(parts[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x: Math.max(0, Math.min(100, x)), y: Math.max(0, Math.min(100, y)) };
}

export function getUserAvatarUrl() {
    const filename = (state.profile?.avatarFilename || '').trim();
    if (!filename) {
        cachedUserAvatarFilename = '';
        cachedUserAvatarVersion = '';
        return null;
    }
    if (filename !== cachedUserAvatarFilename || !cachedUserAvatarVersion) {
        cachedUserAvatarFilename = filename;
        cachedUserAvatarVersion = String(state.profile?.updatedAt || filename);
    }
    return `${API.avatars.getUserAvatarUrl()}?v=${encodeURIComponent(cachedUserAvatarVersion)}`;
}

export function resolveUserDisplayName() {
    const localized = (state.profile?.localizedNames?.[getLocale()] || '').trim();
    if (localized) return localized;
    const preferred = (state.profile?.preferredName || '').trim();
    if (preferred) return preferred;
    const accountName = (state.user?.displayName || '').trim();
    if (accountName) return accountName;
    return t('common.you', {}, 'You');
}

/**
 * Resolve how a persona portrait should render for `expressionName`.
 * Priority: expression image > default avatar + mood badge > emoji.
 */
export function resolvePersonaPortrait(persona, expressionName = state.currentExpression) {
    if (!persona) {
        return {
            kind: 'emoji',
            src: null,
            moodEmoji: '🤖',
        };
    }
    const expressions = persona.expressions || {};
    const exprKey = expressionName || 'neutral';
    const currentExpr = expressions[exprKey] || expressions.neutral || CONFIG.defaultExpressions.neutral;
    const cacheBust = (persona.avatarVersion || persona.avatarFilename)
        ? `?v=${encodeURIComponent(persona.avatarVersion || persona.avatarFilename)}`
        : '';

    if (currentExpr && currentExpr.imageKey) {
        return {
            kind: 'image',
            src: `${API.avatars.getExpressionUrl(persona.id, exprKey)}${cacheBust}`,
            moodEmoji: currentExpr.emoji || '😊',
        };
    }

    if (persona.avatarFilename) {
        return {
            kind: 'avatar+badge',
            src: `${API.avatars.getUrl(persona.id)}${cacheBust}`,
            moodEmoji: (currentExpr && currentExpr.emoji) || '🤖',
        };
    }

    return {
        kind: 'emoji',
        src: null,
        moodEmoji: (currentExpr && currentExpr.emoji) || '🤖',
    };
}

export function applyAvatarSize(image, size) {
    if (!image) return;
    if (isAvatarPreset(size)) {
        image.className = `avatar-image size-${size}`;
        image.style.width = '';
        image.style.height = '';
        image.style.fontSize = '';
    } else {
        const px = avatarSizeToPx(size);
        image.className = 'avatar-image';
        image.style.width = `${px}px`;
        image.style.height = `${px}px`;
        image.style.fontSize = `${px * AVATAR_FONT_RATIO}rem`;
    }
}

function getFloatingBounds(chatArea, targetW, targetH) {
    const scroller = getChatScroller();
    const scrollbarW = scroller ? Math.max(0, scroller.offsetWidth - scroller.clientWidth) : 0;
    const MARGIN = 16;
    const minLeft = MARGIN;
    const maxLeft = Math.max(minLeft, chatArea.clientWidth - targetW - MARGIN - scrollbarW);
    const minTop = MARGIN;
    const maxTop = Math.max(minTop, chatArea.clientHeight - targetH - MARGIN);
    return { minLeft, maxLeft, minTop, maxTop };
}

// Only the corner classes are this function's to own — `hidden`, `generating`,
// `compact` and `dragging` are set elsewhere and must survive a reposition, so
// it edits the class list rather than reassigning className.
export function applyAvatarPosition(avatar, pos) {
    if (!avatar) return;
    const free = isAvatarCorner(pos) ? null : parseAvatarFreePos(pos);
    avatar.classList.remove(...AVATAR_CORNERS);
    if (!free) {
        const corner = isAvatarCorner(pos) ? pos : CONFIG.defaults.avatarPosition;
        avatar.classList.add(corner);
        avatar.style.left = '';
        avatar.style.top = '';
        avatar.style.right = '';
        avatar.style.bottom = '';
        return;
    }
    const chatArea = elements.chatArea || document.getElementById('chatArea');
    if (!chatArea) return;

    // Derive target frame dimensions rather than trusting mid-transition
    // offsetWidth/offsetHeight: `.avatar-image` transitions width/height over
    // 0.3s, so measuring before the transition finishes understates the final
    // card width and pushes a right-placed avatar out of bounds on desktop.
    const targetPx = avatarSizeToPx(state.settings.avatarSize);
    const isCompact = targetPx < 72;
    const targetW = Math.max(avatar.offsetWidth || 0, targetPx + 18);
    const targetH = Math.max(avatar.offsetHeight || 0, targetPx + (isCompact ? 18 : 44));
    const { minLeft, maxLeft, minTop, maxTop } = getFloatingBounds(chatArea, targetW, targetH);
    avatar.style.left = `${minLeft + (free.x / 100) * (maxLeft - minLeft)}px`;
    avatar.style.top = `${minTop + (free.y / 100) * (maxTop - minTop)}px`;
    avatar.style.right = 'auto';
    avatar.style.bottom = 'auto';
}

/**
 * Re-derive a freely-placed avatar's pixel position from the chat area's
 * CURRENT size.
 */
export function repositionFloatingAvatar() {
    const avatar = elements.floatingAvatar;
    if (!avatar || isAvatarCorner(state.settings.avatarPosition)) return;
    applyAvatarPosition(avatar, state.settings.avatarPosition);
}

export function syncAvatarSizeControls() {
    const size = state.settings.avatarSize;
    document.querySelectorAll('.size-preset-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.size === size);
    });
    const px = avatarSizeToPx(size);
    if (elements.avatarSizeSlider) elements.avatarSizeSlider.value = String(px);
    if (elements.avatarSizeValue) elements.avatarSizeValue.textContent = `${px}px`;
}

export function syncAvatarPositionControls() {
    const pos = state.settings.avatarPosition;
    document.querySelectorAll('.position-preset-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.position === pos);
    });
}

export function syncAvatarModeControls() {
    const mode = getAvatarMode();
    const stageSize = COMPACT_AVATAR_SIZES.includes(state.settings.stageAvatarSize)
        ? state.settings.stageAvatarSize
        : 'medium';
    const inlineSize = COMPACT_AVATAR_SIZES.includes(state.settings.inlineAvatarSize)
        ? state.settings.inlineAvatarSize
        : 'large';

    if (elements.avatarModeButtons) {
        elements.avatarModeButtons.querySelectorAll('[data-avatar-mode]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.avatarMode === mode);
        });
    }
    if (elements.stageAvatarSizeButtons) {
        elements.stageAvatarSizeButtons.querySelectorAll('[data-stage-size]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.stageSize === stageSize);
        });
    }
    if (elements.inlineAvatarSizeButtons) {
        elements.inlineAvatarSizeButtons.querySelectorAll('[data-inline-size]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.inlineSize === inlineSize);
        });
    }
    if (elements.avatarScrollSync) {
        elements.avatarScrollSync.checked = state.settings.avatarScrollSync !== false;
    }

    if (elements.stageAvatarSizeRow) elements.stageAvatarSizeRow.hidden = mode !== 'stage';
    if (elements.inlineAvatarSizeRow) elements.inlineAvatarSizeRow.hidden = mode !== 'inline';
    if (elements.floatingAvatarSizeRow) elements.floatingAvatarSizeRow.hidden = mode !== 'floating';
    if (elements.floatingAvatarPositionRow) elements.floatingAvatarPositionRow.hidden = mode !== 'floating';
    if (elements.avatarScrollSyncRow) {
        elements.avatarScrollSyncRow.hidden = mode !== 'stage' && mode !== 'floating';
    }
}

/**
 * Sync strict mode exclusivity attributes and visibility onto #chatArea,
 * #chatStageShell, #stageLeft/#stageRight, #floatingAvatar, and #avatarToggleBtn.
 */
export function syncAvatarDisplayState() {
    const mode = getAvatarMode();
    const inChat = (state.ui.mainView || {}).type === 'chat';
    const stageSize = COMPACT_AVATAR_SIZES.includes(state.settings.stageAvatarSize)
        ? state.settings.stageAvatarSize
        : 'medium';
    const inlineSize = COMPACT_AVATAR_SIZES.includes(state.settings.inlineAvatarSize)
        ? state.settings.inlineAvatarSize
        : 'large';
    const hasUserAvatar = Boolean(getUserAvatarUrl());

    const applyAttrs = (el) => {
        if (!el) return;
        el.dataset.inChat = String(inChat);
        el.dataset.avatarMode = mode;
        el.dataset.stageSize = stageSize;
        el.dataset.inlineSize = inlineSize;
        el.dataset.hasUserAvatar = String(hasUserAvatar);
    };
    applyAttrs(elements.chatArea);
    applyAttrs(elements.chatStageShell);

    if (elements.floatingAvatar) {
        elements.floatingAvatar.classList.toggle('hidden', !inChat || mode !== 'floating');
    }
    if (elements.stageLeft) {
        elements.stageLeft.hidden = !inChat || mode !== 'stage';
    }
    if (elements.stageRight) {
        elements.stageRight.hidden = !inChat || mode !== 'stage' || !hasUserAvatar;
    }
    if (elements.avatarToggleBtn) {
        elements.avatarToggleBtn.classList.toggle('active', mode !== 'off');
    }
}

export async function setAvatarMode(mode) {
    if (!AVATAR_MODES.includes(mode)) return;
    state.settings.avatarMode = mode;
    state.settings.showAvatar = mode !== 'off';
    syncAvatarModeControls();
    syncAvatarDisplayState();
    await updateFloatingAvatar();
    syncScrollExpression();
    autoSaveSettings();
}

export async function setStageAvatarSize(size) {
    if (!COMPACT_AVATAR_SIZES.includes(size)) return;
    state.settings.stageAvatarSize = size;
    syncAvatarModeControls();
    syncAvatarDisplayState();
    await updateFloatingAvatar();
    autoSaveSettings();
}

export async function setInlineAvatarSize(size) {
    if (!COMPACT_AVATAR_SIZES.includes(size)) return;
    state.settings.inlineAvatarSize = size;
    syncAvatarModeControls();
    syncAvatarDisplayState();
    autoSaveSettings();
}

export async function setAvatarScrollSync(enabled) {
    state.settings.avatarScrollSync = Boolean(enabled);
    syncAvatarModeControls();
    syncScrollExpression();
    autoSaveSettings();
}

export async function setAvatarSize(size) {
    state.settings.avatarSize = size;
    syncAvatarSizeControls();
    await updateFloatingAvatar();
    autoSaveSettings();
}

export async function setAvatarPosition(pos) {
    state.settings.avatarPosition = pos;
    syncAvatarPositionControls();
    await updateFloatingAvatar();
    autoSaveSettings();
}

export async function setShowAvatar(show) {
    const cur = getAvatarMode();
    const next = show ? (cur === 'off' ? 'stage' : cur) : 'off';
    await setAvatarMode(next);
}

// Drag the floating avatar (by its frame) to position it freely within the
// chat area. The result is stored as "x,y" % of available travel and saved.
export function setupAvatarDrag() {
    const avatar = elements.floatingAvatar;
    if (!avatar) return;
    const frame = avatar.querySelector('.avatar-frame');
    const chatArea = elements.chatArea || document.getElementById('chatArea');
    if (!frame || !chatArea) return;

    let dragging = false;
    let moved = false;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;

    frame.addEventListener('pointerdown', (e) => {
        if (getAvatarMode() !== 'floating') return;
        dragging = true;
        moved = false;
        const aRect = avatar.getBoundingClientRect();
        const cRect = chatArea.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        startLeft = aRect.left - cRect.left;
        startTop = aRect.top - cRect.top;
        avatar.classList.add('dragging');
        try { frame.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        e.preventDefault();
    });

    frame.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        moved = true;
        const { minLeft, maxLeft, minTop, maxTop } = getFloatingBounds(chatArea, avatar.offsetWidth, avatar.offsetHeight);
        const left = Math.max(minLeft, Math.min(maxLeft, startLeft + (e.clientX - startX)));
        const top = Math.max(minTop, Math.min(maxTop, startTop + (e.clientY - startY)));
        avatar.classList.remove('top-left', 'top-right', 'bottom-left', 'bottom-right');
        avatar.style.left = `${left}px`;
        avatar.style.top = `${top}px`;
        avatar.style.right = 'auto';
        avatar.style.bottom = 'auto';
    });

    const endDrag = (e) => {
        if (!dragging) return;
        dragging = false;
        avatar.classList.remove('dragging');
        try { frame.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        if (!moved) return;
        const cRect = chatArea.getBoundingClientRect();
        const aRect = avatar.getBoundingClientRect();
        const { minLeft, maxLeft, minTop, maxTop } = getFloatingBounds(chatArea, avatar.offsetWidth, avatar.offsetHeight);
        const travelX = Math.max(1, maxLeft - minLeft);
        const travelY = Math.max(1, maxTop - minTop);
        const xPct = Math.max(0, Math.min(100, ((aRect.left - cRect.left - minLeft) / travelX) * 100));
        const yPct = Math.max(0, Math.min(100, ((aRect.top - cRect.top - minTop) / travelY) * 100));
        state.settings.avatarPosition = `${xPct.toFixed(2)},${yPct.toFixed(2)}`;
        syncAvatarPositionControls();
        autoSaveSettings();
    };
    frame.addEventListener('pointerup', endDrag);
    frame.addEventListener('pointercancel', endDrag);

    const reclamp = () => {
        if (dragging) return;
        if (!isAvatarCorner(state.settings.avatarPosition)) {
            applyAvatarPosition(avatar, state.settings.avatarPosition);
        }
    };
    if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(reclamp);
        ro.observe(chatArea);
        ro.observe(avatar);
    } else {
        window.addEventListener('resize', reclamp);
    }
    if (elements.avatarImage) {
        elements.avatarImage.addEventListener('transitionend', (e) => {
            if (e.propertyName === 'width' || e.propertyName === 'height') {
                reclamp();
            }
        });
    }
}

function paintPortraitElements({ imgEl, emojiEl, badgeEl }, portrait) {
    if (!imgEl || !emojiEl || !badgeEl) return;
    if (portrait.kind === 'image') {
        emojiEl.style.display = 'none';
        imgEl.style.display = 'block';
        if (imgEl.getAttribute('src') !== portrait.src) imgEl.src = portrait.src;
        badgeEl.hidden = true;
    } else if (portrait.kind === 'avatar+badge') {
        emojiEl.style.display = 'none';
        imgEl.style.display = 'block';
        if (imgEl.getAttribute('src') !== portrait.src) imgEl.src = portrait.src;
        badgeEl.textContent = portrait.moodEmoji;
        badgeEl.hidden = false;
    } else {
        emojiEl.style.display = 'block';
        imgEl.style.display = 'none';
        emojiEl.textContent = portrait.moodEmoji;
        badgeEl.hidden = true;
    }
}

/**
 * Update the desktop Sticky Gutter Stage cards (left: persona, right: user).
 */
export function updateStageAvatars(overrideExpr = null) {
    const persona = getEffectiveChatPersona();
    const inChat = (state.ui.mainView || {}).type === 'chat';
    const archived = inChat && isArchivedConversation();
    const exprName = overrideExpr || state.currentExpression || 'neutral';
    const portrait = resolvePersonaPortrait(persona, exprName);

    if (elements.stagePersonaCard) {
        elements.stagePersonaCard.classList.toggle('generating', exprName === CONFIG.generatingExpression);
    }
    if (elements.stagePersonaPortraitInner && lastStageExpr !== null && lastStageExpr !== exprName) {
        elements.stagePersonaPortraitInner.classList.add('switching');
        clearTimeout(stageFadeTimer);
        stageFadeTimer = setTimeout(() => {
            elements.stagePersonaPortraitInner?.classList.remove('switching');
        }, 160);
    }
    lastStageExpr = exprName;

    paintPortraitElements(
        {
            imgEl: elements.stagePersonaImg,
            emojiEl: elements.stagePersonaEmoji,
            badgeEl: elements.stagePersonaMoodBadge,
        },
        portrait
    );
    if (elements.stagePersonaName) {
        elements.stagePersonaName.textContent = archived
            ? t('chat.formerPersona', {}, 'Former persona')
            : personaDisplayName(persona);
    }

    const userUrl = getUserAvatarUrl();
    if (elements.stageUserImg) {
        if (userUrl) {
            if (elements.stageUserImg.getAttribute('src') !== userUrl) {
                elements.stageUserImg.src = userUrl;
            }
        } else {
            elements.stageUserImg.removeAttribute('src');
        }
    }
    if (elements.stageUserName) {
        elements.stageUserName.textContent = resolveUserDisplayName();
    }
}

/**
 * Build a compact inline avatar box for a message gutter or header tuck.
 * Returns null for `role === 'user'` when no user profile photo is uploaded.
 */
export function createInlineAvatarEl(role, expressionName = 'neutral', { isHeader = false } = {}) {
    if (role === 'user') {
        const userUrl = getUserAvatarUrl();
        if (!userUrl) return null;
        const box = document.createElement('div');
        box.className = 'inline-avatar-box user-avatar-box';
        const img = document.createElement('img');
        img.className = 'avatar-img';
        img.src = userUrl;
        img.alt = '';
        box.appendChild(img);
        return box;
    }

    const persona = getEffectiveChatPersona();
    const portrait = resolvePersonaPortrait(persona, expressionName);
    const box = document.createElement('div');
    box.className = 'inline-avatar-box';
    if (expressionName === CONFIG.generatingExpression) {
        box.classList.add('generating');
    }

    if (portrait.kind === 'emoji') {
        const span = document.createElement('span');
        span.className = 'avatar-emoji';
        span.textContent = portrait.moodEmoji;
        box.appendChild(span);
    } else {
        const img = document.createElement('img');
        img.className = 'avatar-img';
        img.src = portrait.src;
        img.alt = isHeader ? '' : t('chat.avatarAlt', {}, 'Avatar');
        box.appendChild(img);

        if (portrait.kind === 'avatar+badge') {
            const badge = document.createElement('span');
            badge.className = 'avatar-mood-badge';
            badge.setAttribute('aria-hidden', 'true');
            badge.textContent = portrait.moodEmoji;
            box.appendChild(badge);
        }
    }
    return box;
}

/**
 * Refresh the user's profile picture across the sidebar rail footer, Stage
 * right card, and any rendered inline user message slots in the active thread.
 */
export function syncUserProfileAvatarUI() {
    const userUrl = getUserAvatarUrl();
    if (elements.railProfileAvatar && elements.railProfileDefaultIcon) {
        if (userUrl) {
            if (elements.railProfileAvatar.getAttribute('src') !== userUrl) {
                elements.railProfileAvatar.src = userUrl;
            }
            elements.railProfileAvatar.hidden = false;
            elements.railProfileDefaultIcon.setAttribute('hidden', '');
        } else {
            elements.railProfileAvatar.hidden = true;
            elements.railProfileAvatar.removeAttribute('src');
            elements.railProfileDefaultIcon.removeAttribute('hidden');
        }
    }

    syncAvatarDisplayState();
    updateStageAvatars();

    if (elements.messagesContainer) {
        elements.messagesContainer.querySelectorAll('.user-avatar-slot').forEach(slot => {
            const isHeader = slot.classList.contains('inline-avatar-header-slot');
            const el = createInlineAvatarEl('user', 'neutral', { isHeader });
            if (el) slot.replaceChildren(el);
            else slot.replaceChildren();
        });
    }
}

export async function updateFloatingAvatar(overrideExpr = null) {
    const avatar = elements.floatingAvatar;
    const image = elements.avatarImage;
    const persona = getEffectiveChatPersona();
    const inChat = (state.ui.mainView || {}).type === 'chat';
    const archived = inChat && isArchivedConversation();
    const exprName = overrideExpr || state.currentExpression || 'neutral';

    // Size and compact state BEFORE positioning so bounds calculation sees the
    // right compact/full card dimensions immediately.
    if (image) applyAvatarSize(image, state.settings.avatarSize);
    if (avatar) {
        avatar.classList.toggle('compact', avatarSizeToPx(state.settings.avatarSize) < 72);
        applyAvatarPosition(avatar, state.settings.avatarPosition);
        avatar.classList.toggle('generating', exprName === CONFIG.generatingExpression);
    }

    syncAvatarDisplayState();

    const portrait = resolvePersonaPortrait(persona, exprName);
    paintPortraitElements(
        {
            imgEl: elements.avatarImg,
            emojiEl: elements.avatarEmoji,
            badgeEl: elements.avatarMoodBadge,
        },
        portrait
    );

    if (elements.floatingAvatarName) {
        elements.floatingAvatarName.textContent = archived
            ? t('chat.formerPersona', {}, 'Former persona')
            : personaDisplayName(persona);
    }

    updateStageAvatars(exprName);
}

/**
 * Determine which assistant message is currently in view and sync Stage /
 * Floating portrait expressions when scroll-sync is enabled.
 */
export function syncScrollExpression() {
    const mode = getAvatarMode();
    const inChat = (state.ui.mainView || {}).type === 'chat';
    if (!inChat || (mode !== 'stage' && mode !== 'floating')) return;

    if (state.currentExpression === CONFIG.generatingExpression) {
        updateFloatingAvatar(CONFIG.generatingExpression);
        return;
    }

    const scroller = getChatScroller();
    if (state.settings.avatarScrollSync === false || !scroller || !elements.messagesContainer) {
        updateFloatingAvatar(state.currentExpression || 'neutral');
        return;
    }

    const rows = Array.from(elements.messagesContainer.querySelectorAll('.message.assistant[data-expression]'));
    if (rows.length === 0) {
        updateFloatingAvatar(state.currentExpression || 'neutral');
        return;
    }

    let chosen = rows[rows.length - 1];
    const nearBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 32;
    if (!nearBottom) {
        const scrollerRect = scroller.getBoundingClientRect();
        const focalY = scrollerRect.top + scrollerRect.height * 0.36;
        let bestDist = Infinity;
        for (const row of rows) {
            const r = row.getBoundingClientRect();
            if (r.bottom < scrollerRect.top + 12 || r.top > scrollerRect.bottom - 12) continue;
            const dist = (focalY >= r.top && focalY <= r.bottom)
                ? 0
                : Math.min(Math.abs(focalY - r.top), Math.abs(focalY - r.bottom));
            if (dist < bestDist) {
                bestDist = dist;
                chosen = row;
            }
        }
    }

    const expr = chosen.dataset.expression || state.currentExpression || 'neutral';
    updateFloatingAvatar(expr);
}

export function setupAvatarScrollSync() {
    const scroller = getChatScroller();
    if (!scroller) return;
    scroller.addEventListener('scroll', () => {
        if (scrollSyncRaf) return;
        scrollSyncRaf = requestAnimationFrame(() => {
            scrollSyncRaf = 0;
            syncScrollExpression();
        });
    }, { passive: true });
}
