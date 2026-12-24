/**
 * 0285: settings no code reads any more, left behind by removed features (12 on the live server,
 * 27 Oct). server/db.mts never saves them again, whatever an older client sends (the start-up delete that
 * cleared stored ones ran on every database from 0285 on; D-57 retired it), and never hands out one an older
 * server stored (#322). Kept out of db.mts so verify-build's checks that these never return to the defaults stay
 * meaningful.
 * `requireStreamAuth` misled most: media routes always need a token (0196).
 * #322 (Mark, 14 Nov 2026): a re-encode is fixed at 1080p, medium quality, audio mix auto (`maxResolution`, `quality`,
 * `audioMixPreset`), and web upscaling is gone (`upscaleEnabled`, `upscaleMethod`, `upscaleTarget`): it re-encoded
 * every web play. The web's now-playing overlay shows for 5 s and the last volume is always remembered
 * (`overlayDuration`, `defaultVolume`, `rememberVolume`). Comskip always uses its bundled tuning (`comskipIniPath`,
 * which nothing could set).
 * Compressing a recording was removed on 22 Dec 2026 (Mark): `postRecordCodec`, `postRecordBitrateKbps`,
 * `postRecordKeepOriginal`. So was the web's arrow-keys switch (`arrowKeysChangeChannel`): they change the channel.
 * So was the pilot's list of groups a sync never imports (`importExclusions`): hiding a group does the job,
 * and a stored list is turned into hidden groups at the next sync (services/hiddenChannels.mts).
 * So was `maxConcurrentRecordings`: the providers' connections decide it (D-93, streamCoordinator.recordingSlots).
 * So was `warmNextChannel`: nothing starts the next channel ahead any more (D-96).
 */
const RETIRED: readonly string[] = Object.freeze(['autoPlayNextEpisode', 'autoTranscode', 'forceProxy', 'forceRemux', 'forceTranscode',
    'forceVideoTranscode', 'probeCacheTTL', 'requireStreamAuth', 'seriesProbeCacheDays', 'showMovies', 'showSeries',
    'streamFormat',
    // #322
    'maxResolution', 'quality', 'audioMixPreset', 'upscaleEnabled', 'upscaleMethod', 'upscaleTarget',
    'overlayDuration', 'defaultVolume', 'rememberVolume',
    'comskipIniPath',
    'postRecordCodec', 'postRecordBitrateKbps', 'postRecordKeepOriginal', 'arrowKeysChangeChannel', 'importExclusions',
    'maxConcurrentRecordings', 'warmNextChannel']);
export default RETIRED;
