import { parseFrameRate } from './streamProbe.mts';
import type { SessionOptions } from './transcodeSession.mts';

/**
 * A one-variant master playlist whose only job is to carry VIDEO-RANGE and
 * FRAME-RATE, which a media playlist cannot. Without VIDEO-RANGE Apple's players
 * treat the stream as SDR and never switch the display to HDR, however the segments
 * themselves are tagged (0100); without FRAME-RATE, Match Frame Rate has nothing to
 * match, and a 25/50 fps channel plays on a 60 Hz display mode (0115).
 *
 * CODECS is left out on purpose. A wrong CODECS string makes AVPlayer refuse the
 * variant outright, and the exact one (HEVC tier, constraint flags, and whichever
 * audio codec the session ends up sending) is not known from the probe. Without it
 * the player reads the codecs from the init segment, as it does for stream.m3u8
 * today. BANDWIDTH is required by the spec and only an estimate here: with one
 * variant there is nothing for the player to choose between.
 */
function buildMasterPlaylist({ videoRange, width, height, fps }: Pick<SessionOptions, 'videoRange' | 'fps'> & { width?: number | null | undefined; height?: number | null | undefined }): string {
    const attrs = [`BANDWIDTH=${height! >= 2000 ? 25000000 : 8000000}`];
    if (width! > 0 && height! > 0) attrs.push(`RESOLUTION=${width}x${height}`);
    const rate = parseFrameRate(fps);
    if (rate !== null) attrs.push(`FRAME-RATE=${rate.toFixed(3)}`);
    attrs.push(`VIDEO-RANGE=${videoRange}`);
    return [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-INDEPENDENT-SEGMENTS',
        `#EXT-X-STREAM-INF:${attrs.join(',')}`,
        'stream.m3u8',
        ''
    ].join('\n');
}

export { buildMasterPlaylist };
