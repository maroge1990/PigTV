/**
 * EPG (XMLTV) Parser (Streaming)
 * Parses XMLTV format EPG data and extracts channel/programme information using streaming XML parser
 */

// @ts-expect-error: sax ships no type declarations
import sax from 'sax';
import zlib from 'zlib';
import streamApi from 'stream';
import { stripBadgeSuffix } from './textCleanup.mts';
import { providerFetch } from './providerFetch.mts'; // #106: deadline and the configured User-Agent
import fs from 'fs';

const { Readable } = streamApi;

// 0152: XMLTV programme flags, as a bitmask (the same bits as sportsClassify.FLAGS; stored in
// epg_programs.flags): <previously-shown/> (with or without a start), <premiere/>, <new/>, and
// the non-standard <live/>; a <category>Live</category> counts as <live/>.
const PROGRAMME_FLAGS = { 'previously-shown': 1, premiere: 2, new: 4, live: 8 };
const LIVE_CATEGORY_RE = /^\s*live(?:\s+event)?\s*$/i;

/** Set a flag on a programme being parsed (a channel has no flags). */
/** A channel or programme being read from the XML: its fields are filled tag by tag. */
type XmlObject = any;

function markFlag(obj: XmlObject, tag: string) {
    if (obj && obj.flags !== undefined && PROGRAMME_FLAGS[tag as keyof typeof PROGRAMME_FLAGS]) obj.flags |= PROGRAMME_FLAGS[tag as keyof typeof PROGRAMME_FLAGS];
}

/**
 * Parse XMLTV date format (YYYYMMDDHHmmss +ZZZZ); the seconds may be missing.
 * @param {string} dateStr - XMLTV format date string
 * @returns {Date|null} null when it cannot be read (#630)
 */
function parseXmltvDate(dateStr: string | null | undefined) {
    if (!dateStr) return null;

    // Format: 20231225120000 +0000
    const match = dateStr.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{2}:?\d{2}|Z|UTC|GMT)?$/i);
    if (!match) {
        // Try ISO format fallback
        return readable(new Date(dateStr));
    }

    const [, year, month, day, hour, minute, second = '00', tz] = match;
    let isoStr = `${year}-${month}-${day}T${hour}:${minute}:${second}`;

    if (tz && /^[+-]/.test(tz)) {
        const tzHours = tz.substring(0, 3);
        const tzMins = tz.slice(-2);
        isoStr += `${tzHours}:${tzMins}`;
    } else {
        isoStr += 'Z';
    }

    return readable(new Date(isoStr));
}

const readable = (date: Date) => (Number.isFinite(date.getTime()) ? date : null);

/**
 * Parse XMLTV content (Stream or String)
 * @param {Readable|string} input - XMLTV content as Stream or String
 * @returns {Promise<{ channels: Array, programmes: Array }>}
 */
function parse(input: string | NodeJS.ReadableStream) {
    return new Promise((resolve, reject) => {
        const channels: XmlObject[] = [];
        const programmes: XmlObject[] = [];

        const saxStream = sax.createStream(true, { trim: true, normalize: true }); // strict mode

        let currentTag = null;
        let currentObject: XmlObject = null;
        let textBuffer = '';

        saxStream.on('error', function (this: any, e: Error) {
            // clear the error
            this._parser.error = null;
            this._parser.resume();
            console.warn('XML Parse Warning:', e.message);
        });

        saxStream.on('opentag', function (node: any) {
            currentTag = node.name;
            const attr = node.attributes;

            if (currentTag === 'channel') {
                currentObject = {
                    id: attr.id,
                    name: null, // Will be populated by display-name tag
                    icon: null,
                    url: null
                };
            } else if (currentTag === 'programme') {
                currentObject = {
                    channelId: attr.channel,
                    start: parseXmltvDate(attr.start),
                    stop: parseXmltvDate(attr.stop),
                    title: null,
                    subtitle: null,
                    description: null,
                    category: [],
                    icon: null,
                    date: null,
                    episodeNum: null,
                    flags: 0
                };
            } else if (currentTag === 'icon') {
                if (currentObject) {
                    currentObject.icon = attr.src;
                }
            } else {
                markFlag(currentObject, currentTag);
            }
            textBuffer = '';
        });

        saxStream.on('text', function (text: string) {
            textBuffer += text;
        });

        saxStream.on('cdata', function (text: string) {
            textBuffer += text;
        });

        saxStream.on('closetag', function (tagName: string) {
            if (tagName === 'channel') {
                if (currentObject) channels.push(currentObject);
                currentObject = null;
            } else if (tagName === 'programme') {
                if (currentObject) programmes.push(currentObject);
                currentObject = null;
            } else if (currentObject) {
                // Handle properties within objects
                switch (tagName) {
                    case 'display-name': // channel name
                        if (!currentObject.name) currentObject.name = stripBadgeSuffix(textBuffer);
                        break;
                    case 'url': // channel url
                        currentObject.url = textBuffer;
                        break;
                    case 'title':
                        currentObject.title = stripBadgeSuffix(textBuffer);
                        break;
                    case 'sub-title':
                        currentObject.subtitle = stripBadgeSuffix(textBuffer);
                        break;
                    case 'desc':
                        currentObject.description = textBuffer;
                        break;
                    case 'category':
                        if (textBuffer && currentObject.category) currentObject.category.push(textBuffer);
                        if (LIVE_CATEGORY_RE.test(textBuffer)) markFlag(currentObject, 'live');
                        break;
                    case 'date':
                        currentObject.date = textBuffer;
                        break;
                    case 'episode-num':
                        // Prefer system "xmltv_ns" or just take text
                        // Complex episode parsing logic can go here if needed
                        currentObject.episodeNum = textBuffer;
                        break;
                }
            }
        });

        saxStream.on('end', function () {
            resolve({ channels, programmes });
        });

        // Handle input type
        if (typeof input === 'string') {
            const inputStream = Readable.from([input]);
            inputStream.pipe(saxStream);
        } else {
            input.pipe(saxStream);
        }
    });
}

/**
 * Fetch and parse XMLTV from URL
 */
async function fetchAndParse(url: string) {
    const response = await providerFetch(url, 'guide');
    if (!response.ok) {
        throw new Error(`Failed to fetch EPG: ${response.status} ${response.statusText}`);
    }

    let stream: any;
    if (response.body && typeof (response.body as any).pipe === 'function') {
        stream = response.body;
    } else if (response.body) {
        stream = Readable.fromWeb(response.body);
    } else {
        stream = Readable.from([]);
    }

    // Check for GZIP
    // Note: We can't easily check for magic bytes on a stream without buffering.
    // We'll rely on response headers or file extension mostly, or try to peek.
    // For now, let's assume if content-encoding is gzip OR url ends in .gz

    // However, undici/fetch usually handles 'Content-Encoding: gzip' automatically transparently.
    // We only need to manually gunzip if the server serves it as application/octet-stream but it's actually gzipped, 
    // or if it's a .gz file download.

    // A robust way for streams is checking magic bytes, but that requires peeking.
    // Simplified approach: try to pipe through gunzip if the URL indicates it.

    const isGzipped = url.endsWith('.gz') || (response.headers.get('content-type') || '').includes('gzip');

    if (isGzipped) {
        const gunzip = zlib.createGunzip();
        stream.pipe(gunzip);
        return parse(gunzip);
    }

    // In the previous version we read magic bytes. 
    // To support that with streams we'd need a peek stream.
    // For now let's trust the transparent decompression of fetch or the URL.

    return parse(stream);
}

/**
 * Streaming EPG parser that yields batches of programmes (memory-efficient)
 * Channels are collected and returned with the first batch, then programmes are yielded in batches.
 * 
 * @param {string} url - XMLTV URL
 * @param {number} batchSize - Number of programmes per batch (default: 1000)
 * @yields {{ channels: Array|null, programmes: Array, isLast: boolean }}
 */
async function* fetchAndParseStreaming(url: string, batchSize = 1000) {
    const response = await providerFetch(url, 'guide');
    if (!response.ok) {
        throw new Error(`Failed to fetch EPG: ${response.status} ${response.statusText}`);
    }

    let stream: any;
    if (response.body && typeof (response.body as any).pipe === 'function') {
        stream = response.body;
    } else if (response.body) {
        stream = Readable.fromWeb(response.body);
    } else {
        stream = Readable.from([]);
    }

    const isGzipped = url.endsWith('.gz') || (response.headers.get('content-type') || '').includes('gzip');

    if (isGzipped) {
        const gunzip = zlib.createGunzip();
        // #166: pipe() does not carry an upstream error (a download deadline) on to the gunzip; the parser below
        // listens to the stream it is given, so the failure has to reach it.
        const body = stream;
        body.on('error', (err: Error) => gunzip.destroy(err));
        body.pipe(gunzip);
        stream = gunzip;
    }

    // Use async iterator pattern with SAX
    yield* parseStreaming(stream, batchSize);
}

/**
 * #237: the same parse over a guide already downloaded to `file` (feedCheck.mts), with the same gzip rule as above.
 */
async function* parseFileStreaming(file: string, url: string, contentType = '', batchSize = 1000) {
    let stream: any = fs.createReadStream(file);
    if (url.endsWith('.gz') || contentType.includes('gzip')) {
        const gunzip = zlib.createGunzip();
        const body = stream;
        body.on('error', (err: Error) => gunzip.destroy(err));
        body.pipe(gunzip);
        stream = gunzip;
    }
    yield* parseStreaming(stream, batchSize);
}

/** What parseStreaming yields: the channels once (with the first batch), and programmes by the batchful; with the last, whether the file had its closing tag. */
interface Batch { channels: XmlObject[] | null; programmes: XmlObject[]; isLast: boolean; closed?: boolean }

/** How much of a guide's end is searched for its closing tag: a comment can follow it. */
const TAIL = 4096;
/** Of a guide's faults in the text, the first few are logged: one fault can be on every line. */
const FAULTS_LOGGED = 5;

/**
 * Parse XMLTV as streaming async generator
 * @param {Readable} input - XMLTV stream
 * @param {number} batchSize - Number of programmes per batch
 * @yields {{ channels: Array|null, programmes: Array, isLast: boolean }}
 */
async function* parseStreaming(input: any, batchSize = 1000): AsyncGenerator<Batch> {
    const channels: XmlObject[] = [];
    let programmeBatch: XmlObject[] = [];
    let channelsYielded = false;

    // How many completed-but-not-yet-yielded batches can pile up before the
    // source is paused. The old code had no such limit and no queue either
    // - a single pendingBatch slot, overwritten by whichever batch finished
    // most recently. Two batches completing before the consumer loop got a
    // chance to read it meant the first one vanished with no error, no log
    // line - just a channel that silently "has no EPG today". A real queue
    // fixes the loss on its own; this limit is what keeps that queue from
    // growing unboundedly if the consumer (a synchronous DB insert per
    // batch, in guideWrite.mts) is ever slower than parsing, which bursty
    // gzip input can otherwise outrun by a wide margin.
    const BATCH_QUEUE_LIMIT = 3;

    const saxStream = sax.createStream(true, { trim: true, normalize: true });

    let currentTag = null;
    let currentObject: XmlObject = null;
    let textBuffer = '';
    let resolveNext: ((batch: Batch) => void) | null = null;
    let rejectNext: ((err: unknown) => void) | null = null;
    const batchQueue: Batch[] = [];
    let ended = false;
    let faults = 0;
    // #166: a failed download (its deadline, a reset connection, broken gzip) ends the sync with that error,
    // instead of an uncaught stream 'error' and a generator waiting forever.
    let failure: unknown = null;
    input.on('error', (err: unknown) => {
        if (failure) return;
        failure = err;
        if (rejectNext) { const reject = rejectNext; resolveNext = null; rejectNext = null; reject(err); }
    });

    function enqueueBatch(batch: Batch) {
        if (resolveNext) {
            resolveNext(batch);
            resolveNext = null;
            rejectNext = null;
            return;
        }
        batchQueue.push(batch);
        if (batchQueue.length >= BATCH_QUEUE_LIMIT && !ended && typeof input.pause === 'function') {
            input.pause();
        }
    }

    // sax reports both recoverable problems (a malformed entity, an
    // unexpected tag) and anything else wrong with the feed the same way:
    // an 'error' event, after which the stream stalls unless resumed.
    // There is no way to tell a shrug-and-continue problem from a fatal one
    // from this event alone, and losing an entire sync over one bad entity
    // in a 500k-programme feed is worse than the occasional garbled record
    // - so every one is logged and resumed from, never allowed to fail the
    // sync. (This used to be two separate handlers: this one, and a second
    // one further down that independently captured the same event into an
    // outer variable and re-threw it once the generator finished - undoing
    // the resume() below and turning a warning into a failed sync, after
    // programmes had already been deleted and partially re-inserted. One
    // handler, one behaviour.)
    saxStream.on('error', function (this: any, e: Error) {
        this._parser.error = null;
        this._parser.resume();
        if (++faults <= FAULTS_LOGGED) console.warn('XML Parse Warning:', e.message);
    });

    saxStream.on('opentag', function (node: any) {
        currentTag = node.name;
        const attr = node.attributes;

        if (currentTag === 'channel') {
            currentObject = {
                id: attr.id,
                name: null,
                icon: null,
                url: null
            };
        } else if (currentTag === 'programme') {
            currentObject = {
                channelId: attr.channel,
                start: parseXmltvDate(attr.start),
                stop: parseXmltvDate(attr.stop),
                title: null,
                subtitle: null,
                description: null,
                category: [],
                icon: null,
                date: null,
                episodeNum: null,
                flags: 0
            };
        } else if (currentTag === 'icon') {
            if (currentObject) {
                currentObject.icon = attr.src;
            }
        } else {
            markFlag(currentObject, currentTag);
        }
        textBuffer = '';
    });

    saxStream.on('text', function (text: string) {
        textBuffer += text;
    });

    saxStream.on('cdata', function (text: string) {
        textBuffer += text;
    });

    saxStream.on('closetag', function (tagName: string) {
        if (tagName === 'channel') {
            if (currentObject) channels.push(currentObject);
            currentObject = null;
        } else if (tagName === 'programme') {
            if (currentObject) {
                programmeBatch.push(currentObject);

                if (programmeBatch.length >= batchSize) {
                    const batch = {
                        channels: !channelsYielded ? channels : null,
                        programmes: programmeBatch,
                        isLast: false
                    };
                    channelsYielded = true;
                    programmeBatch = [];
                    enqueueBatch(batch);
                }
            }
            currentObject = null;
        } else if (currentObject) {
            switch (tagName) {
                case 'display-name':
                    if (!currentObject.name) currentObject.name = stripBadgeSuffix(textBuffer);
                    break;
                case 'url':
                    currentObject.url = textBuffer;
                    break;
                case 'title':
                    currentObject.title = stripBadgeSuffix(textBuffer);
                    break;
                case 'sub-title':
                    currentObject.subtitle = stripBadgeSuffix(textBuffer);
                    break;
                case 'desc':
                    currentObject.description = textBuffer;
                    break;
                case 'category':
                    if (textBuffer && currentObject.category) currentObject.category.push(textBuffer);
                    if (LIVE_CATEGORY_RE.test(textBuffer)) markFlag(currentObject, 'live');
                    break;
                case 'date':
                    currentObject.date = textBuffer;
                    break;
                case 'episode-num':
                    currentObject.episodeNum = textBuffer;
                    break;
            }
        }
    });

    // The input's own end, not saxStream's: after an error resumed from, sax never says that it has ended.
    function finishParsing() {
        if (ended) return;
        saxStream.end();
        if (faults > FAULTS_LOGGED) console.warn(`XML Parse Warning: ${faults - FAULTS_LOGGED} more`);
        ended = true;
        const batch = {
            channels: !channelsYielded ? channels : null,
            programmes: programmeBatch,
            isLast: true,
            closed: /<\/tv\s*>/i.test(tail)
        };
        enqueueBatch(batch);
    }
    input.on('end', finishParsing);
    // #630: written by hand, not piped: pipe() lets go of its target at the target's first 'error', so one unescaped "&" in a guide
    // larger than one read left the sync waiting for ever. (sax takes every write at once; enqueueBatch does the pausing.)
    // The closing tag is looked for in the text itself, whatever the parser made of a fault before it.
    let tail = '';
    input.on('data', (chunk: Buffer | string) => {
        tail = (tail + (typeof chunk === 'string' ? chunk : chunk.subarray(-TAIL).toString('latin1'))).slice(-TAIL);
        saxStream.write(chunk);
    });

    // Yield batches as they become available
    try {
    while (!ended || batchQueue.length > 0) {
        if (failure) throw failure;
        if (batchQueue.length > 0) {
            const batch = batchQueue.shift()!;
            if (batchQueue.length < BATCH_QUEUE_LIMIT && typeof input.resume === 'function' && typeof input.isPaused === 'function' && input.isPaused()) {
                input.resume();
            }
            yield batch;
            if (batch.isLast) break;
        } else if (!ended) {
            // Wait for next batch
            const batch = await new Promise<Batch>((resolve, reject) => {
                if (failure) return reject(failure);
                resolveNext = resolve;
                rejectNext = reject;
            });
            if (batch) {
                yield batch;
                if (batch.isLast) break;
            }
        }
    }
    } finally {
        // Stopped early (an error, or the consumer gave up): nothing keeps downloading.
        if (!ended && typeof input.destroy === 'function') input.destroy();
    }
}

export {
    PROGRAMME_FLAGS,
    parse,
    parseXmltvDate,
    fetchAndParse,
    fetchAndParseStreaming,
    parseFileStreaming,
    parseStreaming,
};

