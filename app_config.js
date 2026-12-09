const fs = require('fs');
const { randomUUID } = require('crypto');
const { writeFileAtomicSync, writeFilesAtomicSync } = require('./src/storage/atomic_file');
const { dataPath } = require('./src/storage/runtimePaths.js');
const {
    DEFAULT_LOBBY_SCOREBOARD_STYLE,
    DEFAULT_LOBBY_SCOREBOARD_DECIMALS,
    normalizeLobbyScoreboardStyle,
    normalizeLobbyScoreboardDecimals
} = require('./src/scoreboard/lobbyBoard.js');
const {
    NAMETAG_STAT_TYPES,
    normalizeNametagStat: normalizeNametagStatType,
    normalizeNametagFallback,
    normalizeNametagTagDisplayMode
} = require('./src/overlay/nametags.js');
const {
    SESSION_DEFAULTS,
    normalizeSessionFeatureSettings
} = require('./src/session/settings.js');
const { normalizeGamblerGeorgeReminderState } = require('./features/gambler_george_reminder.js');
const { SNOOZE_DURATION } = require('./src/reminders/hypixelKeyReminder.js');
const { BEDWARS_TAB_DEFAULTS, normalizeBedwarsTabSettings } = require('./src/session/bedwarsTabSettings.js');
const { normalizeUrchinRequestSettings } = require('./features/urchin_client.js');
const { normalizeHypixelRequestSettings } = require('./features/hypixel_api_client.js');
const { normalizeLobbyNickAlertDelay } = require('./src/denick/lobbyNickAlerts');
const SERVER_DEFAULTS = require('./src/net/serverDefaults');

const paths = {
    keys: dataPath('statmod_key.txt'),
    scan: dataPath('scan_config.json'),
    features: dataPath('features_config.json'),
    chatTriggers: dataPath('chat_triggers.json'),
    server: dataPath('server_config.json')
};

function normalizeChoice(value, allowed, fallback) {
    const clean = String(value || '').trim().toLowerCase();
    return allowed.includes(clean) ? clean : fallback;
}

function normalizeTabStatsModeSetting(value, fallback = 'auto') {
    return normalizeChoice(value, ['on', 'off', 'auto'], fallback);
}

// Release baseline: the settings used by the built-in Normal Sweaty
// (Recommended) profile. Runtime config files may override these per user.
const DEFAULT_CHAT_PREFIX_ACCENT_HEX = '#0022cc';

function normalizeChatPrefixAccentHex(value, fallback = DEFAULT_CHAT_PREFIX_ACCENT_HEX) {
    const clean = String(value || '').trim().toLowerCase();
    return /^#[0-9a-f]{6}$/.test(clean) ? clean : fallback;
}

const TAB_STATS_FIELDS = ['name', 'stars', 'tags', 'fkdr', 'kdr', 'wlr', 'finals', 'wins', 'ws', 'ping'];
const DUELS_TAB_FIELDS = ['name', 'wlr', 'kdr', 'wins', 'ws', 'tags'];
const TAB_STATS_DEFAULT_FIELDS = {
    BEDWARS: ['stars', 'name', 'fkdr', 'tags', 'ws'],
    SKYWARS: ['stars', 'name', 'wlr', 'kdr', 'tags'],
    DUELS: ['name', 'wlr', 'kdr', 'tags']
};

function normalizeTabStatsFields(value, mode = 'BEDWARS') {
    const normalizedMode = mode === 'DUELS' || mode === 'SKYWARS' ? mode : 'BEDWARS';
    const unavailable = normalizedMode === 'BEDWARS' ? ['kdr'] : ['fkdr', 'finals'];
    if (!Array.isArray(value) || value.length === 0) return TAB_STATS_DEFAULT_FIELDS[normalizedMode].slice();
    const clean = value
        .map(field => String(field || '').trim().toLowerCase())
        .filter((field, index, list) => (normalizedMode === 'DUELS' ? DUELS_TAB_FIELDS.includes(field) : TAB_STATS_FIELDS.includes(field) && !unavailable.includes(field)) && list.indexOf(field) === index);
    if (!clean.includes('name')) clean.unshift('name');
    return clean.length ? clean : TAB_STATS_DEFAULT_FIELDS[normalizedMode].slice();
}

function normalizeDuelsNametagStat(value, fallback) {
    return normalizeChoice(value, ['none', 'wlr', 'kdr', 'wins', 'ws'], fallback);
}

function normalizeTabStatsLabelStyle(value, fallback = 'compact') {
    return normalizeChoice(value, ['compact', 'full', 'value'], fallback);
}

function normalizeShareDestination(value, fallback = 'party') {
    return normalizeChoice(value, ['party', 'all'], fallback);
}

function normalizeNametagScope(value, fallback = 'enemies') {
    return normalizeChoice(value, ['enemies', 'teammates', 'everyone'], fallback);
}

const NAMETAG_STAT_CHOICES = NAMETAG_STAT_TYPES;
function normalizeNametagStat(value, fallback = 'none') {
    return normalizeNametagStatType(value, fallback);
}

function normalizeDodgeDelaySeconds(value, fallback = 10) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds)) return fallback;
    return Math.min(15, Math.max(0, Math.round(seconds)));
}

function normalizeDodgeThreshold(value, fallback = 0) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.max(0, number);
}

function normalizeEnderDustReminderThreshold(value, fallback = 250) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(300, Math.max(1, Math.round(number)));
}

function normalizeEnderDustReminderLastReading(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const enderDust = Number(value.enderDust);
    if (!Number.isFinite(enderDust) || enderDust < 0 || enderDust > 300) return null;
    const lastCheckedAt = Number(value.lastCheckedAt);
    const profileName = String(value.profileName || '').trim().slice(0, 16);
    return {
        enderDust: Math.round(enderDust),
        capacity: 300,
        profileName: profileName || 'Player data',
        lastCheckedAt: Number.isFinite(lastCheckedAt) && lastCheckedAt > 0 ? Math.round(lastCheckedAt) : 0
    };
}

function normalizeDodgeIncludePreset(value, fallback = 'custom') {
    const preset = String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
    if (preset === 'all_off') return 'custom';
    if (['all_on', 'custom'].includes(preset)) return preset;
    return fallback;
}

const defaults = {
    keys: { hypixel: '', urchin: '', urchinadmin: '', aurora: '' },
    keyMeta: { hypixelUpdatedAt: '', hypixelSavedAt: 0, hypixelSnoozedUntil: 0 },
    scan: { scanMode: 'threats', minFkdr: 2, minStars: 400, minSkywarsKdr: 1, minSkywarsWlr: 0.4, minSkywarsLevel: 15, countTags: true },
    features: {
        ...require('./src/chat/lobbySpamSettings').normalizeLobbySpamSettings(),
        dailyReward: require('./src/rewards/settings').normalizeSettings(),
        ...normalizeUrchinRequestSettings(),
        ...normalizeHypixelRequestSettings(),
        chatPrefixAccentHex: DEFAULT_CHAT_PREFIX_ACCENT_HEX,
        anticheatEnabled: true,
        anticheatScaffoldEnabled: true,
        anticheatAutoblockEnabled: false,
        anticheatStasisEnabled: false,
        anticheatPossibleAlertsEnabled: true,
        anticheatTeamAlertsEnabled: false,
        anticheatPartyBroadcastEnabled: true,
        accentBedwarsEventLabelsEnabled: true,
        bedwarsSidebarTeamColorsEnabled: true,
        bedwarsLobbyScoreboardEnabled: true,
        bedwarsLobbyScoreboardStyle: DEFAULT_LOBBY_SCOREBOARD_STYLE,
        bedwarsLobbyScoreboardDecimals: DEFAULT_LOBBY_SCOREBOARD_DECIMALS,
        tabStatsEnabled: true,
        tabStatsShowFirstRush: false,
        tabStatsShowRankedFirstRush: false,
        autoScanOnGameStart: true,
        autoGamblerEnabled: false,
        quickMathsEnabled: false,
        lobbyNickAlertsEnabled: false,
        lobbyNickAlertsDelaySeconds: 1,
        autoSkinDenickEnabled: true,
        autoStatsDenickEnabled: true,
        autoSaveTeammateNicknames: true,
        shareOwnNicknameEnabled: true,
        autoSaveSharedNicknamesEnabled: true,
        denickChatAnnouncementsEnabled: true,
        denickPartyAnnounceEnabled: false,
        lobbyChatStatsEnabled: true,
        lobbyChatStatsMentionEnabled: true,
        lobbyChatStatsDmEnabled: true,
        lobbyChatStatsTriggerEnabled: false,
        pregameChatStatsEnabled: true,
        queueTimeEnabled: true,
        queueTimePartyChatEnabled: false,
        partySplitWarningsEnabled: true,
        autoDodgeEnabled: true,
        autoDodgeDelaySeconds: 10,
        autoDodgeLeaveMode: 'before_start',
        autoDodgeTaggedPlayers: true,
        autoDodgeNickedPlayers: false,
        autoDodgeStatThreats: false,
        autoDodgeIncludePreset: 'custom',
        autoDodgeMinFkdr: 3,
        autoDodgeMinStars: 700,
        enderDustReminderEnabled: false,
        enderDustReminderThreshold: 250,
        enderDustReminderLastReading: null,
        gamblerGeorgeReminderEnabled: true,
        gamblerGeorgeReminderState: null,
        partyOverviewEnabled: true,
        overlayAutoAddOutsideGamesOnly: true,
        overlayAutoClearOnGameStartEnd: true,
        showDenickedRealIgn: true,
        showTagsInTabStats: true,
        nametagOverlayEnabled: true,
        nametagStarBracketsEnabled: true,
        nametagTagDisplayMode: 'acronyms',
        apiKillSwitchEnabled: false,
        proxyHealthWarningsEnabled: false,
        denickRealIgnNametags: true,
        denickRealSkin: true,
        denickRealIgnChat: true,
        friendAliasEnabled: true,
        friendAliasNametags: false,
        friendAliasChat: false,
        friendAliasTabStats: false,
        friendAliasShowRealIgn: true,
        sessionTrackingEnabled: true,
        gameRecapEnabled: false,
        replayDetailsEnabled: true,
        ...SESSION_DEFAULTS,
        sessionBoundaryMinutes: 30,
        sessionRetention: 0,
        sessionBedwarsFields: SESSION_DEFAULTS.sessionBedwarsFields.slice(),
        sessionSkywarsFields: SESSION_DEFAULTS.sessionSkywarsFields.slice(),
        sessionDuelsFields: SESSION_DEFAULTS.sessionDuelsFields.slice(),
        sessionGoalGames: 2,
        shareTagsAuto: false,
        shareTagsFancy: false,
        shareTagsTeamSummary: true,
        shareTagsAutoMethod: false,
        shareTagsColorLocal: true,
        shareTagsMonthlyFkdr: true,
        shareTagsIncludeTagged: true,
        shareTagsIncludeNicks: true,
        shareTagsIncludeThreats: false,
        shareTagsDestination: 'party',
        shareTagsGroupByTeam: true,
        tabStatsBedwarsMode: 'auto',
        ...BEDWARS_TAB_DEFAULTS,
        tabStatsSkywarsMode: 'auto',
        tabStatsShowKillRatio: true,
        tabStatsShowWinRatio: true,
        tabStatsBedwarsFields: TAB_STATS_DEFAULT_FIELDS.BEDWARS,
        tabStatsSkywarsFields: TAB_STATS_DEFAULT_FIELDS.SKYWARS,
        tabStatsDuelsFields: TAB_STATS_DEFAULT_FIELDS.DUELS,
        nametagDuelsPrefix: 'wlr',
        nametagDuelsSuffix: 'kdr',
        tabStatsTagDisplayMode: 'full',
        tabStatsLabelStyle: 'compact',
        tabStatsBedwarsLabelStyle: 'compact',
        tabStatsSkywarsLabelStyle: 'compact',
        tabStatsDuelsLabelStyle: 'compact',
        nametagScope: 'enemies',
        nametagTeammatesEnabled: true,
        nametagTeammatesPrefix: 'none',
        nametagTeammatesPrefixFallback: 'none',
        nametagTeammatesSuffix: 'ping',
        nametagTeammatesSuffixFallback: 'fkdr',
        nametagThreatsEnabled: true,
        nametagThreatsPrefix: 'tag',
        nametagThreatsPrefixFallback: 'star',
        nametagThreatsSuffix: 'fkdr',
        nametagThreatsSuffixFallback: 'mfkdr',
        nametagOthersEnabled: true,
        nametagOthersPrefix: 'none',
        nametagOthersPrefixFallback: 'none',
        nametagOthersSuffix: 'ping',
        nametagOthersSuffixFallback: 'fkdr'
    },
    chatTriggers: { triggers: ['3/4', '2/4', '1/4', '1/2', '1/3', '2/3'] },
    server: { ...SERVER_DEFAULTS }
};

function readJson(file, fallback) {
    try {
        if (!fs.existsSync(file)) return fallback;
        return { ...fallback, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch (e) {
        return fallback;
    }
}

let stagedProfileWrites = null;
function writeJson(file, data) {
    const json = JSON.stringify(data, null, 2);
    if (stagedProfileWrites) stagedProfileWrites.set(file, json);
    else writeFileAtomicSync(file, json);
}

// Share normalization and publication between launcher and in-game profiles.
// No live settings change until all files have been normalized and published.
function saveProfileSettings(settings) {
    if (stagedProfileWrites) throw new Error('A profile save is already being prepared.');
    const writes = new Map();
    stagedProfileWrites = writes;
    try {
        // Fence older launcher forms even when a profile is applied in game.
        saveFeatureSettings({ ...settings.features, _profileRevision: randomUUID() });
        if (settings.scan) saveScanSettings(settings.scan);
        if (settings.chatTriggers) saveChatTriggerSettings(settings.chatTriggers);
    } finally { stagedProfileWrites = null; }
    writeFilesAtomicSync([...writes].map(([filePath, data]) => ({ filePath, data })));
}

function formatKeyTimestamp(date = new Date()) {
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function valueAfterColon(line = '') {
    const index = line.indexOf(':');
    return index === -1 ? '' : line.slice(index + 1).trim();
}

function loadKeyState() {
    if (!fs.existsSync(paths.keys)) {
        return { keys: { ...defaults.keys }, keyMeta: { ...defaults.keyMeta } };
    }

    const raw = fs.readFileSync(paths.keys, 'utf8');
    const lines = raw.split(/\r?\n/);
    const byLabel = {};
    lines.forEach((line) => {
        const cleaned = line.trim();
        if (!cleaned || cleaned.startsWith('#') || !cleaned.includes(':')) return;
        const [label] = cleaned.split(':', 1);
        byLabel[label.trim().toLowerCase()] = valueAfterColon(cleaned);
    });

    if (Object.keys(byLabel).length > 0) {
        const state = {
            keys: {
                hypixel: byLabel['hypixel api key']
                    || byLabel.hypixel
                    || byLabel['hypixel reserve api key']
                    || byLabel['hypixel secondary api key']
                    || byLabel['hypixel api key 2']
                    || byLabel.hypixelsecondary
                    || byLabel.hypixel2
                    || '',
                urchin: byLabel['urchin api key'] || byLabel.urchin || '',
                urchinadmin: byLabel['urchin admin api key'] || byLabel.urchinadmin || '',
                aurora: byLabel['aurora api key'] || byLabel.aurora || '',
            },
            keyMeta: {
                hypixelUpdatedAt: (byLabel['hypixel api key updated'] || byLabel['hypixel updated at']) === 'Never'
                    ? ''
                    : (byLabel['hypixel api key updated'] || byLabel['hypixel updated at'] || ''),
                hypixelSavedAt: Math.max(0, Number(byLabel['hypixel api key saved at']) || 0),
                hypixelSnoozedUntil: Math.max(0, Number(byLabel['hypixel reminder snoozed until']) || 0)
            }
        };
        if (Object.hasOwn(byLabel, 'seraph api key') || Object.hasOwn(byLabel, 'seraph')) {
            writeKeyState(state.keys, state.keyMeta);
        }
        return state;
    }

    const state = {
        keys: {
            hypixel: lines[0]?.trim() || '',
            urchin: lines[1]?.trim() || '',
            urchinadmin: '',
            aurora: lines[2]?.trim() || '',
        },
        keyMeta: { ...defaults.keyMeta }
    };
    if (lines.slice(3).some(line => line.trim())) writeKeyState(state.keys, state.keyMeta);
    return state;
}

function loadKeys() {
    return loadKeyState().keys;
}

function loadKeyMeta() {
    return loadKeyState().keyMeta;
}

function saveKeys(keys) {
    const current = loadKeyState();
    // Merge over the currently saved keys so callers that omit a field preserve
    // it instead of resetting it to the default. Passing an explicit '' still
    // clears a key.
    const next = Object.fromEntries(Object.keys(defaults.keys).map(key =>
        [key, keys && Object.hasOwn(keys, key) ? keys[key] : current.keys[key]]));
    const keyMeta = { ...defaults.keyMeta, ...current.keyMeta };
    if (next.hypixel !== current.keys.hypixel) {
        keyMeta.hypixelUpdatedAt = formatKeyTimestamp();
        keyMeta.hypixelSavedAt = Date.now();
        keyMeta.hypixelSnoozedUntil = 0;
    }
    if (!next.hypixel) Object.assign(keyMeta, defaults.keyMeta);
    writeKeyState(next, keyMeta);
}

function snoozeHypixelKeyReminder(expectedKey) {
    const current = loadKeyState();
    if (!current.keys.hypixel || current.keys.hypixel !== expectedKey) {
        throw new Error('The Hypixel key changed. Try again for the current key.');
    }
    current.keyMeta.hypixelSnoozedUntil = Date.now() + SNOOZE_DURATION;
    writeKeyState(current.keys, current.keyMeta);
    return current.keyMeta;
}

function writeKeyState(next, keyMeta) {
    fs.writeFileSync(
        paths.keys,
        [
            '# Fury API keys',
            '# Edit values after the colon. Keep the labels in place.',
            `Hypixel API key: ${next.hypixel}`,
            `Hypixel API key updated: ${keyMeta.hypixelUpdatedAt || 'Never'}`,
            `Hypixel API key saved at: ${keyMeta.hypixelSavedAt || 0}`,
            `Hypixel reminder snoozed until: ${keyMeta.hypixelSnoozedUntil || 0}`,
            `Urchin API key: ${next.urchin}`,
            `Urchin admin API key: ${next.urchinadmin}`,
            `Aurora API key: ${next.aurora}`,
            ''
        ].join('\n'),
        'utf8'
    );
}

function loadScanSettings() {
    const loaded = readJson(paths.scan, defaults.scan);
    const mode = loaded.scanMode || defaults.scan.scanMode;
    return {
        scanMode: ['all', 'threats', 'off'].includes(mode) ? mode : defaults.scan.scanMode,
        minFkdr: Number.isFinite(Number(loaded.minFkdr)) ? Number(loaded.minFkdr) : defaults.scan.minFkdr,
        minStars: Number.isFinite(Number(loaded.minStars)) ? Number(loaded.minStars) : defaults.scan.minStars,
        minSkywarsKdr: Number.isFinite(Number(loaded.minSkywarsKdr)) ? Number(loaded.minSkywarsKdr) : defaults.scan.minSkywarsKdr,
        minSkywarsWlr: Number.isFinite(Number(loaded.minSkywarsWlr)) ? Number(loaded.minSkywarsWlr) : defaults.scan.minSkywarsWlr,
        minSkywarsLevel: Number.isFinite(Number(loaded.minSkywarsLevel)) ? Number(loaded.minSkywarsLevel) : defaults.scan.minSkywarsLevel,
        countTags: true
    };
}

function saveScanSettings(scan) {
    const next = { ...defaults.scan, ...(scan || {}) };
    if (!['all', 'threats', 'off'].includes(next.scanMode)) next.scanMode = defaults.scan.scanMode;
    writeJson(paths.scan, {
        scanMode: next.scanMode,
        minFkdr: Number(next.minFkdr),
        minStars: Number(next.minStars),
        minSkywarsKdr: Number(next.minSkywarsKdr),
        minSkywarsWlr: Number(next.minSkywarsWlr),
        minSkywarsLevel: Number(next.minSkywarsLevel),
        countTags: true
    });
}

// Missing per-game styles inherit the legacy shared setting on older installs.
const savedFeatureDefaults = {
    ...defaults.features,
    tabStatsBedwarsLabelStyle: undefined,
    tabStatsSkywarsLabelStyle: undefined,
    tabStatsDuelsLabelStyle: undefined
};

function loadFeatureSettings() {
    const savedFeatures = readJson(paths.features, savedFeatureDefaults);
    const features = {
        ...defaults.features,
        ...savedFeatures,
        // Party nickname features are automatic; ignore legacy off preferences.
        autoSaveTeammateNicknames: true,
        autoSaveSharedNicknamesEnabled: true
    };
    delete features.statsProvider;
    delete features.nametagSourcePriority;
    Object.assign(features, require('./src/chat/lobbySpamSettings').normalizeLobbySpamSettings(features));
    features.dailyReward = require('./src/rewards/settings').normalizeSettings(features.dailyReward);
    // Overlay additions follow launcher visibility; ignore retired switches.
    delete features.socialOverlayAddsEnabled;
    delete features.overlayMentionAddsEnabled;
    delete features.overlayDmAddsEnabled;
    delete features.overlayPartyInviteAddsEnabled;
    // Ignore retired party-arrival dodge settings in existing installations.
    delete features.autoPartyDodgeEnabled;
    delete features.autoPartyDodgeDebugEnabled;
    delete features.autoPartyDodgeWindowMs;
    // The former single BedWars appearance switch controlled both options.
    // Preserve that choice for existing installs until each new control is
    // explicitly saved on its own.
    if (savedFeatures.bedwarsSidebarTeamColorsEnabled === undefined) {
        features.bedwarsSidebarTeamColorsEnabled = Boolean(features.accentBedwarsEventLabelsEnabled);
    }
    features.lobbyNickAlertsEnabled = features.lobbyNickAlertsEnabled === true;
    features.lobbyNickAlertsDelaySeconds = normalizeLobbyNickAlertDelay(features.lobbyNickAlertsDelaySeconds);
    delete features.lobbyNickAlertsShowName;
    features.bedwarsLobbyScoreboardEnabled = features.bedwarsLobbyScoreboardEnabled === true;
    features.shareTagsTeamSummary = features.shareTagsTeamSummary === true;
    features.shareTagsAutoMethod = features.shareTagsAutoMethod === true;
    features.bedwarsLobbyScoreboardStyle = normalizeLobbyScoreboardStyle(features.bedwarsLobbyScoreboardStyle);
    features.bedwarsLobbyScoreboardDecimals = normalizeLobbyScoreboardDecimals(features.bedwarsLobbyScoreboardDecimals);
    features.autoDodgeLeaveMode = features.autoDodgeLeaveMode === 'instant' ? 'instant' : 'before_start';
    features.autoDodgeDelaySeconds = normalizeDodgeDelaySeconds(
        features.autoDodgeDelaySeconds,
        defaults.features.autoDodgeDelaySeconds
    );
    features.autoDodgeMinFkdr = normalizeDodgeThreshold(
        features.autoDodgeMinFkdr,
        defaults.features.autoDodgeMinFkdr
    );
    features.autoDodgeMinStars = normalizeDodgeThreshold(
        features.autoDodgeMinStars,
        defaults.features.autoDodgeMinStars
    );
    features.enderDustReminderThreshold = normalizeEnderDustReminderThreshold(
        features.enderDustReminderThreshold,
        defaults.features.enderDustReminderThreshold
    );
    features.enderDustReminderLastReading = normalizeEnderDustReminderLastReading(features.enderDustReminderLastReading);
    features.gamblerGeorgeReminderState = normalizeGamblerGeorgeReminderState(features.gamblerGeorgeReminderState);
    features.autoDodgeIncludePreset = normalizeDodgeIncludePreset(
        features.autoDodgeIncludePreset,
        defaults.features.autoDodgeIncludePreset
    );
    features.tabStatsBedwarsFields = normalizeTabStatsFields(features.tabStatsBedwarsFields, 'BEDWARS');
    Object.assign(features, normalizeBedwarsTabSettings(features));
    features.tabStatsSkywarsFields = normalizeTabStatsFields(features.tabStatsSkywarsFields, 'SKYWARS');
    features.tabStatsDuelsFields = normalizeTabStatsFields(features.tabStatsDuelsFields, 'DUELS');
    features.nametagDuelsPrefix = normalizeDuelsNametagStat(features.nametagDuelsPrefix, 'wlr');
    features.nametagDuelsSuffix = normalizeDuelsNametagStat(features.nametagDuelsSuffix, 'kdr');
    features.tabStatsTagDisplayMode = normalizeNametagTagDisplayMode(features.tabStatsTagDisplayMode, 'full');
    features.tabStatsLabelStyle = normalizeTabStatsLabelStyle(features.tabStatsLabelStyle, defaults.features.tabStatsLabelStyle);
    features.tabStatsBedwarsLabelStyle = normalizeTabStatsLabelStyle(features.tabStatsBedwarsLabelStyle, features.tabStatsLabelStyle);
    features.tabStatsSkywarsLabelStyle = normalizeTabStatsLabelStyle(features.tabStatsSkywarsLabelStyle, features.tabStatsLabelStyle);
    features.tabStatsDuelsLabelStyle = normalizeTabStatsLabelStyle(features.tabStatsDuelsLabelStyle, features.tabStatsLabelStyle);
    features.chatPrefixAccentHex = normalizeChatPrefixAccentHex(
        features.chatPrefixAccentHex,
        defaults.features.chatPrefixAccentHex
    );
    Object.assign(features, normalizeSessionFeatureSettings(features), normalizeUrchinRequestSettings(features), normalizeHypixelRequestSettings(features));
    [
        ['nametagTeammatesPrefix', 'nametagTeammatesPrefixFallback'],
        ['nametagTeammatesSuffix', 'nametagTeammatesSuffixFallback'],
        ['nametagThreatsPrefix', 'nametagThreatsPrefixFallback'],
        ['nametagThreatsSuffix', 'nametagThreatsSuffixFallback'],
        ['nametagOthersPrefix', 'nametagOthersPrefixFallback'],
        ['nametagOthersSuffix', 'nametagOthersSuffixFallback']
    ].forEach(([primaryKey, fallbackKey]) => {
        features[primaryKey] = normalizeNametagStat(features[primaryKey], defaults.features[primaryKey]);
        features[fallbackKey] = normalizeNametagFallback(
            features[primaryKey],
            normalizeNametagStat(features[fallbackKey], defaults.features[fallbackKey])
        );
    });
    features.autoScanOnGameStart = true;
    return features;
}

function saveFeatureSettings(features) {
    const current = readJson(paths.features, savedFeatureDefaults);
    const next = { ...defaults.features, ...current, ...(features || {}) };
    const hasIncomingSidebarSetting = Object.prototype.hasOwnProperty.call(features || {}, 'bedwarsSidebarTeamColorsEnabled');
    const hasStoredSidebarSetting = Object.prototype.hasOwnProperty.call(current || {}, 'bedwarsSidebarTeamColorsEnabled');
    const bedwarsSidebarTeamColorsEnabled = hasIncomingSidebarSetting
        ? Boolean(features.bedwarsSidebarTeamColorsEnabled)
        : hasStoredSidebarSetting
            ? Boolean(current.bedwarsSidebarTeamColorsEnabled)
            : Boolean(next.accentBedwarsEventLabelsEnabled);
    writeJson(paths.features, {
        ...require('./src/chat/lobbySpamSettings').normalizeLobbySpamSettings(next),
        ...normalizeUrchinRequestSettings(next),
        ...normalizeHypixelRequestSettings(next),
        nickRoll: require('./src/nick/settings').normalizeSettings(next.nickRoll),
        _profileRevision: typeof next._profileRevision === 'string' ? next._profileRevision : '',
        dailyReward: require('./src/rewards/settings').normalizeSettings(next.dailyReward),
        chatPrefixAccentHex: normalizeChatPrefixAccentHex(
            next.chatPrefixAccentHex,
            defaults.features.chatPrefixAccentHex
        ),
        accentBedwarsEventLabelsEnabled: next.accentBedwarsEventLabelsEnabled !== undefined
            ? Boolean(next.accentBedwarsEventLabelsEnabled)
            : defaults.features.accentBedwarsEventLabelsEnabled,
        bedwarsSidebarTeamColorsEnabled,
        bedwarsLobbyScoreboardEnabled: next.bedwarsLobbyScoreboardEnabled === true,
        bedwarsLobbyScoreboardStyle: normalizeLobbyScoreboardStyle(next.bedwarsLobbyScoreboardStyle),
        bedwarsLobbyScoreboardDecimals: normalizeLobbyScoreboardDecimals(next.bedwarsLobbyScoreboardDecimals),
        anticheatEnabled: next.anticheatEnabled !== undefined ? Boolean(next.anticheatEnabled) : defaults.features.anticheatEnabled,
        anticheatScaffoldEnabled: next.anticheatScaffoldEnabled !== undefined ? Boolean(next.anticheatScaffoldEnabled) : defaults.features.anticheatScaffoldEnabled,
        anticheatAutoblockEnabled: false, // Fixed; ignore legacy saved toggles.
        anticheatStasisEnabled: false, // Fixed; ignore legacy saved toggles.
        anticheatPossibleAlertsEnabled: true, // Fixed; ignore legacy saved toggles.
        anticheatTeamAlertsEnabled: next.anticheatTeamAlertsEnabled !== undefined ? Boolean(next.anticheatTeamAlertsEnabled) : defaults.features.anticheatTeamAlertsEnabled,
        anticheatPartyBroadcastEnabled: next.anticheatPartyBroadcastEnabled !== undefined ? Boolean(next.anticheatPartyBroadcastEnabled) : defaults.features.anticheatPartyBroadcastEnabled,
        tabStatsEnabled: Boolean(next.tabStatsEnabled),
        tabStatsShowFirstRush: next.tabStatsShowFirstRush === true,
        tabStatsShowRankedFirstRush: next.tabStatsShowRankedFirstRush === true,
        autoScanOnGameStart: true,
        quickMathsEnabled: next.quickMathsEnabled !== undefined
            ? Boolean(next.quickMathsEnabled)
            : defaults.features.quickMathsEnabled,
        autoGamblerEnabled: false, // Retired; ignore legacy saved values.
        lobbyNickAlertsEnabled: next.lobbyNickAlertsEnabled === true,
        lobbyNickAlertsDelaySeconds: normalizeLobbyNickAlertDelay(next.lobbyNickAlertsDelaySeconds),
        autoSkinDenickEnabled: Boolean(next.autoSkinDenickEnabled),
        autoStatsDenickEnabled: Boolean(next.autoStatsDenickEnabled),
        autoSaveTeammateNicknames: true,
        shareOwnNicknameEnabled: next.shareOwnNicknameEnabled !== false,
        autoSaveSharedNicknamesEnabled: true,
        denickChatAnnouncementsEnabled: Boolean(next.denickChatAnnouncementsEnabled),
        denickPartyAnnounceEnabled: Boolean(next.denickPartyAnnounceEnabled),
        lobbyChatStatsEnabled: Boolean(next.lobbyChatStatsEnabled),
        lobbyChatStatsMentionEnabled: Boolean(next.lobbyChatStatsMentionEnabled),
        lobbyChatStatsDmEnabled: Boolean(next.lobbyChatStatsDmEnabled),
        lobbyChatStatsTriggerEnabled: Boolean(next.lobbyChatStatsTriggerEnabled),
        pregameChatStatsEnabled: Boolean(next.pregameChatStatsEnabled),
        queueTimeEnabled: next.queueTimeEnabled !== undefined ? Boolean(next.queueTimeEnabled) : defaults.features.queueTimeEnabled,
        queueTimePartyChatEnabled: Boolean(next.queueTimePartyChatEnabled),
        partySplitWarningsEnabled: next.partySplitWarningsEnabled !== undefined
            ? Boolean(next.partySplitWarningsEnabled)
            : defaults.features.partySplitWarningsEnabled,
        autoDodgeEnabled: next.autoDodgeEnabled !== undefined
            ? Boolean(next.autoDodgeEnabled)
            : defaults.features.autoDodgeEnabled,
        autoDodgeLeaveMode: next.autoDodgeLeaveMode === 'instant' ? 'instant' : 'before_start',
        autoDodgeDelaySeconds: normalizeDodgeDelaySeconds(
            next.autoDodgeDelaySeconds,
            defaults.features.autoDodgeDelaySeconds
        ),
        autoDodgeTaggedPlayers: next.autoDodgeTaggedPlayers !== undefined
            ? Boolean(next.autoDodgeTaggedPlayers)
            : defaults.features.autoDodgeTaggedPlayers,
        autoDodgeNickedPlayers: next.autoDodgeNickedPlayers !== undefined
            ? Boolean(next.autoDodgeNickedPlayers)
            : defaults.features.autoDodgeNickedPlayers,
        autoDodgeStatThreats: next.autoDodgeStatThreats !== undefined
            ? Boolean(next.autoDodgeStatThreats)
            : defaults.features.autoDodgeStatThreats,
        autoDodgeIncludePreset: normalizeDodgeIncludePreset(
            next.autoDodgeIncludePreset,
            defaults.features.autoDodgeIncludePreset
        ),
        autoDodgeMinFkdr: normalizeDodgeThreshold(
            next.autoDodgeMinFkdr,
            defaults.features.autoDodgeMinFkdr
        ),
        autoDodgeMinStars: normalizeDodgeThreshold(
            next.autoDodgeMinStars,
            defaults.features.autoDodgeMinStars
        ),
        enderDustReminderEnabled: next.enderDustReminderEnabled !== undefined
            ? Boolean(next.enderDustReminderEnabled)
            : defaults.features.enderDustReminderEnabled,
        enderDustReminderThreshold: normalizeEnderDustReminderThreshold(
            next.enderDustReminderThreshold,
            defaults.features.enderDustReminderThreshold
        ),
        enderDustReminderLastReading: normalizeEnderDustReminderLastReading(next.enderDustReminderLastReading),
        gamblerGeorgeReminderEnabled: next.gamblerGeorgeReminderEnabled !== undefined
            ? Boolean(next.gamblerGeorgeReminderEnabled)
            : defaults.features.gamblerGeorgeReminderEnabled,
        gamblerGeorgeReminderState: normalizeGamblerGeorgeReminderState(next.gamblerGeorgeReminderState),
        partyOverviewEnabled: next.partyOverviewEnabled !== undefined
            ? Boolean(next.partyOverviewEnabled)
            : defaults.features.partyOverviewEnabled,
        overlayAutoAddOutsideGamesOnly: true,
        overlayAutoClearOnGameStartEnd: true,
        showDenickedRealIgn: Boolean(next.showDenickedRealIgn),
        showTagsInTabStats: Boolean(next.showTagsInTabStats),
        nametagOverlayEnabled: next.nametagOverlayEnabled !== undefined
            ? Boolean(next.nametagOverlayEnabled)
            : defaults.features.nametagOverlayEnabled,
        nametagStarBracketsEnabled: next.nametagStarBracketsEnabled !== undefined
            ? Boolean(next.nametagStarBracketsEnabled)
            : defaults.features.nametagStarBracketsEnabled,
        nametagTagDisplayMode: normalizeNametagTagDisplayMode(
            next.nametagTagDisplayMode,
            defaults.features.nametagTagDisplayMode
        ),
        apiKillSwitchEnabled: next.apiKillSwitchEnabled !== undefined
            ? Boolean(next.apiKillSwitchEnabled)
            : defaults.features.apiKillSwitchEnabled,
        proxyHealthWarningsEnabled: next.proxyHealthWarningsEnabled !== undefined
            ? Boolean(next.proxyHealthWarningsEnabled)
            : defaults.features.proxyHealthWarningsEnabled,
        // Local session tracking. These MUST be listed here: this writer is an
        // explicit whitelist, so a key missing from it is silently dropped on
        // every save and then springs back to its default on the next
        // reloadConfig() — which is exactly what made /session recap off
        // revert by itself.
        denickRealIgnNametags: next.denickRealIgnNametags !== undefined
            ? Boolean(next.denickRealIgnNametags)
            : defaults.features.denickRealIgnNametags,
        denickRealSkin: next.denickRealSkin !== undefined
            ? Boolean(next.denickRealSkin)
            : defaults.features.denickRealSkin,
        denickRealIgnChat: next.denickRealIgnChat !== undefined
            ? Boolean(next.denickRealIgnChat)
            : defaults.features.denickRealIgnChat,
        friendAliasEnabled: next.friendAliasEnabled !== undefined
            ? Boolean(next.friendAliasEnabled)
            : defaults.features.friendAliasEnabled,
        friendAliasNametags: next.friendAliasNametags !== undefined
            ? Boolean(next.friendAliasNametags)
            : defaults.features.friendAliasNametags,
        friendAliasChat: next.friendAliasChat !== undefined
            ? Boolean(next.friendAliasChat)
            : defaults.features.friendAliasChat,
        friendAliasTabStats: next.friendAliasTabStats !== undefined
            ? Boolean(next.friendAliasTabStats)
            : defaults.features.friendAliasTabStats,
        friendAliasShowRealIgn: next.friendAliasShowRealIgn !== undefined
            ? Boolean(next.friendAliasShowRealIgn)
            : defaults.features.friendAliasShowRealIgn,
        sessionTrackingEnabled: next.sessionTrackingEnabled !== undefined
            ? Boolean(next.sessionTrackingEnabled)
            : defaults.features.sessionTrackingEnabled,
        gameRecapEnabled: next.gameRecapEnabled !== undefined
            ? Boolean(next.gameRecapEnabled)
            : defaults.features.gameRecapEnabled,
        replayDetailsEnabled: next.replayDetailsEnabled !== undefined
            ? Boolean(next.replayDetailsEnabled)
            : defaults.features.replayDetailsEnabled,
        ...normalizeSessionFeatureSettings(next),
        shareTagsAuto: next.shareTagsAuto !== undefined
            ? Boolean(next.shareTagsAuto)
            : defaults.features.shareTagsAuto,
        shareTagsFancy: next.shareTagsFancy !== undefined
            ? Boolean(next.shareTagsFancy)
            : defaults.features.shareTagsFancy,
        shareTagsTeamSummary: next.shareTagsTeamSummary === true,
        shareTagsAutoMethod: next.shareTagsAutoMethod === true,
        shareTagsColorLocal: next.shareTagsColorLocal !== undefined
            ? Boolean(next.shareTagsColorLocal)
            : defaults.features.shareTagsColorLocal,
        shareTagsMonthlyFkdr: next.shareTagsMonthlyFkdr !== undefined
            ? Boolean(next.shareTagsMonthlyFkdr)
            : defaults.features.shareTagsMonthlyFkdr,
        shareTagsIncludeTagged: next.shareTagsIncludeTagged !== undefined
            ? Boolean(next.shareTagsIncludeTagged)
            : defaults.features.shareTagsIncludeTagged,
        shareTagsIncludeNicks: next.shareTagsIncludeNicks !== undefined
            ? Boolean(next.shareTagsIncludeNicks)
            : defaults.features.shareTagsIncludeNicks,
        shareTagsIncludeThreats: next.shareTagsIncludeThreats !== undefined
            ? Boolean(next.shareTagsIncludeThreats)
            : defaults.features.shareTagsIncludeThreats,
        shareTagsGroupByTeam: true,
        shareTagsDestination: normalizeShareDestination(
            next.shareTagsDestination,
            defaults.features.shareTagsDestination
        ),
        tabStatsBedwarsMode: normalizeTabStatsModeSetting(
            next.tabStatsBedwarsMode,
            defaults.features.tabStatsBedwarsMode
        ),
        tabStatsSkywarsMode: normalizeTabStatsModeSetting(
            next.tabStatsSkywarsMode,
            defaults.features.tabStatsSkywarsMode
        ),
        tabStatsShowKillRatio: next.tabStatsShowKillRatio !== undefined
            ? Boolean(next.tabStatsShowKillRatio)
            : defaults.features.tabStatsShowKillRatio,
        tabStatsShowWinRatio: next.tabStatsShowWinRatio !== undefined
            ? Boolean(next.tabStatsShowWinRatio)
            : defaults.features.tabStatsShowWinRatio,
        tabStatsBedwarsFields: normalizeTabStatsFields(next.tabStatsBedwarsFields, 'BEDWARS'),
        ...normalizeBedwarsTabSettings(next),
        tabStatsSkywarsFields: normalizeTabStatsFields(next.tabStatsSkywarsFields, 'SKYWARS'),
        tabStatsDuelsFields: normalizeTabStatsFields(next.tabStatsDuelsFields, 'DUELS'),
        nametagDuelsPrefix: normalizeDuelsNametagStat(next.nametagDuelsPrefix, 'wlr'),
        nametagDuelsSuffix: normalizeDuelsNametagStat(next.nametagDuelsSuffix, 'kdr'),
        tabStatsTagDisplayMode: normalizeNametagTagDisplayMode(next.tabStatsTagDisplayMode, 'full'),
        tabStatsLabelStyle: normalizeTabStatsLabelStyle(next.tabStatsLabelStyle, defaults.features.tabStatsLabelStyle),
        tabStatsBedwarsLabelStyle: normalizeTabStatsLabelStyle(next.tabStatsBedwarsLabelStyle, normalizeTabStatsLabelStyle(next.tabStatsLabelStyle)),
        tabStatsSkywarsLabelStyle: normalizeTabStatsLabelStyle(next.tabStatsSkywarsLabelStyle, normalizeTabStatsLabelStyle(next.tabStatsLabelStyle)),
        tabStatsDuelsLabelStyle: normalizeTabStatsLabelStyle(next.tabStatsDuelsLabelStyle, normalizeTabStatsLabelStyle(next.tabStatsLabelStyle)),
        nametagScope: normalizeNametagScope(
            next.nametagScope,
            defaults.features.nametagScope
        ),
        // Per-audience nametag config. Each audience (teammates / enemy threats
        // / everyone else) toggles independently and picks a prefix + suffix stat,
        // with an optional fallback for each slot when the primary has no data.
        nametagTeammatesEnabled: next.nametagTeammatesEnabled !== undefined
            ? Boolean(next.nametagTeammatesEnabled)
            : defaults.features.nametagTeammatesEnabled,
        nametagTeammatesPrefix: normalizeNametagStat(next.nametagTeammatesPrefix, defaults.features.nametagTeammatesPrefix),
        nametagTeammatesPrefixFallback: normalizeNametagFallback(next.nametagTeammatesPrefix, next.nametagTeammatesPrefixFallback),
        nametagTeammatesSuffix: normalizeNametagStat(next.nametagTeammatesSuffix, defaults.features.nametagTeammatesSuffix),
        nametagTeammatesSuffixFallback: normalizeNametagFallback(next.nametagTeammatesSuffix, next.nametagTeammatesSuffixFallback),
        nametagThreatsEnabled: next.nametagThreatsEnabled !== undefined
            ? Boolean(next.nametagThreatsEnabled)
            : defaults.features.nametagThreatsEnabled,
        nametagThreatsPrefix: normalizeNametagStat(next.nametagThreatsPrefix, defaults.features.nametagThreatsPrefix),
        nametagThreatsPrefixFallback: normalizeNametagFallback(next.nametagThreatsPrefix, next.nametagThreatsPrefixFallback),
        nametagThreatsSuffix: normalizeNametagStat(next.nametagThreatsSuffix, defaults.features.nametagThreatsSuffix),
        nametagThreatsSuffixFallback: normalizeNametagFallback(next.nametagThreatsSuffix, next.nametagThreatsSuffixFallback),
        nametagOthersEnabled: next.nametagOthersEnabled !== undefined
            ? Boolean(next.nametagOthersEnabled)
            : defaults.features.nametagOthersEnabled,
        nametagOthersPrefix: normalizeNametagStat(next.nametagOthersPrefix, defaults.features.nametagOthersPrefix),
        nametagOthersPrefixFallback: normalizeNametagFallback(next.nametagOthersPrefix, next.nametagOthersPrefixFallback),
        nametagOthersSuffix: normalizeNametagStat(next.nametagOthersSuffix, defaults.features.nametagOthersSuffix),
        nametagOthersSuffixFallback: normalizeNametagFallback(next.nametagOthersSuffix, next.nametagOthersSuffixFallback)
    });
}

function normalizeChatTriggers(triggers) {
    const raw = Array.isArray(triggers)
        ? triggers
        : Array.isArray(triggers?.triggers)
            ? triggers.triggers
            : [];
    const seen = new Set();
    return raw
        .map(value => String(value || '').replace(/\s+/g, ' ').trim())
        .filter(value => value.length > 0 && value.length <= 24)
        .filter(value => {
            const key = value.toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
}

function loadChatTriggerSettings() {
    const loaded = readJson(paths.chatTriggers, defaults.chatTriggers);
    const triggers = normalizeChatTriggers(loaded.triggers);
    return {
        triggers: triggers.length ? triggers : defaults.chatTriggers.triggers.slice()
    };
}

function saveChatTriggerSettings(settings) {
    const triggers = normalizeChatTriggers(settings?.triggers ?? settings);
    writeJson(paths.chatTriggers, { triggers });
    return loadChatTriggerSettings();
}

function loadServerSettings() {
    const loaded = readJson(paths.server, defaults.server);
    return {
        proxyDirectPort: Number(loaded.proxyDirectPort) || defaults.server.proxyDirectPort,
        proxyFailoverPort: Number(loaded.proxyFailoverPort) || defaults.server.proxyFailoverPort,
        proxyCustomPort: Number(loaded.proxyCustomPort) || 0,
        proxyDirectHost: loaded.proxyDirectHost || defaults.server.proxyDirectHost,
        proxyFailoverHost: loaded.proxyFailoverHost || defaults.server.proxyFailoverHost,
        proxyCustomHost: loaded.proxyCustomHost || defaults.server.proxyCustomHost,
        healthPort: Number(loaded.healthPort) || defaults.server.healthPort
    };
}

function saveServerSettings(server) {
    const input = server || {};
    const next = {
        proxyDirectPort: input.proxyDirectPort,
        proxyFailoverPort: input.proxyFailoverPort,
        proxyCustomPort: input.proxyCustomPort,
        proxyDirectHost: input.proxyDirectHost,
        proxyFailoverHost: input.proxyFailoverHost,
        proxyCustomHost: input.proxyCustomHost,
        healthPort: input.healthPort
    };
    writeJson(paths.server, { ...defaults.server, ...next });
}

function loadAllSettings() {
    return {
        keys: loadKeys(),
        keyMeta: loadKeyMeta(),
        scan: loadScanSettings(),
        features: loadFeatureSettings(),
        chatTriggers: loadChatTriggerSettings(),
        server: loadServerSettings()
    };
}

function saveAllSettings(settings) {
    if (settings.keys) saveKeys(settings.keys);
    if (settings.scan) saveScanSettings(settings.scan);
    if (settings.features) saveFeatureSettings(settings.features);
    if (settings.chatTriggers) saveChatTriggerSettings(settings.chatTriggers);
    if (settings.server) saveServerSettings(settings.server);
    return loadAllSettings();
}

module.exports = {
    paths,
    defaults,
    DEFAULT_CHAT_PREFIX_ACCENT_HEX,
    normalizeChatPrefixAccentHex,
    normalizeTabStatsModeSetting,
    normalizeTabStatsFields,
    normalizeTabStatsLabelStyle,
    normalizeShareDestination,
    normalizeNametagScope,
    normalizeNametagStat,
    normalizeNametagTagDisplayMode,
    normalizeSessionFeatureSettings,
    NAMETAG_STAT_CHOICES,
    formatKeyTimestamp,
    loadKeys,
    loadKeyState,
    loadKeyMeta,
    saveKeys,
    snoozeHypixelKeyReminder,
    loadScanSettings,
    saveScanSettings,
    loadFeatureSettings,
    saveFeatureSettings,
    saveProfileSettings,
    loadChatTriggerSettings,
    saveChatTriggerSettings,
    loadServerSettings,
    saveServerSettings,
    loadAllSettings,
    saveAllSettings
};
