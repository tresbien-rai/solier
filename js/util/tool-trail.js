/**
 * The tool trail (TT-02, docs/design/TOOL_TRAIL_DESIGN.md).
 *
 * History keeps only each reply's final text, so on a later turn the model
 * sees its own "Created notes.md…" with nothing behind it, and current Claude
 * models conclude they made the result up. The trail is one line at the start
 * of each past assistant message naming the tools that reply ran — names,
 * targets and failures, never results — built from the tool attachments the
 * message already has saved.
 *
 * Pure functions of their arguments. A past message's trail depends only on
 * its saved attachments, so it renders byte-identical on every later request
 * and the cached history prefix survives (PROMPT_CACHING_DESIGN.md).
 */

export const TOOL_TRAIL_MAX = 12;

const TRAIL_TYPES = new Set(['tool_event', 'created_file']);

function isTrailAttachment(a) {
    if (!a) return false;
    if (TRAIL_TYPES.has(a.type)) return true;
    // MM-05: tool-backed generated images carry `tool: 'generate_image'` so
    // later turns remember the image filename without re-sending image bytes.
    // Legacy direct generated images have no `tool` property and stay skipped.
    return a.type === 'generated' && a.tool === 'generate_image';
}

// A leading trail, possibly after whitespace. Used to keep a model that copies
// the line into its own reply from turning it into "evidence" next turn.
const LEADING_TRAILS = /^(?:\s*<tool_trail>[\s\S]*?<\/tool_trail>)+\s*/;

// Filenames are user/model-chosen: one line, and no angle brackets that could
// close the tag early.
function clean(s) {
    return String(s).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
}

function describe(att) {
    let entry = clean(att.tool || 'tool');
    if (att.tool === 'web_search') {
        if (att.query) entry += ` "${clean(att.query)}"`;
        if (Number.isInteger(att.resultCount)) {
            entry += ` (${att.resultCount} source${att.resultCount === 1 ? '' : 's'})`;
        }
        if (att.type === 'tool_event' && att.ok === false) entry += ' (failed)';
        return entry;
    }
    if (att.tool === 'fetch_url') {
        const pageUrl = att.pageUrl || att.url || att.filename;
        if (pageUrl) entry += ` ${clean(pageUrl)}`;
        if (att.type === 'tool_event' && att.ok === false) entry += ' (failed)';
        return entry;
    }
    if (att.tool === 'read_memories') {
        const target = att.memoryTarget || att.filename;
        if (target) entry += ` ${clean(target)}`;
        if (att.meta === 'locked') entry += ' (locked)';
        if (att.type === 'tool_event' && att.ok === false) entry += ' (failed)';
        return entry;
    }
    if (att.tool === 'search_memories') {
        if (att.query) entry += ` "${clean(att.query)}"`;
        if (att.meta === 'locked') {
            entry += ' (locked)';
        } else if (Number.isInteger(att.memoryResultCount)) {
            entry += ` (${att.memoryResultCount} match${att.memoryResultCount === 1 ? '' : 'es'})`;
        }
        if (att.type === 'tool_event' && att.ok === false) entry += ' (failed)';
        return entry;
    }
    if (att.tool === 'save_memory') {
        // Deliberately ignores `att.undone` so 1-click UI Undo never mutates
        // historical assistant message bytes or invalidates prompt caching (PC-01).
        if (att.memoryAction) entry += ` ${clean(att.memoryAction)}`;
        const title = att.topicTitle || att.topicSlug || att.filename;
        if (title) entry += ` "${clean(title)}"`;
        if (att.memoryScope) entry += ` (${clean(att.memoryScope)})`;
        if (att.type === 'tool_event' && att.ok === false) entry += ' (failed)';
        return entry;
    }
    if (att.tool === 'recent_chats') {
        if (att.chatScope && att.chatScope !== 'all') entry += ` (${clean(att.chatScope)})`;
        if (att.meta === 'locked') {
            entry += ' (locked)';
        } else if (Number.isInteger(att.chatResultCount)) {
            entry += ` (${att.chatResultCount} chat${att.chatResultCount === 1 ? '' : 's'})`;
        }
        if (att.type === 'tool_event' && att.ok === false) entry += ' (failed)';
        return entry;
    }
    if (att.tool === 'search_chats') {
        if (att.query) entry += ` "${clean(att.query)}"`;
        if (att.meta === 'locked') {
            entry += ' (locked)';
        } else if (Number.isInteger(att.chatResultCount)) {
            entry += ` (${att.chatResultCount} match${att.chatResultCount === 1 ? '' : 'es'})`;
        }
        if (att.type === 'tool_event' && att.ok === false) entry += ' (failed)';
        return entry;
    }
    if (att.tool === 'read_chat') {
        const chatTarget = att.chatTitle || att.chatId || att.filename;
        if (chatTarget) entry += ` "${clean(chatTarget)}"`;
        if (att.meta === 'locked') {
            entry += ' (locked)';
        } else if (att.turnRange) {
            entry += ` (turns ${clean(att.turnRange)})`;
        }
        if (att.type === 'tool_event' && att.ok === false) entry += ' (failed)';
        return entry;
    }
    if (att.tool === 'browse_solier') {
        // Deliberately ignores `att.grantResolution` and `att.lockedPrompt` so
        // clicking Allow once / Allow for this chat / Keep locked never mutates
        // historical `<tool_trail>` bytes or invalidates prompt caching (PC-01).
        const browseTarget = att.browsePath || att.filename;
        if (browseTarget) entry += ` "${clean(browseTarget)}"`;
        if (att.meta === 'locked') entry += ' (locked)';
        if (att.type === 'tool_event' && att.ok === false) entry += ' (failed)';
        return entry;
    }
    const target = (att.type === 'created_file' || att.type === 'generated') ? att.fileName : att.filename;
    if (target) entry += ` ${clean(target)}`;
    if (att.destination) entry += ` → ${clean(att.destination)}`;
    if (att.type === 'tool_event' && att.ok === false) entry += ' (failed)';
    return entry;
}

/**
 * Build the trail line for one saved assistant message.
 * @param {Array|undefined} attachments - the message's saved attachments
 * @returns {string} `<tool_trail>…</tool_trail>`, or '' when it ran no tools
 */
export function formatToolTrail(attachments) {
    if (!Array.isArray(attachments)) return '';
    const entries = attachments.filter(isTrailAttachment).map(describe);
    if (entries.length === 0) return '';
    const shown = entries.slice(0, TOOL_TRAIL_MAX);
    if (entries.length > TOOL_TRAIL_MAX) shown.push(`+${entries.length - TOOL_TRAIL_MAX} more`);
    return `<tool_trail>${shown.join(' · ')}</tool_trail>`;
}

/**
 * The content to send for a past assistant message: its trail, then its text.
 * @param {string} content
 * @param {Array|undefined} attachments
 * @returns {string}
 */
export function withToolTrail(content, attachments) {
    const trail = formatToolTrail(attachments);
    return trail ? `${trail}\n${content}` : content;
}

/**
 * Remove any leading trail(s) a model wrote into its own reply.
 * @param {string} text
 * @returns {string}
 */
export function stripToolTrail(text) {
    return text.replace(LEADING_TRAILS, '');
}
