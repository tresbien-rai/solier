/**
 * Accessible hint tooltips & toggletips (`popover="hint"` + `interestfor`).
 *
 * Implements the declarative HTML tooltip pattern:
 * - Wires `role="tooltip"` and `aria-expanded` / `aria-describedby` / `aria-labelledby`
 *   upfront on every `[interestfor]` trigger whose target has `popover="hint"`.
 * - Keeps `aria-expanded` synced from the popover's `toggle` event (capture phase).
 * - Switches toggletips from `popover="hint"` to `popover="auto"` in `beforetoggle`
 *   on browsers where `hint` falls back to `manual`.
 * - Conditionally loads `@oddbird/popover-polyfill` and `interestfor` polyfills ONLY
 *   when native browser support is missing, with a lightweight WCAG 1.4.13 hover/focus
 *   fallback if the `interestfor` polyfill cannot load (e.g. offline).
 */

const ownedExpandedTriggers = new WeakSet();
const fallbackWiredTriggers = new WeakSet();

let listenersInstalled = false;
let polyfillsChecked = false;
let interestPolyfillReady = false;

function normalizeText(str) {
    return (str || '').replace(/\s+/g, ' ').trim();
}

function textWithImgAlt(el) {
    let out = '';
    for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) {
            out += node.textContent || '';
        } else if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.tagName === 'IMG') {
                out += node.getAttribute('alt') || '';
            } else {
                out += textWithImgAlt(node);
            }
        }
    }
    return out;
}

function getAccessibleName(trigger) {
    const labelledBy = trigger.getAttribute('aria-labelledby');
    if (labelledBy) {
        const parts = labelledBy
            .trim()
            .split(/\s+/)
            .map((id) => {
                const ref = document.getElementById(id);
                return ref ? textWithImgAlt(ref) : '';
            })
            .filter(Boolean);
        if (parts.length > 0) return normalizeText(parts.join(' '));
    }
    const ariaLabel = trigger.getAttribute('aria-label');
    if (ariaLabel !== null) return normalizeText(ariaLabel);
    const content = normalizeText(textWithImgAlt(trigger));
    if (content) return content;
    return normalizeText(trigger.getAttribute('title'));
}

function isPopoverOpen(el) {
    if (!el || typeof el.matches !== 'function') return false;
    try {
        return el.matches(':popover-open');
    } catch {
        return el.classList.contains(':popover-open');
    }
}

function openHintPopover(target, trigger) {
    if (!target || typeof target.showPopover !== 'function') return;
    if (isPopoverOpen(target)) return;
    try {
        target.showPopover({ source: trigger });
    } catch {
        try {
            target.showPopover();
        } catch {
            // Ignore if detached or unsupported
        }
    }
}

function closeHintPopover(target) {
    if (!target || typeof target.hidePopover !== 'function') return;
    if (!isPopoverOpen(target)) return;
    try {
        target.hidePopover();
    } catch {
        // Ignore if already closed
    }
}

function wireFallbackInterest(trigger, target) {
    if (fallbackWiredTriggers.has(trigger)) return;
    fallbackWiredTriggers.add(trigger);

    let showTimer = null;
    let hideTimer = null;

    const cancelShow = () => {
        if (showTimer) {
            clearTimeout(showTimer);
            showTimer = null;
        }
    };
    const cancelHide = () => {
        if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
        }
    };
    const scheduleShow = (delay) => {
        if (interestPolyfillReady) return;
        cancelHide();
        if (isPopoverOpen(target)) return;
        cancelShow();
        showTimer = setTimeout(() => {
            showTimer = null;
            openHintPopover(target, trigger);
        }, delay);
    };
    const scheduleHide = () => {
        if (interestPolyfillReady) return;
        cancelShow();
        cancelHide();
        hideTimer = setTimeout(() => {
            hideTimer = null;
            closeHintPopover(target);
        }, 120);
    };

    trigger.addEventListener('mouseenter', () => {
        // Instant open if another hint popover is already open nearby.
        let anyOpen = false;
        try {
            anyOpen = Boolean(document.querySelector('.hint-tooltip:popover-open'));
        } catch {
            anyOpen = false;
        }
        scheduleShow(anyOpen ? 0 : 150);
    });
    trigger.addEventListener('mouseleave', scheduleHide);
    trigger.addEventListener('focus', () => scheduleShow(150));
    trigger.addEventListener('blur', scheduleHide);

    // WCAG 1.4.13 Hoverable: pointer can move onto the tooltip without closing it.
    target.addEventListener('mouseenter', cancelHide);
    target.addEventListener('mouseleave', scheduleHide);
}

function installGlobalListeners() {
    if (listenersInstalled) return;
    listenersInstalled = true;

    // Keep `aria-expanded` synced from the popover's `toggle` event (capture phase,
    // because `toggle` does not bubble).
    document.addEventListener('toggle', (e) => {
        const target = e.target;
        if (!(target instanceof HTMLElement) || !target.id) return;
        const expanded = String(e.newState === 'open');
        const triggers = document.querySelectorAll(`[interestfor="${CSS.escape(target.id)}"]`);
        for (const trigger of triggers) {
            if (ownedExpandedTriggers.has(trigger)) {
                trigger.setAttribute('aria-expanded', expanded);
            }
        }
    }, true);

    // On browsers where `popover="hint"` falls back to `"manual"`, switch toggletips
    // to `popover="auto"` in `beforetoggle` so light-dismiss and Escape work reliably.
    if (Object.hasOwn(HTMLElement.prototype, 'popover')) {
        const probe = document.createElement('div');
        probe.popover = 'hint';
        if (probe.popover !== 'hint') {
            document.addEventListener('beforetoggle', ({ target, newState }) => {
                if (!(target instanceof HTMLElement) || !target.id) return;
                const isToggletip = target.getAttribute('popover') === 'hint'
                    && Boolean(document.querySelector(`[popovertarget="${CSS.escape(target.id)}"]`));
                if (newState === 'open' && isToggletip) {
                    target.popover = 'auto';
                }
            }, true);
        }
    }
}

function ensurePolyfills() {
    if (polyfillsChecked) return;
    polyfillsChecked = true;

    // MANDATORY: Feature-detect `popover` on HTMLElement.prototype before polyfilling.
    if (!Object.hasOwn(HTMLElement.prototype, 'popover')) {
        import('https://unpkg.com/@oddbird/popover-polyfill@latest/dist/popover.min.js').catch(() => {
            // Offline or blocked; native attributes remain in place.
        });
    }

    // MANDATORY: Feature-detect `interestForElement` on HTMLButtonElement.prototype.
    if ('interestForElement' in HTMLButtonElement.prototype) {
        interestPolyfillReady = true;
    } else {
        import('https://unpkg.com/interestfor@latest')
            .then(() => {
                interestPolyfillReady = true;
            })
            .catch(() => {
                // Fallback hover/focus listeners already attached by wireHintTooltips handle it.
            });
    }
}

/**
 * Wire accessible ARIA attributes and fallback hover/focus behavior for all
 * `[interestfor]` triggers targeting `popover="hint"` inside `root`.
 * Safe to call repeatedly after dynamic DOM renders.
 * @param {ParentNode} [root=document]
 */
export function wireHintTooltips(root = document) {
    installGlobalListeners();

    const triggers = root.querySelectorAll('[interestfor]');
    for (const trigger of triggers) {
        const targetId = trigger.getAttribute('interestfor');
        if (!targetId) continue;
        const target = document.getElementById(targetId);
        if (!target) continue;

        const popAttr = target.getAttribute('popover');
        if (popAttr !== 'hint' && target.dataset.hintTooltip !== 'true') continue;
        target.dataset.hintTooltip = 'true';

        const hintText = normalizeText(textWithImgAlt(target));
        const triggerName = getAccessibleName(trigger);

        if (hintText && hintText !== triggerName) {
            if (!target.hasAttribute('role')) {
                target.setAttribute('role', 'tooltip');
            }

            if (!triggerName) {
                if (!trigger.hasAttribute('aria-labelledby')) {
                    trigger.setAttribute('aria-labelledby', targetId);
                }
            } else {
                const opensOnActivate = trigger.getAttribute('popovertarget') === targetId
                    || trigger.getAttribute('commandfor') === targetId;
                if (opensOnActivate) {
                    if (!trigger.hasAttribute('aria-expanded')) {
                        trigger.setAttribute('aria-expanded', String(isPopoverOpen(target)));
                        ownedExpandedTriggers.add(trigger);
                    }
                } else if (!trigger.hasAttribute('aria-describedby')) {
                    trigger.setAttribute('aria-describedby', targetId);
                }
            }
        }

        if (!('interestForElement' in HTMLButtonElement.prototype)) {
            wireFallbackInterest(trigger, target);
        }
    }

    ensurePolyfills();
}
