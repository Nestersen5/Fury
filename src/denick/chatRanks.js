'use strict';

const { legacyTextToSegments, styleFromComponent, eventPropsFromComponent } = require('../../features/minecraft_chat');

const PLAYER_CHAT_HEADER = /^(\s*(?:(?:Party|Guild|Officer|Team|Co-?op)\s*>\s*|(?:From|To)\s+|<)?(?:\[[^\]\r\n]+\][ \t]*|\d+\s*[✫★]\s+|\*[ \t]*)*)([A-Za-z0-9_]{1,16})(?:\s+\[[^\]\r\n]+\])?\s*(?::|>)/i;
const PLAYER_CHAT_TRANSLATIONS = new Set([
    'chat.type.text', 'chat.type.announcement', 'chat.type.emote',
    'commands.message.display.incoming', 'commands.message.display.outgoing'
]);

// Work on visible runs, so a rank split into bracket/plus/name components is
// still one match. Keep events and translation arguments in their own trees.
function rewriteChatRanks(message, resolveRankedName, resolveName) {
    const groups = [[]];
    const translatedSenders = new Set();
    const defaults = { color: 'white', bold: false, italic: false, underlined: false, strikethrough: false, obfuscated: false };
    function visit(component, inherited = defaults, group = groups[0]) {
        if (Array.isArray(component)) return component.map(child => visit(child, inherited, group));
        if (typeof component === 'string') component = { text: component };
        if (!component || typeof component !== 'object') return component;
        const base = { ...inherited, ...styleFromComponent(component), ...eventPropsFromComponent(component) };
        const value = { ...component };
        const parts = typeof component.text === 'string'
            ? legacyTextToSegments(component.text, base).map(segment => ({ ...defaults, ...segment })) : [];
        if (parts.length) {
            value.text = '';
            group.push(...parts);
        }
        if (Array.isArray(component.with)) {
            // Translation arguments are not necessarily adjacent on screen.
            const playerChat = PLAYER_CHAT_TRANSLATIONS.has(component.translate);
            value.with = component.with.map((arg, index) => {
                if (playerChat && index > 0) return arg;
                const argument = [];
                groups.push(argument);
                if (playerChat) translatedSenders.add(argument);
                return visit(arg, base, argument);
            });
        }
        if (component.translate) {
            group = [];
            groups.push(group);
        }
        const children = Array.isArray(component.extra) ? component.extra.map(child => visit(child, base, group)) : [];
        if (parts.length || children.length) value.extra = [...parts, ...children];
        return value;
    }
    const value = visit(message);
    let changed = false;
    for (const segments of groups) {
        const text = segments.map(segment => segment.text).join('');
        const header = text.match(PLAYER_CHAT_HEADER);
        // A player can type anything after the sender, including rank tags
        // and complete-looking game or denick announcements.
        const namesText = header ? text.slice(0, header[1].length + header[2].length) : text;
        const matches = [...namesText.matchAll(/(?<![A-Za-z0-9_])(?:\[(?:VIP|MVP)\+{0,2}\][ \t]+)?([A-Za-z0-9_]{3,16})(?![A-Za-z0-9_])/g)];
        // Reverse order keeps original offsets valid while editing each run.
        for (const match of matches.reverse()) {
            const hasRank = match[0].startsWith('[');
            const end = match.index + match[0].length;
            const nameStart = end - match[1].length;
            if (header && nameStart !== header[1].length) continue;
            const ranked = (hasRank || header || translatedSenders.has(segments) || /^\s*[:>]/.test(text.slice(end)))
                ? resolveRankedName(match[1]) : null;
            const real = ranked ? null : resolveName(match[1]);
            if (!ranked && !real) continue;
            const start = ranked ? match.index : nameStart;
            // Hypixel greys the whole line for unranked players ("Nick: msg"),
            // while ranked players' messages are white. When a real rank
            // replaces an unranked nick, whiten the grey message body too.
            const whitenBody = ranked && !hasRank
                && /^\s*:/.test(text.slice(end))
                && /^\[/.test(ranked.replace(/§./g, '').trimStart());
            const whiten = run => {
                if (!run || typeof run !== 'object') return;
                if (run.color === 'gray') run.color = 'white';
                (run.extra || []).forEach(whiten);
            };
            let offset = 0;
            for (const segment of segments) {
                const original = segment.text;
                const next = offset + original.length;
                if (offset < end && next > start) {
                    const from = Math.max(0, start - offset);
                    const to = Math.min(original.length, end - offset);
                    // Insert at the name, retaining its click/hover actions.
                    const insert = offset <= nameStart && next > nameStart;
                    const replacement = !insert ? [] : ranked
                        ? legacyTextToSegments(ranked, defaults).map(part => ({ ...defaults, ...part }))
                        : [{ ...styleFromComponent(segment), text: real }];
                    segment.text = original.slice(0, from);
                    const tail = { ...defaults, ...styleFromComponent(segment), text: original.slice(to) };
                    if (whitenBody) {
                        whiten(tail);
                        (segment.extra || []).forEach(whiten);
                    }
                    segment.extra = [...replacement, tail, ...(segment.extra || [])];
                } else if (whitenBody && offset >= end) {
                    whiten(segment);
                }
                offset = next;
            }
            changed = true;
        }
    }
    return changed ? value : message;
}

module.exports = { rewriteChatRanks };
