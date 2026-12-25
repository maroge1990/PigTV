/**
 * What PUT /api/settings may save (#655): each setting's kind and range. It kept whatever it was sent, so a finish-late of
 * "abc" or an update interval of "weekly" was stored, and the guide then quietly stopped updating. A key that is no
 * setting is left out without an error: an older or newer client may send one.
 * `recordingsPath` and the webhook have checks of their own in the route.
 */
import { USER_AGENT_PRESETS, getDefaultSettings } from '../db.mts';

type Check = (value: unknown) => { value: unknown } | { why: string };

const whole = (what: string, min: number, max: number): Check => (value) => {
    const n = typeof value === 'string' && value.trim() ? Number(value) : value;
    return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max ? { value: n } : { why: `${what} must be a whole number from ${min} to ${max}.` };
};
const onOff = (what: string): Check => (value) => (typeof value === 'boolean' ? { value } : { why: `${what} must be on or off.` });

const CHECKS: Record<string, Check> = {
    lastVolume: whole('The volume', 0, 100),
    // stored as text, as it always was; 0 is "Manual only"
    epgRefreshInterval: (value) => {
        const hours = whole('The update interval', 0, 168)(value);
        return 'why' in hours ? { why: 'The update interval must be a whole number of hours, or 0 for manual only.' } : { value: String(hours.value) };
    },
    userAgentPreset: (value) => (value === 'custom' || (typeof value === 'string' && Object.hasOwn(USER_AGENT_PRESETS, value)) ? { value } : { why: 'That User-Agent is not one of the choices.' }),
    // it goes into a request header
    userAgentCustom: (value) => (typeof value === 'string' && value.length <= 500 && /^[\x20-\x7e]*$/.test(value) ? { value } : { why: 'The custom User-Agent must be one line of plain characters.' }),
    relayEnabled: onOff('In-stream recovery'),
    standbyEnabled: onOff('The standby'),
    recordingsPath: (value) => (typeof value === 'string' ? { value } : { why: 'The recordings folder must be a path.' }),
    defaultPreBufferMin: whole('Start early', 0, 60),
    defaultPostBufferMin: whole('Finish late', 0, 180),
    minFreeSpaceGB: whole('The free space to keep', 0, 1e9),
    maxProviderStreams: whole('The number of streams', 1, 100),
    viewerIdleTimeoutSec: whole('The idle time', 1, 86400),
    recordingPromptLeadMin: whole('The warning before a recording', 0, 1440),
    adDetectionEnabled: onOff('Finding advert breaks'),
    adAutoSkip: onOff('Skipping advert breaks'),
    notifyWebhookUrl: (value) => ({ value }),
    notifyWebhookFormat: (value) => ({ value })
};

/** The settings to save, or `why` one of them cannot be: then none is. */
export function checkSettings(sent: Record<string, unknown>): { updates: Record<string, unknown> } | { why: string } {
    const updates: Record<string, unknown> = {}, known = getDefaultSettings();
    for (const [key, value] of Object.entries(sent)) {
        if (value === undefined) continue;
        if (!Object.hasOwn(CHECKS, key)) {
            if (Object.hasOwn(known, key)) updates[key] = value; // a fixed setting: the store leaves it alone (D-92)
            continue;
        }
        const checked = CHECKS[key]!(value);
        if ('why' in checked) return checked;
        updates[key] = checked.value;
    }
    return { updates };
}
