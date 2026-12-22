// VideoPlayer (tsconfig.web.json): what tsc cannot follow by itself. The methods each part adds with Object.assign, and
// what the object keeps on itself from outside its own file.
type TVideoPlayerActions = typeof VideoPlayerActions;
type TVideoPlayerControls = typeof VideoPlayerControls;
type TVideoPlayerNowPlaying = typeof VideoPlayerNowPlaying;
type TVideoPlayerRecovery = typeof VideoPlayerRecovery;
type TVideoPlayerReport = typeof VideoPlayerReport;
type TVideoPlayerSession = typeof VideoPlayerSession;
type TVideoPlayerTracks = typeof VideoPlayerTracks;
interface VideoPlayer extends TVideoPlayerActions, TVideoPlayerControls, TVideoPlayerNowPlaying, TVideoPlayerRecovery, TVideoPlayerReport, TVideoPlayerSession, TVideoPlayerTracks {}
declare namespace VideoPlayer {
    let liveEdgeState: typeof VideoPlayerControlsStatics.liveEdgeState;
    let measuredBadgeText: typeof VideoPlayerReportStatics.measuredBadgeText;
}
interface VideoPlayer {
    /** The tests' stand-in for document; the page never sets it. */
    _document?: any;
    _audioMenuOpen: any;
    _away: any;
    _codecCaps: any;
    _conflictTimer: any;
    _favStore: any;
    _favouriteBusy: any;
    _noticeEl: any;
    _noticeTimer: any;
    _playingAt: any;
    _programmeTitle: any;
    _progressAt: any;
    _progressTime: any;
    _prompt: any;
    _promptAbandoned: any;
    _promptedFor: any;
    _reconnectEl: any;
    _reconnecting: any;
    _recordBusy: any;
    _reportedHlsFatalFor: any;
    _reportedMediaErrorFor: any;
    _reportedStartTimeoutFor: any;
    _resolveMs: any;
    _resumeChannel: any;
    _retryGame: any;
    _stallTimer: any;
    _stalls: any;
    _startWatch: any;
    _watchGeneration: any;
    captionsBtn: any;
    captionsList: any;
    captionsMenu: any;
    captionsMenuOpen: any;
    controlsOverlay: any;
    currentSessionId: any;
    loadingSpinner: any;
}
