/**
 * Settings with one right value, no switch and no say for a stored one (D-92, Mark, 22 Dec 2026; segmented recordings since
 * 0494). `settings.get()` lays these over what is stored, and `settings.update()` never saves one, so what an older server
 * stored, a restored backup or an older page sends changes nothing. They stay in the settings object because playback, ingest
 * and recording read them there.
 *
 * One exception: an encoder an older server stored still counts (ENCODERS), because Auto takes the best encoder found and
 * can't fall back to software when that one fails. It can't be chosen any more, only kept or, by
 * saving 'auto', given up.
 */
const FIXED = Object.freeze({
    segmentedRecordings: true,      // R3: record as segments in appdata (watch from the start), MP4 to the share at the end
    sharedIngestEnabled: true,      // Wave 5 (R2): one provider connection per stream, shared (docs/architecture/ingest.md)
    ingestReconnectRenewal: true,   // FR-22, D-81: only effective while in-stream recovery is on
    warmNextChannel: false,         // R11: starting the channel a viewer will probably play next on a spare connection
    hwEncoder: 'auto',              // the best encoder found
    vaapiHwDecode: true,            // decode on the GPU (frames returned to system memory for the CPU scale)
    vaapiCpuScale: true,            // CPU scale and hwupload, instead of the full-GPU VAAPI pipeline
    recordingPromptTimeoutMin: 3    // no answer this long after a recording is due: it takes the stream
});
export const ENCODERS: readonly string[] = ['nvenc', 'amf', 'qsv', 'vaapi', 'software'];
export default FIXED;
