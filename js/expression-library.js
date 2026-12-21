/**
 * Curated Expression & Pose Vocabulary Library (UIP-16).
 *
 * Pure zero-DOM module offering ~65 ready-made emotion, expression, pose, and
 * character-action slots grouped by mood family for the Persona Editor's
 * two-tab "Add expressions" picker.
 *
 * Every `id` here is a valid `[expression: name]` identifier (`^[a-z0-9][a-z0-9_-]{0,30}$`,
 * lowercase, unique, and never reserved) so toggling a chip adds a ready-to-use
 * slot with a sensible fallback emoji. Users can upload portrait art to any slot
 * afterwards or switch to the Custom tab for bespoke poses.
 */

export const EXPRESSION_LIBRARY = [
    {
        id: 'warm',
        name: 'Warm & bright',
        nameKey: 'expression.groups.warm',
        items: [
            { id: 'neutral', emoji: '😊', keywords: 'default standing normal calm baseline' },
            { id: 'happy', emoji: '😄', keywords: 'joy smile cheerful glad pleased' },
            { id: 'amused', emoji: '😆', keywords: 'chuckle grin funny entertained' },
            { id: 'excited', emoji: '🤩', keywords: 'thrilled hyped eager enthusiastic' },
            { id: 'proud', emoji: '😌', keywords: 'satisfied accomplished pleased beaming' },
            { id: 'love', emoji: '🥰', keywords: 'affectionate fond adoring heart warm' },
            { id: 'grateful', emoji: '🙏', keywords: 'thankful appreciative touched' },
            { id: 'relieved', emoji: '😮‍💨', keywords: 'phew safe eased unwound' },
            { id: 'playful', emoji: '😋', keywords: 'lighthearted fun bouncy spirited' },
            { id: 'content', emoji: '☺️', keywords: 'peaceful cozy serene comfortable' },
        ],
    },
    {
        id: 'wry',
        name: 'Playful & wry',
        nameKey: 'expression.groups.wry',
        items: [
            { id: 'teasing', emoji: '😜', keywords: 'banter joking poking fun playful' },
            { id: 'smug', emoji: '😏', keywords: 'self-satisfied smirk knowing' },
            { id: 'mischievous', emoji: '😈', keywords: 'impish sly trouble prank' },
            { id: 'wry', emoji: '🙂‍↔️', keywords: 'dry ironic deadpan half-smile' },
            { id: 'sarcastic', emoji: '🙄', keywords: 'eye-roll dry unimpressed' },
            { id: 'wink', emoji: '😉', keywords: 'winking hint secret charming' },
            { id: 'scheming', emoji: '😼', keywords: 'plotting grin clever plan' },
            { id: 'cheeky', emoji: '😛', keywords: 'tongue-out bold saucy irreverent' },
        ],
    },
    {
        id: 'curious',
        name: 'Curious & surprised',
        nameKey: 'expression.groups.curious',
        items: [
            { id: 'surprised', emoji: '😮', keywords: 'startled unexpected oh blink' },
            { id: 'shocked', emoji: '😱', keywords: 'stunned gasped disbelief wide-eyed' },
            { id: 'curious', emoji: '🧐', keywords: 'inquisitive wondering questioning head-tilt' },
            { id: 'intrigued', emoji: '👀', keywords: 'interested hooked fascinated watching' },
            { id: 'impressed', emoji: '👏', keywords: 'admiring approving respect nod' },
            { id: 'awed', emoji: '✨', keywords: 'wonder amazed dazzled starry-eyed' },
            { id: 'realization', emoji: '💡', keywords: 'eureka aha clicked understood' },
        ],
    },
    {
        id: 'thoughtful',
        name: 'Thoughtful & poised',
        nameKey: 'expression.groups.thoughtful',
        items: [
            { id: 'thinking', emoji: '🤔', keywords: 'pondering chin-in-hand reflecting considering' },
            { id: 'focused', emoji: '🎯', keywords: 'concentrating locked-in studying intent' },
            { id: 'skeptical', emoji: '🤨', keywords: 'doubtful raised-eyebrow dubious unconvinced' },
            { id: 'attentive', emoji: '👂', keywords: 'listening present engaged nodding' },
            { id: 'calm', emoji: '🌿', keywords: 'steady unruffled tranquil grounded' },
            { id: 'confident', emoji: '😎', keywords: 'assured poised bold certain' },
            { id: 'determined', emoji: '😤', keywords: 'resolute driven ready steadfast' },
            { id: 'serious', emoji: '😐', keywords: 'earnest grave sober matter-of-fact' },
            { id: 'composed', emoji: '🙂', keywords: 'collected polite dignified poised' },
        ],
    },
    {
        id: 'flustered',
        name: 'Flustered & vulnerable',
        nameKey: 'expression.groups.flustered',
        items: [
            { id: 'confused', emoji: '😕', keywords: 'puzzled lost unsure baffled' },
            { id: 'embarrassed', emoji: '😳', keywords: 'blushing bashful self-conscious red-faced' },
            { id: 'guilty', emoji: '😅', keywords: 'sheepish caught oops awkward sweat' },
            { id: 'shy', emoji: '🫣', keywords: 'timid coy peeking bashful' },
            { id: 'nervous', emoji: '😬', keywords: 'anxious tense fidgeting uneasy' },
            { id: 'flustered', emoji: '😵‍💫', keywords: 'overwhelmed stammering rattled dizzy' },
            { id: 'pouting', emoji: '🥺', keywords: 'sulking pout puppy-eyes huff' },
            { id: 'apologetic', emoji: '🙇', keywords: 'sorry regretful bowing contrite' },
        ],
    },
    {
        id: 'tense',
        name: 'Low, tired & tense',
        nameKey: 'expression.groups.tense',
        items: [
            { id: 'sad', emoji: '😢', keywords: 'down sorrowful tearful melancholy' },
            { id: 'scared', emoji: '😨', keywords: 'afraid frightened alarmed spooked' },
            { id: 'angry', emoji: '😠', keywords: 'mad furious upset glaring' },
            { id: 'annoyed', emoji: '😒', keywords: 'irritated side-eye unamused exasperated' },
            { id: 'disgusted', emoji: '🤢', keywords: 'grossed-out repulsed grimace eww' },
            { id: 'exasperated', emoji: '🤦', keywords: 'weary done tired-sigh long-suffering' },
            { id: 'disappointed', emoji: '😞', keywords: 'let-down deflated crestfallen' },
            { id: 'worried', emoji: '😟', keywords: 'concerned uneasy fretting furrowed-brow' },
            { id: 'sleepy', emoji: '😴', keywords: 'drowsy tired yawning half-asleep' },
            { id: 'bored', emoji: '🥱', keywords: 'uninterested yawn dull listless' },
        ],
    },
    {
        id: 'poses',
        name: 'Poses & actions',
        nameKey: 'expression.groups.poses',
        items: [
            { id: 'greeting', emoji: '👋', keywords: 'waving hello welcome hi bye' },
            { id: 'nodding', emoji: '🙂‍↕️', keywords: 'agreeing yes affirming acknowledging' },
            { id: 'shrugging', emoji: '🤷', keywords: 'shrug dunno casual who-knows' },
            { id: 'laughing', emoji: '😂', keywords: 'laughter cracking-up giggling bursting' },
            { id: 'sighing', emoji: '😮‍💨', keywords: 'exhale wistful tired-breath' },
            { id: 'reading', emoji: '📖', keywords: 'book notes checking-page studying' },
            { id: 'writing', emoji: '✍️', keywords: 'jotting pen notebook drafting sketching' },
            { id: 'sipping-tea', emoji: '🍵', keywords: 'coffee tea mug cup drink pause' },
            { id: 'adjusting-glasses', emoji: '👓', keywords: 'spectacles analytical sharp-look pose' },
            { id: 'leaning-in', emoji: '🫱', keywords: 'closer attentive conspiratorial listening' },
            { id: 'celebrating', emoji: '🎉', keywords: 'cheering party victory hooray clap' },
            { id: 'facepalm', emoji: '🤦‍♀️', keywords: 'hand-on-face disbelief oh-no' },
            { id: 'deep-breath', emoji: '🌬️', keywords: 'steadying centering inhale pause' },
        ],
    },
];

/** Total number of ready-made expressions & poses in the library. */
export const EXPRESSION_LIBRARY_COUNT = EXPRESSION_LIBRARY.reduce((sum, g) => sum + g.items.length, 0);

/**
 * Look up a vocabulary entry by expression id (case-insensitive).
 * @param {string} id
 * @returns {{ item: { id: string, emoji: string, keywords: string }, group: Object }|null}
 */
export function findLibraryExpression(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    const key = id.trim().toLowerCase();
    for (const group of EXPRESSION_LIBRARY) {
        const item = group.items.find((entry) => entry.id === key);
        if (item) return { item, group };
    }
    return null;
}

/**
 * Filter library groups by search query against expression id, keywords, and
 * localized/canonical group name. Returns only non-empty groups.
 * @param {string} query
 * @param {(group: Object) => string} [resolveGroupLabel]
 * @returns {Array<{ id: string, name: string, nameKey: string, label: string, items: Array }>}
 */
export function filterExpressionLibrary(query = '', resolveGroupLabel = null) {
    const q = String(query || '').trim().toLowerCase();
    const out = [];
    for (const group of EXPRESSION_LIBRARY) {
        const label = typeof resolveGroupLabel === 'function' ? resolveGroupLabel(group) : group.name;
        const groupMatch = q
            ? (label.toLowerCase().includes(q) || group.name.toLowerCase().includes(q))
            : true;
        const items = !q || groupMatch
            ? group.items
            : group.items.filter((item) =>
                item.id.includes(q)
                || item.emoji.includes(q)
                || (item.keywords && item.keywords.toLowerCase().includes(q))
            );
        if (items.length > 0) {
            out.push({ ...group, label, items });
        }
    }
    return out;
}
