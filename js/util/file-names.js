/**
 * Client-side text-file naming & extension validation (CF-03).
 *
 * Mirrors `config.projectFiles.acceptedExtensions` (minus `.pdf`, which is
 * upload-only) and `validateFilename` in `server/src/tools/createFile.js`,
 * adding the user-facing `.txt` default when no extension is typed.
 * Dependency-free so it can be unit-tested directly under Node.
 */

import { t } from '../i18n.js';

export const TEXT_FILE_EXTENSION_GROUPS = [
    {
        label: 'Text & notes',
        labelKey: 'files.extGroupText',
        extensions: ['.txt', '.text', '.md', '.markdown', '.rst', '.log', '.tex'],
    },
    {
        label: 'Data & config',
        labelKey: 'files.extGroupData',
        extensions: ['.csv', '.tsv', '.json', '.jsonl', '.ndjson', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env', '.xml'],
    },
    {
        label: 'Web',
        labelKey: 'files.extGroupWeb',
        extensions: ['.html', '.htm', '.css', '.scss', '.sass', '.less'],
    },
    {
        label: 'Code',
        labelKey: 'files.extGroupCode',
        extensions: [
            '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx',
            '.py', '.rb', '.go', '.rs', '.java', '.kt', '.scala',
            '.c', '.h', '.cpp', '.cc', '.cxx', '.hpp', '.cs', '.php', '.swift',
            '.sh', '.bash', '.zsh', '.bat', '.ps1',
            '.sql', '.graphql', '.proto', '.r', '.lua', '.pl',
        ],
    },
];

export const TEXT_FILE_EXTENSIONS = new Set(
    TEXT_FILE_EXTENSION_GROUPS.flatMap((group) => group.extensions)
);

/**
 * Extract the lowercased extension of a filename matching Node's path.extname:
 * returns '' when there is no dot, only a leading dot (e.g. ".env"), or a
 * trailing dot (e.g. "notes.").
 * @param {string} name
 * @returns {string}
 */
export function extractExtension(name) {
    const idx = name.lastIndexOf('.');
    if (idx <= 0 || idx === name.length - 1) return '';
    return name.slice(idx).toLowerCase();
}

/**
 * Resolve and validate a user-entered filename for a new text file.
 * Bare names without an extension default to `.txt`.
 *
 * @param {string} rawInput
 * @param {{ existingNames?: string[] }} [opts]
 * @returns {{
 *   ok: boolean,
 *   empty?: boolean,
 *   resolved: string,
 *   ext: string,
 *   appendedDefault: boolean,
 *   reason: string,
 * }}
 */
export function resolveNewTextFilename(rawInput, { existingNames = [] } = {}) {
    const trimmed = typeof rawInput === 'string' ? rawInput.trim() : '';
    if (!trimmed) {
        return { ok: false, empty: true, resolved: '', ext: '.txt', appendedDefault: true, reason: '' };
    }

    if (/[/\\]/.test(trimmed) || trimmed.includes('..') || /[\u0000-\u001f]/.test(trimmed)) {
        return {
            ok: false,
            resolved: trimmed,
            ext: '',
            appendedDefault: false,
            reason: t('files.validation.noFolders', {}, 'Use a plain filename without folders or path separators.'),
        };
    }

    if (trimmed.endsWith('.')) {
        return {
            ok: false,
            resolved: trimmed,
            ext: '',
            appendedDefault: false,
            reason: t('files.validation.trailingDot', {}, 'Finish the extension (e.g., .md) or remove the trailing dot.'),
        };
    }

    if (trimmed.startsWith('.') && trimmed.indexOf('.', 1) === -1) {
        return {
            ok: false,
            resolved: trimmed,
            ext: '',
            appendedDefault: false,
            reason: t('files.validation.leadingDot', {}, 'Start with a filename before the dot (e.g., config.env).'),
        };
    }

    const explicitExt = extractExtension(trimmed);
    const appendedDefault = !explicitExt;
    const resolved = appendedDefault ? `${trimmed}.txt` : trimmed;
    const ext = appendedDefault ? '.txt' : explicitExt;

    if (resolved.length > 200) {
        return {
            ok: false,
            resolved,
            ext,
            appendedDefault,
            reason: t('files.validation.tooLong', { max: 200 }, 'Filename is too long (max 200 characters).'),
        };
    }

    if (!TEXT_FILE_EXTENSIONS.has(ext)) {
        return {
            ok: false,
            resolved,
            ext,
            appendedDefault,
            reason: t('files.validation.unsupportedExt', { ext }, `"${ext}" isn't a supported text file type. Check "Supported file types" below.`),
        };
    }

    const lower = resolved.toLowerCase();
    const conflict = (existingNames || []).find(
        (n) => typeof n === 'string' && n.toLowerCase() === lower
    );
    if (conflict) {
        return {
            ok: false,
            resolved,
            ext,
            appendedDefault,
            reason: t('files.validation.duplicate', { filename: conflict }, `A file named "${conflict}" already exists in this chat.`),
        };
    }

    return { ok: true, resolved, ext, appendedDefault, reason: '' };
}
