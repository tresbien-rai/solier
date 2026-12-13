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

const ICONS = {
    search: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
    fetch: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/></svg>',
    image: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>',
    files: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>',
    scratchpad: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>',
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
    const tool = s.tool || 'tool';
    const running = s.status === 'running';
    const ok = running ? true : s.ok !== false;
    const filename = s.fileName || s.filename || '';
    const query = typeof s.query === 'string' ? s.query.trim() : '';
    const pageUrl = typeof s.pageUrl === 'string' && s.pageUrl.trim()
        ? s.pageUrl.trim()
        : (tool === 'fetch_url' && typeof s.url === 'string' ? s.url.trim() : '');

    let category = 'other';
    let activeVerb = 'Running';
    let doneVerb = 'Ran';
    let target = tool;
    let mono = true;

    if (tool === 'web_search') {
        category = 'search';
        activeVerb = 'Searching';
        doneVerb = 'Searched';
        target = query ? `"${query}"` : 'the web';
        mono = false;
    } else if (tool === 'fetch_url') {
        category = 'fetch';
        activeVerb = 'Fetching';
        doneVerb = 'Fetched';
        target = formatUrlTarget(pageUrl) || 'page';
        mono = false;
    } else if (tool === 'generate_image') {
        category = 'image';
        activeVerb = 'Generating';
        doneVerb = 'Generated';
        target = filename || 'image';
        mono = Boolean(filename);
    } else if (tool === 'read_file') {
        category = 'files';
        activeVerb = 'Reading';
        doneVerb = 'Read';
        target = filename || 'a file';
        mono = Boolean(filename);
    } else if (tool === 'list_files') {
        category = 'files';
        activeVerb = 'Listing';
        doneVerb = 'Listed';
        target = 'files';
        mono = false;
    } else if (tool === 'create_file') {
        category = 'files';
        activeVerb = 'Creating';
        doneVerb = 'Created';
        target = filename || 'a file';
        mono = Boolean(filename);
    } else if (tool === 'edit_file') {
        category = 'files';
        activeVerb = 'Editing';
        doneVerb = 'Edited';
        target = filename || 'a file';
        mono = Boolean(filename);
    } else if (tool === 'move_file') {
        category = 'files';
        activeVerb = 'Moving';
        doneVerb = 'Moved';
        target = filename
            ? (s.destination ? `${filename} → ${s.destination}` : filename)
            : 'a file';
        mono = Boolean(filename);
    } else if (tool === 'write_scratchpad') {
        category = 'scratchpad';
        activeVerb = 'Updating';
        doneVerb = 'Updated';
        target = 'scratchpad';
        mono = false;
    } else if (tool === 'edit_scratchpad') {
        category = 'scratchpad';
        activeVerb = 'Editing';
        doneVerb = 'Edited';
        target = 'scratchpad';
        mono = false;
    }

    let meta = '';
    if (running) {
        meta = 'running…';
    } else if (!ok) {
        meta = 'failed';
    } else if (typeof s.meta === 'string' && s.meta.trim()) {
        meta = s.meta.trim();
    } else if (Number.isInteger(s.resultCount) && s.resultCount > 0) {
        meta = `${s.resultCount} ${s.resultCount === 1 ? 'source' : 'sources'}`;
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

    const counts = { search: 0, fetch: 0, image: 0, files: 0, scratchpad: 0, other: 0 };
    let failedCount = 0;
    for (const d of described) {
        counts[d.category] = (counts[d.category] || 0) + 1;
        if (!d.ok) failedCount++;
    }

    const chips = [];
    if (counts.search > 0) {
        chips.push({ category: 'search', label: counts.search === 1 ? '1 search' : `${counts.search} searches` });
    }
    if (counts.fetch > 0) {
        chips.push({ category: 'fetch', label: counts.fetch === 1 ? '1 page' : `${counts.fetch} pages` });
    }
    if (counts.image > 0) {
        chips.push({ category: 'image', label: counts.image === 1 ? '1 image' : `${counts.image} images` });
    }
    if (counts.files > 0) {
        chips.push({ category: 'files', label: counts.files === 1 ? '1 file action' : `${counts.files} file actions` });
    }
    if (counts.scratchpad > 0) {
        chips.push({ category: 'scratchpad', label: counts.scratchpad === 1 ? 'Scratchpad' : `Scratchpad (${counts.scratchpad})` });
    }
    if (counts.other > 0) {
        chips.push({ category: 'other', label: counts.other === 1 ? '1 tool' : `${counts.other} tools` });
    }

    return { mode: 'categories', chips, failedCount };
}

function renderSummaryHTML(summary) {
    if (summary.mode === 'running') {
        const s = summary.activeStep;
        const countBadge = summary.total > 1
            ? `<span class="tool-run-live-count">${summary.activeIndex + 1}/${summary.total}</span>`
            : '';
        return `<span class="tool-run-spinner" aria-hidden="true"></span>`
            + `<span class="tool-run-live-label">${escapeHtml(s.activeVerb)} ${escapeHtml(s.target)}…</span>`
            + countBadge;
    }

    if (summary.mode === 'single') {
        const s = summary.step;
        const icon = ICONS[s.category] || ICONS.other;
        const failChip = !s.ok
            ? `<span class="tool-run-cat-sep" aria-hidden="true">·</span><span class="tool-run-cat-chip is-error">failed</span>`
            : '';
        return `${ICONS.chevRight}<span class="tool-run-cat-chip">${icon}<span>${escapeHtml(s.doneVerb)} ${escapeHtml(s.target)}</span></span>${failChip}`;
    }

    if (summary.mode === 'categories') {
        const parts = summary.chips.map((c) => {
            const icon = ICONS[c.category] || ICONS.other;
            return `<span class="tool-run-cat-chip">${icon}<span>${escapeHtml(c.label)}</span></span>`;
        });
        if (summary.failedCount > 0) {
            parts.push(`<span class="tool-run-cat-chip is-error">${summary.failedCount} failed</span>`);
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
