/**
 * Live tool-run progress disclosure (UIP-10 — A+C Hybrid).
 *
 * Quiet, borderless inline `<details class="tool-run">` disclosure with a
 * delicate left hairline when expanded:
 * - While running: stays open with an active spinner, current step label,
 *   and step counter, updating rows IN PLACE (never rebuilding `<details>`)
 *   so there is zero flicker and user toggle state is respected.
 * - When finished (or on reload): auto-collapses into a crisp summary —
 *   exact action label for a single step (`Read notes.md`, `Searched "…"`),
 *   or icon-prefixed category counts for multi-step chains (`2 searches ·
 *   3 file ops · Scratchpad`), keeping even long chains compact on desktop
 *   and 390px phone widths.
 */

import { escapeHtml } from '../util/format.js';
import { t, tp } from '../i18n.js';

const ICONS = {
    search: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
    fetch: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/></svg>',
    image: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>',
    files: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>',
    scratchpad: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>',
    memory: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
    chats: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M12 7v4l2.5 1.5"/></svg>',
    study: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>',
    other: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
    check: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>',
    err: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
    chevRight: '<svg class="tool-run-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>',
};

function formatCompactBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}

function formatUrlTarget(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
    try {
        const u = new URL(rawUrl.trim());
        const host = u.hostname.replace(/^www\./i, '');
        const path = u.pathname && u.pathname !== '/' ? u.pathname : '';
        const full = `${host}${path}`;
        return full.length > 42 ? `${full.slice(0, 41)}…` : full;
    } catch {
        const cleaned = rawUrl.trim();
        return cleaned.length > 42 ? `${cleaned.slice(0, 41)}…` : cleaned;
    }
}

/**
 * Pure descriptor for a single tool event / attachment entry.
 * Accepts both raw streaming tool events and persisted `tool_event`/`created_file` attachments.
 * @param {Object} step
 * @returns {{ category: string, activeVerb: string, doneVerb: string, target: string, mono: boolean, meta: string, ok: boolean, running: boolean }}
 */
export function describeToolStep(step) {
    const s = step || {};
    const tool = s.tool || t('tools.genericTool', {}, 'tool');
    const running = s.status === 'running';
    const ok = running ? true : s.ok !== false;
    const filename = s.fileName || s.filename || '';
    const query = typeof s.query === 'string' ? s.query.trim() : '';
    const pageUrl = typeof s.pageUrl === 'string' && s.pageUrl.trim()
        ? s.pageUrl.trim()
        : (tool === 'fetch_url' && typeof s.url === 'string' ? s.url.trim() : '');

    let category = 'other';
    let activeVerb = t('tools.progress.verbRunning', {}, 'Running');
    let doneVerb = t('tools.progress.verbRan', {}, 'Ran');
    let target = tool;
    let mono = true;

    if (tool === 'web_search') {
        category = 'search';
        activeVerb = t('tools.progress.searching', {}, 'Searching');
        doneVerb = t('tools.progress.searched', {}, 'Searched');
        target = query ? `"${query}"` : t('tools.progress.webTarget', {}, 'the web');
        mono = false;
    } else if (tool === 'fetch_url') {
        category = 'fetch';
        activeVerb = t('tools.progress.fetching', {}, 'Fetching');
        doneVerb = t('tools.progress.fetched', {}, 'Fetched');
        target = formatUrlTarget(pageUrl) || t('tools.progress.pageTarget', {}, 'page');
        mono = false;
    } else if (tool === 'generate_image') {
        category = 'image';
        activeVerb = t('tools.progress.generating', {}, 'Generating');
        doneVerb = t('tools.progress.generated', {}, 'Generated');
        target = filename || t('tools.progress.imageTarget', {}, 'image');
        mono = Boolean(filename);
    } else if (tool === 'read_file') {
        category = 'files';
        activeVerb = t('tools.progress.reading', {}, 'Reading');
        doneVerb = t('tools.progress.read', {}, 'Read');
        target = filename || t('tools.fileFallback', {}, 'a file');
        mono = Boolean(filename);
    } else if (tool === 'list_files') {
        category = 'files';
        activeVerb = t('tools.progress.listing', {}, 'Listing');
        doneVerb = t('tools.progress.listed', {}, 'Listed');
        target = t('tools.progress.filesTarget', {}, 'files');
        mono = false;
    } else if (tool === 'create_file') {
        category = 'files';
        activeVerb = t('tools.progress.creating', {}, 'Creating');
        doneVerb = t('tools.progress.created', {}, 'Created');
        target = filename || t('tools.fileFallback', {}, 'a file');
        mono = Boolean(filename);
    } else if (tool === 'edit_file') {
        category = 'files';
        activeVerb = t('tools.progress.editing', {}, 'Editing');
        doneVerb = t('tools.progress.edited', {}, 'Edited');
        target = filename || t('tools.fileFallback', {}, 'a file');
        mono = Boolean(filename);
    } else if (tool === 'move_file') {
        category = 'files';
        activeVerb = t('tools.progress.moving', {}, 'Moving');
        doneVerb = t('tools.progress.moved', {}, 'Moved');
        target = filename
            ? (s.destination ? `${filename} → ${s.destination}` : filename)
            : t('tools.fileFallback', {}, 'a file');
        mono = Boolean(filename);
    } else if (tool === 'write_scratchpad') {
        category = 'scratchpad';
        activeVerb = t('tools.progress.updating', {}, 'Updating');
        doneVerb = t('tools.progress.updated', {}, 'Updated');
        target = t('tools.progress.scratchpadTarget', {}, 'scratchpad');
        mono = false;
    } else if (tool === 'edit_scratchpad') {
        category = 'scratchpad';
        activeVerb = t('tools.progress.editing', {}, 'Editing');
        doneVerb = t('tools.progress.edited', {}, 'Edited');
        target = t('tools.progress.scratchpadTarget', {}, 'scratchpad');
        mono = false;
    } else if (tool === 'read_memories') {
        category = 'memory';
        activeVerb = t('tools.progress.reading', {}, 'Reading');
        doneVerb = t('tools.progress.read', {}, 'Read');
        const memTarget = typeof s.memoryTarget === 'string' ? s.memoryTarget.trim() : '';
        target = memTarget || t('tools.progress.memoriesTarget', {}, 'memories');
        mono = false;
    } else if (tool === 'search_memories') {
        category = 'memory';
        activeVerb = t('tools.progress.searching', {}, 'Searching');
        doneVerb = t('tools.progress.searched', {}, 'Searched');
        target = query
            ? t('tools.progress.memoriesQueryTarget', { query }, `memories for "${query}"`)
            : t('tools.progress.memoriesTarget', {}, 'memories');
        mono = false;
    } else if (tool === 'save_memory') {
        category = 'memory';
        const action = typeof s.memoryAction === 'string' ? s.memoryAction.toLowerCase() : 'create';
        if (action === 'delete') {
            activeVerb = t('tools.progress.removingMemory', {}, 'Removing memory');
            doneVerb = t('tools.progress.removedMemory', {}, 'Removed memory');
        } else if (action === 'update') {
            activeVerb = t('tools.progress.updatingMemory', {}, 'Updating memory');
            doneVerb = t('tools.progress.updatedMemory', {}, 'Updated memory');
        } else {
            activeVerb = t('tools.progress.savingMemory', {}, 'Saving memory');
            doneVerb = t('tools.progress.savedMemory', {}, 'Saved memory');
        }
        const title = typeof s.topicTitle === 'string' ? s.topicTitle.trim() : '';
        target = title ? `"${title}"` : t('tools.progress.memoryTarget', {}, 'a memory');
        mono = false;
    } else if (tool === 'recent_chats') {
        category = 'chats';
        activeVerb = t('tools.progress.checking', {}, 'Checking');
        doneVerb = t('tools.progress.checked', {}, 'Checked');
        target = t('tools.progress.recentChatsTarget', {}, 'recent chats');
        mono = false;
    } else if (tool === 'search_chats') {
        category = 'chats';
        activeVerb = t('tools.progress.searching', {}, 'Searching');
        doneVerb = t('tools.progress.searched', {}, 'Searched');
        target = query
            ? t('tools.progress.pastChatsQueryTarget', { query }, `past chats for "${query}"`)
            : t('tools.progress.pastChatsTarget', {}, 'past chats');
        mono = false;
    } else if (tool === 'read_chat') {
        category = 'chats';
        activeVerb = t('tools.progress.reading', {}, 'Reading');
        doneVerb = t('tools.progress.read', {}, 'Read');
        const chatTitle = typeof s.chatTitle === 'string' ? s.chatTitle.trim() : '';
        target = chatTitle ? `"${chatTitle}"` : t('tools.progress.pastChatFallbackTarget', {}, 'past chat');
        mono = false;
    } else if (tool === 'browse_solier') {
        category = 'study';
        activeVerb = t('tools.progress.browsing', {}, 'Browsing');
        doneVerb = t('tools.progress.browsed', {}, 'Browsed');
        const browsePath = typeof s.browsePath === 'string' ? s.browsePath.trim() : '';
        target = browsePath || t('tools.progress.studyTarget', {}, 'study');
        mono = Boolean(browsePath);
    }

    let meta = '';
    if (running) {
        meta = t('tools.progress.runningEllipsis', {}, 'running…');
    } else if (!ok) {
        meta = t('tools.progress.failed', {}, 'failed');
    } else if (typeof s.meta === 'string' && s.meta.trim()) {
        const rawMeta = s.meta.trim();
        meta = rawMeta === 'locked'
            ? t('tools.progress.lockedMeta', {}, 'locked')
            : rawMeta;
    } else if (Number.isInteger(s.resultCount) && s.resultCount > 0) {
        meta = tp('tools.progress.sources', s.resultCount, {}, { one: '{count} source', other: '{count} sources' });
    } else if (Number.isFinite(s.sizeBytes) && s.sizeBytes > 0) {
        meta = formatCompactBytes(s.sizeBytes);
    }

    return { category, activeVerb, doneVerb, target, mono, meta, ok, running };
}

/**
 * Compute the A+C Hybrid summary state for a group of tool steps.
 * @param {Array<Object>} steps
 * @returns {{ mode: 'running'|'single'|'categories'|'empty', activeIndex?: number, total?: number, activeStep?: Object, step?: Object, chips?: Array<{ category: string, label: string }>, failedCount?: number }}
 */
export function summarizeToolRun(steps) {
    if (!Array.isArray(steps) || steps.length === 0) {
        return { mode: 'empty' };
    }

    const described = steps.map(describeToolStep);
    const activeIndex = described.findIndex((d) => d.running);
    if (activeIndex !== -1) {
        return {
            mode: 'running',
            activeIndex,
            total: described.length,
            activeStep: described[activeIndex],
        };
    }

    if (described.length === 1) {
        return {
            mode: 'single',
            step: described[0],
            failedCount: described[0].ok ? 0 : 1,
        };
    }

    const counts = { search: 0, fetch: 0, image: 0, files: 0, scratchpad: 0, memory: 0, chats: 0, study: 0, other: 0 };
    let failedCount = 0;
    for (const d of described) {
        counts[d.category] = (counts[d.category] || 0) + 1;
        if (!d.ok) failedCount++;
    }

    const chips = [];
    if (counts.search > 0) {
        chips.push({ category: 'search', label: tp('tools.progress.chipSearch', counts.search, {}, { one: '{count} search', other: '{count} searches' }) });
    }
    if (counts.fetch > 0) {
        chips.push({ category: 'fetch', label: tp('tools.progress.chipFetch', counts.fetch, {}, { one: '{count} page', other: '{count} pages' }) });
    }
    if (counts.image > 0) {
        chips.push({ category: 'image', label: tp('tools.progress.chipImage', counts.image, {}, { one: '{count} image', other: '{count} images' }) });
    }
    if (counts.files > 0) {
        chips.push({ category: 'files', label: tp('tools.progress.chipFiles', counts.files, {}, { one: '{count} file action', other: '{count} file actions' }) });
    }
    if (counts.scratchpad > 0) {
        chips.push({ category: 'scratchpad', label: tp('tools.progress.chipScratchpad', counts.scratchpad, {}, { one: 'Scratchpad', other: 'Scratchpad ({count})' }) });
    }
    if (counts.memory > 0) {
        chips.push({ category: 'memory', label: tp('tools.progress.chipMemory', counts.memory, {}, { one: '{count} memory action', other: '{count} memory actions' }) });
    }
    if (counts.chats > 0) {
        chips.push({ category: 'chats', label: tp('tools.progress.chipChats', counts.chats, {}, { one: '{count} chat lookup', other: '{count} chat lookups' }) });
    }
    if (counts.study > 0) {
        chips.push({ category: 'study', label: tp('tools.progress.chipStudy', counts.study, {}, { one: '{count} study lookup', other: '{count} study lookups' }) });
    }
    if (counts.other > 0) {
        chips.push({ category: 'other', label: tp('tools.progress.chipOther', counts.other, {}, { one: '{count} tool', other: '{count} tools' }) });
    }

    return { mode: 'categories', chips, failedCount };
}

function renderSummaryHTML(summary) {
    if (summary.mode === 'running') {
        const s = summary.activeStep;
        const countBadge = summary.total > 1
            ? `<span class="tool-run-live-count">${summary.activeIndex + 1}/${summary.total}</span>`
            : '';
        const label = t(
            'tools.progress.summaryRunning',
            { verb: s.activeVerb, target: s.target },
            `${s.activeVerb} ${s.target}…`
        );
        return `<span class="tool-run-spinner" aria-hidden="true"></span>`
            + `<span class="tool-run-live-label">${escapeHtml(label)}</span>`
            + countBadge;
    }

    if (summary.mode === 'single') {
        const s = summary.step;
        const icon = ICONS[s.category] || ICONS.other;
        const failChip = !s.ok
            ? `<span class="tool-run-cat-sep" aria-hidden="true">·</span><span class="tool-run-cat-chip is-error">${escapeHtml(t('tools.progress.failed', {}, 'failed'))}</span>`
            : '';
        const label = t(
            'tools.progress.summaryDone',
            { verb: s.doneVerb, target: s.target },
            `${s.doneVerb} ${s.target}`
        );
        return `${ICONS.chevRight}<span class="tool-run-cat-chip">${icon}<span>${escapeHtml(label)}</span></span>${failChip}`;
    }

    if (summary.mode === 'categories') {
        const parts = summary.chips.map((c) => {
            const icon = ICONS[c.category] || ICONS.other;
            return `<span class="tool-run-cat-chip">${icon}<span>${escapeHtml(c.label)}</span></span>`;
        });
        if (summary.failedCount > 0) {
            const failedLabel = t(
                'tools.progress.failedCount',
                { count: summary.failedCount },
                `${summary.failedCount} failed`
            );
            parts.push(`<span class="tool-run-cat-chip is-error">${escapeHtml(failedLabel)}</span>`);
        }
        return ICONS.chevRight + parts.join('<span class="tool-run-cat-sep" aria-hidden="true">·</span>');
    }

    return '';
}

function fillStepRow(rowEl, step) {
    const d = describeToolStep(step);
    const statusKey = d.running ? 'running' : (d.ok ? 'ok' : 'err');
    const nextSignature = `${statusKey}|${d.activeVerb}|${d.doneVerb}|${d.target}|${d.meta}`;
    if (rowEl.dataset.sig === nextSignature) return;
    rowEl.dataset.sig = nextSignature;

    const iconHTML = d.running
        ? '<span class="tool-run-spinner" aria-hidden="true"></span>'
        : `<span class="tool-run-icon ${d.ok ? 'ok' : 'err'}">${d.ok ? ICONS.check : ICONS.err}</span>`;
    const verb = d.running ? d.activeVerb : d.doneVerb;
    const metaHTML = d.meta
        ? `<span class="tool-run-meta${!d.ok && !d.running ? ' err' : ''}">${escapeHtml(d.meta)}</span>`
        : '';

    rowEl.className = `tool-run-row${d.running ? ' is-running' : ''}${!d.ok && !d.running ? ' is-error' : ''}`;
    rowEl.innerHTML = `${iconHTML}`
        + `<span class="tool-run-verb">${escapeHtml(verb)}</span>`
        + `<span class="tool-run-target${d.mono ? ' mono' : ''}" title="${escapeHtml(d.target)}">${escapeHtml(d.target)}</span>`
        + metaHTML;
}

/**
 * Update an existing `<details class="tool-run">` element IN PLACE so live
 * progress never flickers, never loses scroll position, and preserves the
 * user's manual open/closed toggle state.
 * @param {HTMLDetailsElement} detailsEl
 * @param {Array<Object>} steps
 */
export function updateToolRunDisclosure(detailsEl, steps) {
    if (!detailsEl) return;
    const summaryEl = detailsEl.querySelector(':scope > .tool-run-summary');
    const bodyEl = detailsEl.querySelector(':scope > .tool-run-body');
    if (!summaryEl || !bodyEl) return;

    const summary = summarizeToolRun(steps);
    detailsEl.classList.toggle('is-running', summary.mode === 'running');
    summaryEl.innerHTML = renderSummaryHTML(summary);

    // Reconcile step rows in place by index (append new rows, update existing ones).
    const existingRows = bodyEl.querySelectorAll(':scope > .tool-run-row');
    steps.forEach((step, idx) => {
        let row = existingRows[idx];
        if (!row) {
            row = document.createElement('div');
            row.className = 'tool-run-row';
            bodyEl.appendChild(row);
        }
        fillStepRow(row, step);
    });
    for (let i = existingRows.length - 1; i >= steps.length; i--) {
        existingRows[i].remove();
    }
}

/**
 * Create a new `<details class="tool-run">` disclosure for a cluster of tool steps.
 * @param {Array<Object>} steps
 * @param {{ open?: boolean }} [opts]
 * @returns {HTMLDetailsElement}
 */
export function buildToolRunDisclosure(steps, { open = false } = {}) {
    const details = document.createElement('details');
    details.className = 'tool-run';
    if (open) details.open = true;

    const summary = document.createElement('summary');
    summary.className = 'tool-run-summary';
    summary.addEventListener('click', () => {
        details.dataset.userToggled = '1';
    });
    details.appendChild(summary);

    const body = document.createElement('div');
    body.className = 'tool-run-body';
    details.appendChild(body);

    updateToolRunDisclosure(details, steps);
    return details;
}
