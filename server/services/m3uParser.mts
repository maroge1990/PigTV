/**
 * M3U Playlist Parser (Streaming)
 * Parses EXTM3U format playlists and extracts channel information line-by-line
 */

import readline from 'readline';
import streamApi from 'stream';
import { stripBadgeSuffix } from './textCleanup.mts';
import { providerFetch } from './providerFetch.mts'; // #106: deadline and the configured User-Agent
import fs from 'fs';

const { Readable } = streamApi;

/**
 * Generate a simple stable ID from name and group
 * @param {string} name - Channel name
 * @param {string} group - Group title
 * @returns {string} Stable ID
 */
interface Extinf { duration: number; tvgId: string | null; tvgName: string | null; tvgLogo: string | null; groupTitle: string | null; name: string | null }

function generateStableId(name: string | null, group: string | null) {
    const str = `${name || 'unknown'}:${group || 'unknown'}`;
    // Simple hash function
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash = hash & hash; // Convert to 32bit integer
    }
    return `m3u_${Math.abs(hash).toString(36)}`;
}

/**
 * #631: the channel's name in an EXTINF line: what follows the first comma outside a quoted attribute, commas of its own included
 * ("US: News, Weather & Sport"; it used to be cut at the last one). A value that holds quotes itself (tvg-name="The "A, B" Show")
 * can put that comma inside it: with an attribute or an odd quote after it, the name follows the last one. null without a comma.
 */
function nameIn(rest: string): string | null {
    let quoted = false;
    for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '"') quoted = quoted ? false : rest[i - 1] === '=';
        else if (rest[i] === ',' && !quoted) {
            const name = rest.slice(i + 1);
            const inValue = /\s[\w-]+="/.test(name) || (name.match(/"/g) ?? []).length % 2;
            return (inValue ? name.slice(name.lastIndexOf(',') + 1) : name).trim();
        }
    }
    return rest.includes(',') ? rest.slice(rest.lastIndexOf(',') + 1).trim() : null;
}

/**
 * Parse EXTINF line and extract attributes
 * @param {string} line - EXTINF line
 * @returns {Object} Parsed channel info
 */
function parseExtinf(line: string) {
    const info: Extinf = {
        duration: -1,
        tvgId: null,
        tvgName: null,
        tvgLogo: null,
        groupTitle: null,
        name: null
    };

    // Extract duration and rest
    const match = line.match(/#EXTINF:(-?\d+\.?\d*)\s*(.*)/);
    if (!match) return info;

    info.duration = parseFloat(match[1]!);
    const rest = match[2]!;

    // Extract attributes using regex
    const attrPatterns = {
        tvgId: /tvg-id="([^"]*)"/i,
        tvgName: /tvg-name="([^"]*)"/i,
        tvgLogo: /tvg-logo="([^"]*)"/i,
        groupTitle: /group-title="([^"]*)"/i
    };

    for (const [key, pattern] of Object.entries(attrPatterns)) {
        const attrMatch = rest.match(pattern);
        if (attrMatch) {
            info[key as 'tvgId'] = attrMatch[1]!;
        }
    }

    const name = nameIn(rest);
    if (name !== null) {
        info.name = name;
    } else {
        // Fallback: use tvg-name or the whole rest
        info.name = info.tvgName || rest.trim();
    }

    // Some providers append a decorative small-caps "ᴸɪᴠᴇ" badge to the name
    // (e.g. "NFL 16 ᴸɪᴠᴇ"); strip it at ingest so every client benefits.
    info.name = stripBadgeSuffix(info.name);

    // Generate ID if not present
    if (!info.tvgId) {
        info.tvgId = info.name ? info.name.toLowerCase().replace(/\s+/g, '_') : `channel_${Date.now()}`;
    }

    return info;
}

/**
 * Parse M3U content (Stream or String)
 * @param {Readable|string} input - M3U content as Stream or String
 * @returns {Promise<{ channels: Array, groups: Array }>}
 */
async function parse(input: string | NodeJS.ReadableStream) {
    const channels: any[] = [];
    const groupsSet = new Set();
    let currentInfo = null;
    let currentGroup = null; // the last #EXTGRP's; a group-title is its own channel's alone (#636)

    let lines;

    if (typeof input === 'string') {
        // Handle string input directly
        lines = input.split(/\r?\n/);
    } else {
        // Handle stream input
        const rl = readline.createInterface({
            input: input,
            crlfDelay: Infinity
        });
        lines = rl;
    }

    for await (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        if (trimmed.startsWith('#EXTINF:')) {
            // Parse EXTINF line
            currentInfo = parseExtinf(trimmed);
            if (currentInfo.groupTitle) {
                groupsSet.add(currentInfo.groupTitle);
            }
        } else if (trimmed.startsWith('#EXTGRP:')) {
            // Parse EXTGRP line (alternative group specification)
            currentGroup = trimmed.substring(8).trim();
            groupsSet.add(currentGroup);
            if (currentInfo) {
                currentInfo.groupTitle = currentGroup;
            }
        } else if (!trimmed.startsWith('#')) {
            // This is a stream URL
            if (currentInfo) {
                const groupTitle = currentInfo.groupTitle || currentGroup || 'Uncategorized';
                groupsSet.add(groupTitle);
                // Generate a stable ID: use tvgId if present, otherwise hash name+group
                const stableId = currentInfo.tvgId || generateStableId(currentInfo.name, groupTitle);

                channels.push({
                    ...currentInfo,
                    id: stableId,
                    url: trimmed,
                    groupTitle: groupTitle
                });
                currentInfo = null;
            }
        }
    }

    // Convert groups to array of objects
    const groups = Array.from(groupsSet).map((name, index) => ({
        id: `group_${index}`,
        name,
        channelCount: channels.filter((c: any) => c.groupTitle === name).length
    }));

    return { channels, groups };
}

/**
 * Fetch and parse M3U from URL
 * @param {string} url - M3U playlist URL
 * @returns {Promise<{ channels: Array, groups: Array }>}
 */
async function fetchAndParse(url: string) {
    const response = await providerFetch(url, 'playlist');
    if (!response.ok) {
        throw new Error(`Failed to fetch M3U: ${response.status} ${response.statusText}`);
    }

    // Check if body is a Node.js stream (undici/node-fetch) or web stream
    let stream: any;
    if (response.body && typeof (response.body as any).pipe === 'function') {
        stream = response.body as any;
    } else if (response.body) {
        // Convert Web Stream to Node Readable for readline
        stream = Readable.fromWeb(response.body);
    } else {
        // Fallback for empty body
        stream = Readable.from([]);
    }

    return parse(stream);
}

/**
 * Parse M3U content as a streaming async generator (memory-efficient)
 * Yields batches of channels to avoid loading entire playlist into memory.
 * 
 * @param {Readable|string} input - M3U content as Stream or String
 * @param {number} batchSize - Number of channels per batch (default: 500)
 * @yields {{ channels: Array, groups: Set, isLast: boolean }}
 */
async function* parseStreaming(input: string | NodeJS.ReadableStream, batchSize = 500) {
    const groupsSet = new Set();
    let currentInfo = null;
    let currentGroup = null; // the last #EXTGRP's; a group-title is its own channel's alone (#636)
    let batch = [];
    let count = 0;
    let credentials = null; // 0168: the #EXT-X-CREDENTIALS header line, if the playlist has one

    let lines;
    if (typeof input === 'string') {
        lines = input.split(/\r?\n/);
    } else {
        const rl = readline.createInterface({
            input: input,
            crlfDelay: Infinity
        });
        lines = rl;
    }

    for await (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        if (trimmed.startsWith('#EXT-X-CREDENTIALS:')) {
            credentials = trimmed;
        } else if (trimmed.startsWith('#EXTINF:')) {
            currentInfo = parseExtinf(trimmed);
            if (currentInfo.groupTitle) {
                groupsSet.add(currentInfo.groupTitle);
            }
        } else if (trimmed.startsWith('#EXTGRP:')) {
            currentGroup = trimmed.substring(8).trim();
            groupsSet.add(currentGroup);
            if (currentInfo) {
                currentInfo.groupTitle = currentGroup;
            }
        } else if (!trimmed.startsWith('#')) {
            if (currentInfo) {
                const groupTitle = currentInfo.groupTitle || currentGroup || 'Uncategorized';
                groupsSet.add(groupTitle);
                const stableId = currentInfo.tvgId || generateStableId(currentInfo.name, groupTitle);

                count++;
                batch.push({
                    ...currentInfo,
                    id: stableId,
                    url: trimmed,
                    groupTitle: groupTitle,
                    position: count
                });
                currentInfo = null;

                // Yield batch when full
                if (batch.length >= batchSize) {
                    yield { channels: batch, groups: groupsSet, isLast: false, credentials };
                    batch = [];
                }
            }
        }
    }

    // Yield remaining channels
    if (batch.length > 0) {
        yield { channels: batch, groups: groupsSet, isLast: true, credentials };
    } else {
        // Yield empty final batch with isLast=true so caller knows we're done
        yield { channels: [], groups: groupsSet, isLast: true, credentials };
    }
}

/**
 * Fetch and parse M3U from URL as streaming async generator (memory-efficient)
 * @param {string} url - M3U playlist URL
 * @param {number} batchSize - Number of channels per batch
 * @yields {{ channels: Array, groups: Set, isLast: boolean }}
 */
async function* fetchAndParseStreaming(url: string, batchSize = 500) {
    const response = await providerFetch(url, 'playlist');
    if (!response.ok) {
        throw new Error(`Failed to fetch M3U: ${response.status} ${response.statusText}`);
    }

    let stream: any;
    if (response.body && typeof (response.body as any).pipe === 'function') {
        stream = response.body as any;
    } else if (response.body) {
        stream = Readable.fromWeb(response.body);
    } else {
        stream = Readable.from([]);
    }

    yield* parseStreaming(stream, batchSize);
}

/** #237: the same parse over a playlist already downloaded to `file` (feedCheck.mts). */
async function* parseFileStreaming(file: string, batchSize = 500) {
    yield* parseStreaming(fs.createReadStream(file), batchSize);
}

/**
 * Fast count of entries in an M3U playlist (for size estimation)
 * Streams the file and counts #EXTINF lines without full parsing
 * @param {string} url - URL of the M3U playlist
 * @returns {Promise<number>} Number of entries
 */
async function countEntries(url: string) {
    const response = await providerFetch(url, 'playlist');

    if (!response.ok) {
        throw new Error(`Failed to fetch playlist: ${response.status}`);
    }

    let stream: any;
    if (response.body && typeof (response.body as any).pipe === 'function') {
        stream = response.body as any;
    } else if (response.body) {
        stream = Readable.fromWeb(response.body);
    } else {
        return 0;
    }

    return new Promise((resolve, reject) => {
        let count = 0;
        const rl = readline.createInterface({ input: stream!, crlfDelay: Infinity });

        rl.on('line', (line) => {
            if (line.startsWith('#EXTINF:')) {
                count++;
            }
        });

        rl.on('close', () => resolve(count));
        rl.on('error', reject);
    });
}

export { parse, parseExtinf, fetchAndParse, parseStreaming, fetchAndParseStreaming, parseFileStreaming, countEntries };

