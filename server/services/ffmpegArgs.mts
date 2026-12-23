/**
 * The ffmpeg command of an HLS session: what it reads, copies or encodes, and how it writes the segments.
 * Everything here is worked out from the job; nothing is started. test/ffmpeg-args-golden.test.js pins the arguments.
 */

import path from 'node:path';
import * as hwDetect from './hwDetect.mts';
import type { SessionOptions } from './transcodeSession.mts';

/** What the command is built from (a TranscodeSession is one). */
export interface FfmpegJob {
    id: string; url: string; dir: string; playlistPath: string;
    options: SessionOptions;
    /** The shared ingest it reads through pipe:0, or null: ffmpeg opens the provider's stream itself. */
    feed: unknown;
    /** Set here: this command decodes on the GPU (the session retries in software when that attempt dies early). */
    _usedVaapiDecode?: boolean;
}

const SEGMENT_DURATION = 4; // seconds per HLS segment

// ffmpeg keeps ONE timestamp offset per input and, whenever a packet's DTS jumps
// by more than -dts_delta_threshold (default 10 s), assumes a discontinuity and
// shifts the offset. Some IPTV feeds start their audio and video on clocks that
// are more than 10 s apart, so the two streams take turns "jumping": every packet
// re-triggers the correction ("timestamp discontinuity ... new offset"), thousands
// of log lines, and roughly half the audio ends up dropped. A real jump (a channel
// splice, a provider restart) is minutes or hours, so the threshold is raised well
// clear of any A/V start-up skew but still catches those. Seconds, tunable.
const DTS_DELTA_THRESHOLD_SEC = (() => {
    const sec = Number.parseFloat(process.env.PIGTV_DTS_DELTA_THRESHOLD_SEC!);
    return Number.isFinite(sec) && sec > 0 ? sec : 60;
})();


// How many segments a live session keeps on disk before rotating the
// oldest ones out. Unbounded (the old 0) means the whole session gets
// written to the Docker image's writable layer for as long as someone
// watches - a few hours of an 8 Mbps HEVC channel in copy mode is easily
// 10+ GB, reclaimed only when the session ends or the idle sweep fires.
// 90 segments = 6 minutes of rewind at SEGMENT_DURATION=4, well past what
// live TV needs, while keeping worst case per session in the hundreds of
// MB rather than unbounded.
const HLS_LIST_SIZE = 90;

// Extra segments kept on disk beyond the playlist window before delete_segments
// removes them. AVPlayer keeps a buffer behind the live edge and, after a
// client-side pause, can re-request a segment that has just rotated out of the
// 90-entry window; without a margin that request 404s and the stream stalls.
// 12 extra (~48s at SEGMENT_DURATION=4) covers that without materially adding
// to disk use - ~102 vs 90 segments per session, still comfortably inside the
// 2 GB tmpfs.
const HLS_DELETE_THRESHOLD = 12;

// #240: ffmpeg's own analysis of its input. The full window (5 MB / 5 s) is for a feed nobody has
// analysed yet; a channel whose stored profile already holds its codecs, frame rate and timing class
// starts with the short one (analysisWindow 'short', from the resolve), measured on the kept samples
// (docs/evidence/2026-11-17-start-speed). The byte limit stays: a 4K HEVC key frame alone can be
// megabytes. A start that fails with the short window runs once more with the full one.
const PROBESIZE = '5000000';
const ANALYZE_US = { full: '5000000', short: '2000000' };

/**
 * The surround -> stereo mix: ITU-R BS.775, balanced and transparent (#322: the only mix now), every surround channel in it
 * whatever the decoder calls it (#589: AAC's are the back pair, Dolby's and DTS's the side pair). The resampler does it, so
 * it follows a sound that changes its layout mid-stream: stereo and mono pass untouched, and what adds up to more than
 * `most` is turned down as a whole to that. `most` is what the layout added up to while its surrounds were partly lost, so
 * none is nearer to clipping than then: 2.207 for 5.1 and up, 1.707 for 5.0, 1 for 4 channels. No limiter is needed.
 */
function stereoMix(channels?: number | null): string {
    const most = channels === 4 ? 1 : channels === 5 ? 1.707 : 2.207;
    return `aresample=async=1:ochl=stereo:clev=0.707:slev=0.707:lfe_mix_level=0.707:rematrix_maxval=${most}`; // the LFE's is taken times 0.707 again
}

// 0144: seconds of a finite source read at full speed before real-time pacing
// starts. PIGTV_READRATE_BURST=0 goes back to plain -re. Read on every use so
// the env var can be changed in tests.
const DEFAULT_READRATE_BURST_SEC = 8;

// #322 (Mark, 14 Nov 2026): a re-encode is made at up to 1080p and medium quality, and surround is mixed down by the
// ITU rule (a stereo AAC source is copied). These were settings (maxResolution, quality, audioMixPreset), now retired:
// a value an older client sends or an older server stored changes nothing.
const ENCODE_MAX_HEIGHT = 1080;
const ENCODE_QP = { nvenc: 24, vaapi: 24, qsv: 24, amf: 24, software: 23 };
function readrateBurstSec(): number {
    const raw = process.env.PIGTV_READRATE_BURST;
    if (raw === undefined || raw === '') return DEFAULT_READRATE_BURST_SEC;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 && n <= 60 ? n : DEFAULT_READRATE_BURST_SEC;
}
/** The input options that pace a finite source. */
function paceArgs(): string[] {
    const burst = readrateBurstSec();
    return burst > 0 ? ['-readrate', '1', '-readrate_initial_burst', String(burst)] : ['-re'];
}

/** The whole command. */
function ffmpegArgs(job: FfmpegJob): string[] {
    return [...buildSourceArgs(job), ...buildHlsOutputArgs(job)];
}

/**
 * Everything before the HLS muxer: input, timestamps, pacing, mapping, the
 * video copy/encode and the audio decision, and the two muxer-side
 * timestamp options. Split out of buildFFmpegArgs in 0126 so the source and
 * muxer halves of the command can be read (and tested) apart.
 */
function buildSourceArgs(job: FfmpegJob): string[] {
    const videoMode = job.options.videoMode || 'encode';
    const isFmp4 = job.options.segmentType === 'fmp4';

    // Resolve 'auto' encoder to detected hardware, fallback to software
    let encoder = job.options.hwEncoder || 'software';
    if (encoder === 'auto') {
        const hwCaps = hwDetect.getCapabilities();
        encoder = hwCaps?.recommended || 'software';
        console.log(`[TranscodeSession ${job.id}] Auto encoder resolved to: ${encoder}`);
    }

    const args = [
        '-hide_banner',
        '-loglevel', 'warning',
        // Wave 5: the provider-facing options (user agent, reconnect) are the ingest's when fed.
        ...(job.feed ? [] : ['-user_agent', job.options.userAgent!]),
    ];

    // Add hardware acceleration input options based on encoder (only if encoding)
    if (videoMode === 'encode') {
        addHwAccelInputArgs(job, args, encoder);
    }

    // igndts has ffmpeg discard the source's DTS and derive it from PTS order
    // instead. Whether that helps depends entirely on the feed, and 0085's mistake
    // was applying it to all of them:
    //
    //  - UNEVEN feed (a third of its steps near zero, because an upstream muxer
    //    bumped repeated DTS by +1 instead of fixing them): igndts is the cure.
    //    Without it, ~1000 "Non-monotonic DTS" per minute and visible judder.
    //  - EVEN feed (correct DTS): igndts throws away a good clock and ffmpeg
    //    re-derives it imperfectly - zero-length frames followed by double-length
    //    ones, which is the judder 0085 set out to remove.
    //
    // Both were reproduced on real captures. dtsUneven comes from the resolve-time
    // probe (streamProbe.classifyTimestamps) and is null when it could not be read,
    // which lands on the even branch - the majority case.
    //
    // A re-encode makes its own timestamps, so it is left alone either way.
    // igndts only for a feed the probe found uneven (0085 applied it to every copy session).
    const useIgnDts = videoMode === 'copy' && job.options.dtsUneven === true;
    const inputFlags = useIgnDts ? '+genpts+discardcorrupt+igndts' : '+genpts+discardcorrupt';

    // Input options (common)
    args.push(
        '-probesize', PROBESIZE,
        '-analyzeduration', job.options.analysisWindow === 'short' ? ANALYZE_US.short : ANALYZE_US.full,
        '-fflags', inputFlags,
        '-err_detect', 'ignore_err',
        '-dts_delta_threshold', String(DTS_DELTA_THRESHOLD_SEC),
        ...(job.feed ? [] : ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '3'])
    );

    // Pacing: read the input no faster than it plays. Only for a source that ends (see
    // paceInput in playbackStrategy). Never for a live feed, which arrives in real time
    // anyway: measured, -re on one costs seconds at start-up.
    // 0144: an initial burst first (-readrate_initial_burst, new in ffmpeg 6.1), so the
    // first segment is written at once instead of after 4 s of real time; after it, real
    // time, so the file still can't outrun the playlist window. PIGTV_READRATE_BURST=0 is
    // the old -re.
    if (job.options.paceInput === true) args.push(...paceArgs());

    // Wave 5 (phase 5b): fed by the shared ingest, ffmpeg reads the provider's bytes on stdin.
    args.push('-i', job.feed ? 'pipe:0' : job.url);

    // Add seek offset if specified (as output option to avoid Range requests)
    if (job.options.seekOffset! > 0) {
        args.push('-ss', String(job.options.seekOffset));
    }

    // Map streams
    args.push('-map', '0:v:0');
    args.push('-map', '0:a:0?');

    // Add video encoder and filters based on selected encoder OR copy
    if (videoMode === 'copy') {
        args.push('-c:v', 'copy');

        if (isFmp4) {
            // fMP4 wants length-prefixed samples, which is what the source
            // already has coming out of MPEG-TS via the mp4 muxer, so no
            // Annex B conversion here. The tag matters though: hls.js and
            // Safari both expect hvc1 for HEVC in fMP4.
            //
            // No dump_extra here (see 0043, where it was added, and this
            // patch, which removes it): a real tvOS session logged
            // "SEI type 1 size 80 truncated at 1", "missing picture in
            // access unit", and "[mp4] pts has no value" immediately
            // after 0043 shipped - bitstream-parser-level corruption,
            // not the muxer-side timestamp confusion 0041/0042 dealt
            // with, and playback ended almost immediately rather than
            // stuttering. dump_extra was the one new element common to
            // both the H.264 case 0043 added and the HEVC case that
            // already worked without it before - removing it restores
            // exactly what HEVC+fmp4 sent before 0043, on both codecs.
            const vc = (job.options.videoCodec || '').toLowerCase();
            if (vc.includes('hevc') || vc.includes('h265')) {
                args.push('-tag:v', 'hvc1');
            }
        } else if (job.options.videoCodec === 'hevc' || job.options.videoCodec === 'h265') {
            // Critical for MKV/MP4 -> TS copy: AVCC/HVCC to Annex B
            args.push('-bsf:v', 'hevc_mp4toannexb');
        } else if (job.options.videoCodec === 'h264' || job.options.videoCodec === 'avc') {
            args.push('-bsf:v', 'h264_mp4toannexb');
        } else {
            args.push('-bsf:v', 'dump_extra');
        }
    } else {
        addVideoEncoderArgs(job, args, encoder);
    }

    // Audio: Apply mix preset
    const audioCodec = job.options.audioCodec?.toLowerCase() || 'unknown';
    const audioChannels = job.options.audioChannels || 0;
    // HE-AAC cannot be passed through to a browser (see streamProbe), so it is
    // excluded from every copy path here even though it is stereo AAC - unless
    // the client said it decodes HE-AAC (heaacCopy, from capability heaac: 0116),
    // in which case it is copied like any other AAC.
    const audioProfile = (job.options.audioProfile || '').toLowerCase();
    const isHeAac = job.options.isHeAac === true || audioProfile.includes('he-aac');
    // FR-9 (0302): an AAC label that is not AAC-LC (Strong8K's FOX feeds say AAC Main) fails
    // as a copy on Apple (`fmt?`), whatever the client says about HE-AAC: never copied.
    const labelBlocked = job.options.aacLabelBlocked === true && audioCodec.includes('aac');
    const heAacBlocked = (isHeAac && job.options.heaacCopy !== true) || labelBlocked;
    const isStereoAac = audioCodec.includes('aac') && audioChannels === 2 && !heAacBlocked;

    // Raw ADTS AAC — the framing MPEG-TS/live sources use — carries no
    // Audio Specific Config; MP4-family containers (fMP4/HLS-CMAF, and
    // plain MP4) require one instead, in the sample description rather
    // than per frame. Copying AAC into one without converting it first
    // makes the muxer reject every audio packet outright ("Malformed
    // AAC bitstream... Operation not permitted") rather than producing
    // a stream with no audio — it fails the whole session. MPEG-TS
    // output needs no such conversion, since it keeps ADTS framing
    // natively, so this is conditioned on isFmp4.
    //
    // All three copy branches below funnel through this so none of
    // them can independently drift out of sync with the others again.
    const pushAudioCopy = () => {
        args.push('-c:a', 'copy');
        if (isFmp4 && audioCodec.includes('aac')) {
            args.push('-bsf:a', 'aac_adtstoasc');
        }
    };

    // audioMode 'encode' is an explicit request to re-encode, e.g. after the
    // browser's decoder choked on the provider's audio frames. It must beat the
    // "smart copy" shortcuts below, which would otherwise copy a stereo AAC
    // source straight through - the very audio that failed.
    const forceEncode = job.options.audioMode === 'encode';

    if (job.options.audioMode === 'copy' && !heAacBlocked) {
        // Caller (playbackStrategy) has already established via client
        // capabilities that this audio codec plays as-is and wants it
        // copied through untouched — the same guarantee a plain remux
        // gives, just inside an HLS session instead of a piped
        // response. No downmix applies when nothing needs mixing in the
        // first place.
        console.log(`[TranscodeSession ${job.id}] Audio: Copy (client capabilities confirm ${audioCodec} support)`);
        pushAudioCopy();
    } else if (heAacBlocked || (isHeAac && forceEncode)) {
        // Re-encode to AAC-LC. Only the audio is touched, so this stays
        // cheap even when the video is being stream-copied.
        console.log(`[TranscodeSession ${job.id}] Audio: ${isHeAac ? 'HE-AAC' : 'AAC'} source -> AAC-LC (${labelBlocked ? 'its AAC label is not AAC-LC, which no client decodes as a copy' : heAacBlocked ? 'this client cannot decode HE-AAC' : 're-encode requested'})`);
        args.push('-c:a', 'aac', '-profile:a', 'aac_low', '-ar', '48000', '-b:a', '128k');
    } else if (isStereoAac && !forceEncode) {
        // Stereo AAC source: smart copy
        console.log(`[TranscodeSession ${job.id}] Audio: Auto (Smart Copy) - Source is Stereo AAC`);
        pushAudioCopy();
    } else {
        // Transcode to stereo AAC with the ITU downmix
        console.log(`[TranscodeSession ${job.id}] Audio: ITU mix (${audioCodec} ${audioChannels}ch -> Stereo AAC)`);
        args.push(
            '-c:a', 'aac',
            '-ar', '48000',
            '-b:a', '192k',
            '-af', stereoMix(audioChannels)
        );
    }

    // HLS output options
    //
    // avoid_negative_ts / max_interleave_delta: both address the source
    // clock, not anything about the segment format. Stream-copy mode
    // means ffmpeg cannot regenerate timestamps from decoded frames the
    // way a re-encode would - it can only accept or reject whatever the
    // source declares, which is why a provider with a bad clock shows
    // up here rather than as a video artifact.
    //
    // - max_interleave_delta defaults to 10s, an assumption that
    //   ffmpeg knows roughly when the input ends so it can safely
    //   buffer packets that long before writing them out in corrected
    //   order. A live, genuinely unbounded source breaks that
    //   assumption - this is a known ffmpeg live-streaming caveat, not
    //   specific to this project - and the heuristic can misfire on
    //   nearly every packet rather than occasionally, which is what a
    //   continuous "Invalid DTS ... replacing by guess" flood (as
    //   opposed to a single isolated jump) points to. 0 disables it.
    // - avoid_negative_ts make_zero normalizes a discontinuous or
    //   negative timestamp at the muxer instead of letting a raw jump
    //   from the source reach the output untouched - the isolated
    //   "timestamp discontinuity" case, distinct from the continuous
    //   one above.
    //
    // Neither can fix a source whose timestamps are simply wrong frame
    // by frame; they reduce how often that becomes a visible stutter.
    args.push(
        '-avoid_negative_ts', 'make_zero',
        '-max_interleave_delta', '0'
    );

    return args;
}

/**
 * The HLS muxer: 4 s segments, a 90-segment window with 12 spare, and
 * ffmpeg's own playlist (stream.m3u8) served as it is written.
 */
function buildHlsOutputArgs(job: FfmpegJob): string[] {
    const isFmp4 = job.options.segmentType === 'fmp4';
    const args: string[] = [];
    args.push(
        '-f', 'hls',
        '-hls_time', String(SEGMENT_DURATION),
        '-hls_list_size', String(HLS_LIST_SIZE),
        // Keep a few segments beyond the playlist window before deleting,
        // so a client that pauses and re-requests a just-rotated segment
        // still finds it rather than getting a 404 and stalling.
        '-hls_delete_threshold', String(HLS_DELETE_THRESHOLD),
        // delete_segments: the previous unbounded list_size meant a
        // session was never reclaimed until it ended or the 30-minute
        // idle sweep fired. Rotating segments out as the list fills
        // keeps disk use bounded for the whole time someone's watching,
        // not just after.
        //
        // No append_list: it existed for the software-decode retry
        // (below), which restarts ffmpeg into the same directory after
        // a hardware-decode failure. append_list made the new process
        // try to extend the old attempt's playlist rather than start
        // clean - blending segments from a failed hw-decode attempt
        // with the new software ones in the same playlist. The retry
        // path now clears the directory itself instead, which is the
        // correct fix for that case rather than a reason to keep job.
        //
        // temp_file: ffmpeg writes each playlist update to a temp file and
        // renames it into place, so a client polling the playlist never
        // reads it half-written while segments are being rotated out. On a
        // live stream with delete_segments this is the difference between
        // an atomic swap and a torn read, and a torn playlist is the most
        // likely cause of AVPlayer stalling a few minutes into a session.
        '-hls_flags', 'independent_segments+delete_segments+temp_file'
    );

    if (isFmp4) {
        args.push(
            '-hls_segment_type', 'fmp4',
            '-hls_fmp4_init_filename', 'init.mp4',
            '-hls_segment_filename', path.join(job.dir, 'seg%04d.m4s')
        );
    } else {
        args.push(
            '-hls_segment_type', 'mpegts',
            '-hls_segment_filename', path.join(job.dir, 'seg%04d.ts')
        );
    }

    args.push(job.playlistPath);

    return args;
}

/**
 * Add hardware acceleration input arguments
 */
function addHwAccelInputArgs(job: FfmpegJob, args: string[], encoder: string): void {
    switch (encoder) {
        case 'nvenc':
            // NVIDIA CUDA/NVDEC hardware decoding
            args.push(
                '-hwaccel', 'cuda',
                '-hwaccel_output_format', 'cuda'
            );
            break;
        case 'vaapi':
            // What the software-decode retry on exit keys on (see start()).
            job._usedVaapiDecode = job.options.vaapiHwDecode !== false;
            if (job.options.vaapiCpuScale !== false && job.options.vaapiHwDecode !== false) {
                // Decode on the GPU but let ffmpeg hand the frames back in
                // system memory (no -hwaccel_output_format), so the filter
                // chain can scale on the CPU and hwupload for the encoder.
                // This avoids the VPP pipeline that is broken on this class
                // of iGPU while still keeping decode off the CPU, which is
                // the expensive half for HEVC.
                args.push(
                    '-hwaccel', 'vaapi',
                    '-hwaccel_device', '/dev/dri/renderD128',
                    '-init_hw_device', 'vaapi=va:/dev/dri/renderD128',
                    '-filter_hw_device', 'va'
                );
            } else if (job.options.vaapiCpuScale !== false) {
                // Some Intel iGPUs expose a VAAPI encoder but not a working
                // decode + VPP pipeline, so hardware decode into VAAPI
                // surfaces fails before any filter runs. Decode on the CPU
                // instead and only initialise the device for the encoder:
                // the filter chain in addVaapiEncoderArgs scales in software
                // and hwuploads the result.
                args.push(
                    '-init_hw_device', 'vaapi=va:/dev/dri/renderD128',
                    '-filter_hw_device', 'va'
                );
            } else {
                // VAAPI hardware decoding (Linux)
                args.push(
                    '-hwaccel', 'vaapi',
                    '-hwaccel_device', '/dev/dri/renderD128',
                    '-hwaccel_output_format', 'vaapi'
                );
            }
            break;
        case 'qsv':
            // Intel QuickSync hardware decoding
            args.push(
                '-hwaccel', 'qsv',
                '-hwaccel_output_format', 'qsv'
            );
            break;
        case 'amf':
            // AMD AMF (no hwaccel input, AMF is encode-only)
            // Decode on CPU, encode on GPU
            break;
        case 'software':
        case 'auto':
        default:
            // No hardware acceleration for input
            break;
    }
}

/**
 * Add video encoder arguments based on selected encoder
 */
function addVideoEncoderArgs(job: FfmpegJob, args: string[], encoder: string): void {
    const resolution = getTargetHeight(job);

    // Live IPTV streams have irregular timestamps. Without this, ffmpeg
    // forces a constant frame rate and duplicates frames to fill the gaps
    // ("More than 1000 frames duplicated"), which wastes encoder capacity
    // and drifts further behind real time the longer the stream runs.
    args.push('-fps_mode', 'passthrough');

    const qp = ENCODE_QP;

    switch (encoder) {
        case 'nvenc':
            addNvencEncoderArgs(job, args, resolution, qp.nvenc);
            break;
        case 'amf':
            addAmfEncoderArgs(job, args, resolution, qp.amf);
            break;
        case 'vaapi':
            addVaapiEncoderArgs(job, args, resolution, qp.vaapi);
            break;
        case 'qsv':
            addQsvEncoderArgs(job, args, resolution, qp.qsv);
            break;
        case 'software':
        case 'auto':
        default:
            addSoftwareEncoderArgs(job, args, resolution, qp.software);
            break;
    }
}

/** The output height: the 1080p cap (#322: fixed, and no upscaling). */
function getTargetHeight(job: FfmpegJob): number {
    return ENCODE_MAX_HEIGHT;
}

/**
 * The scale filter for an encoder.
 * @param {string} encoder - The encoder being used
 * @param {number} height - Target height
 */
function buildScaleFilter(job: FfmpegJob, encoder: string, height: number): string {
    switch (encoder) {
        case 'nvenc':
            // NVIDIA CUDA scaling with Lanczos
            // Force nv12 (8-bit) output to handle 10-bit inputs (fixes "10 bit encode not supported")
            return `scale_cuda=-2:${height}:interp_algo=lanczos:format=nv12`;
        case 'vaapi':
            return `scale_vaapi=w=-2:h=${height}:format=nv12`;
        case 'qsv':
            return `scale_qsv=w=-2:h=${height}:format=nv12`;
        case 'amf': // AMF uses CPU decode, so a software scale
        case 'software':
        default:
            return `scale=-2:${height}`;
    }
}

/**
 * NVIDIA NVENC encoder arguments
 */
function addNvencEncoderArgs(job: FfmpegJob, args: string[], height: number, qp: number): void {
    // Video filter for scaling on GPU
    args.push('-vf', buildScaleFilter(job, 'nvenc', height));

    // NVENC encoder with quality settings
    // Using portable options that work across FFmpeg builds
    args.push(
        '-c:v', 'h264_nvenc',
        '-preset', 'p4',           // Balanced preset (p1=fastest, p7=best)
        '-rc', 'constqp',          // Constant QP mode
        '-qp', String(qp),
        '-bf', '3'                 // B-frames for better compression
    );
}

/**
 * AMD AMF encoder arguments
 */
function addAmfEncoderArgs(job: FfmpegJob, args: string[], height: number, qp: number): void {
    // CPU decoding + software scale + AMF encode
    args.push('-vf', buildScaleFilter(job, 'amf', height));

    args.push(
        '-c:v', 'h264_amf',
        '-quality', 'quality',     // Quality preset
        '-rc', 'cqp',              // Constant QP
        '-qp_i', String(qp),
        '-qp_p', String(qp + 2),
        '-qp_b', String(qp + 4),
        '-pix_fmt', 'yuv420p'      // Force 8-bit output for compatibility
    );
}

/**
 * VAAPI encoder arguments (Linux)
 */
function addVaapiEncoderArgs(job: FfmpegJob, args: string[], height: number, qp: number): void {
    const cpuScale = job.options.vaapiCpuScale !== false;

    if (cpuScale) {
        // Frames are in system memory (see addHwAccelInputArgs): scale on
        // the CPU, then upload to the VAAPI device for encoding.
        //
        // min(ih,H) clamps rather than resizes: a 1080p source with a
        // 1080p cap passes straight through instead of being rescaled to
        // the same size, which on CPU-side scaling is pure wasted work.
        const scale = `scale='trunc(iw*min(1,${height}/ih)/2)*2':'min(ih,${height})'`;
        args.push('-vf', `${scale},format=nv12,hwupload`);
    } else {
        // VAAPI filter chain:
        // 1. scale_vaapi to resize on GPU
        // 2. Ensure output format is nv12 for maximum encoder compatibility
        // The format is handled automatically when using -hwaccel_output_format vaapi
        args.push('-vf', buildScaleFilter(job, 'vaapi', height));
    }

    // VAAPI encoder with quality setting
    // Note: -global_quality is the portable way to set quality for VAAPI
    args.push(
        '-c:v', 'h264_vaapi',
        '-profile:v', 'main',      // Use main profile for compatibility
        '-global_quality', String(qp),
        // No B-frames for live. They add reordering latency and, on Intel
        // VAAPI, cost noticeably more than they save at these bitrates.
        '-bf', '0',
        // Force a keyframe on each segment boundary so the muxer can cut
        // cleanly instead of stretching segments to the next natural IDR.
        '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_DURATION})`
    );

    if (!cpuScale) {
        // Only meaningful when the frames are still software frames at this
        // point; with hwupload the encoder input is already a VAAPI surface
        // and forcing a software pixel format conflicts with it.
        args.push('-pix_fmt', 'yuv420p');
    }
}

/**
 * Intel QuickSync encoder arguments
 */
function addQsvEncoderArgs(job: FfmpegJob, args: string[], height: number, qp: number): void {
    // Scale on QSV
    args.push('-vf', buildScaleFilter(job, 'qsv', height));

    args.push(
        '-c:v', 'h264_qsv',
        '-preset', 'medium',
        '-global_quality', String(qp),
        '-look_ahead', '1',
        '-look_ahead_depth', '40',
        '-pix_fmt', 'yuv420p'      // Force 8-bit output for compatibility
    );
}

/**
 * Software encoder arguments (fallback)
 */
function addSoftwareEncoderArgs(job: FfmpegJob, args: string[], height: number, crf: number): void {
    // Software scaling
    args.push('-vf', buildScaleFilter(job, 'software', height));

    args.push(
        '-c:v', 'libx264',
        '-preset', 'veryfast',     // Fast for real-time
        '-crf', String(crf),
        '-profile:v', 'high',
        '-level', '4.1',
        '-pix_fmt', 'yuv420p'      // Force 8-bit output for compatibility (fixes 10-bit input errors)
    );
}

export { ffmpegArgs, buildSourceArgs, addHwAccelInputArgs, addVideoEncoderArgs, paceArgs, readrateBurstSec, SEGMENT_DURATION, DTS_DELTA_THRESHOLD_SEC, HLS_LIST_SIZE, HLS_DELETE_THRESHOLD, ANALYZE_US, stereoMix };
