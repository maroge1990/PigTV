/**
 * What the recording jobs are busy with, shared by recordingPost.mts (compression, break
 * detection), recordingMedia.mts (preparation) and recordingEngine.mts (capture), so none of
 * them has to require another in a circle. Each job leaves the others' recording alone.
 */
export const jobs = {
    compressing: null as number | null,  // the recording being compressed
    detecting: null as number | null,    // the recording being analysed for breaks
    preparing: null as number | null,    // the recording being prepared for the Apple client
    // How many captures are running (recordingEngine sets this): capture outranks every job.
    capturing: (): number => 0
};
