// SportsPage and SportView (tsconfig.web.json): what tsc cannot follow by itself. The methods each part adds with Object.assign, and
// what the object keeps on itself from outside its own file.
type TSportsPageGameMenu = typeof SportsPageGameMenu;
type TSportsPageLeaguePages = typeof SportsPageLeaguePages;
type TSportsPageRecordState = typeof SportsPageRecordState;
type TSportsPageRecordWindow = typeof SportsPageRecordWindow;
type TSportsPageWatch = typeof SportsPageWatch;
interface SportsPage extends TSportsPageGameMenu, TSportsPageLeaguePages, TSportsPageRecordState, TSportsPageRecordWindow, TSportsPageWatch {}
declare namespace SportsPage {
    let periodToAsk: typeof SportsPageLeaguePagesStatics.periodToAsk;
    let recordingFor: typeof SportsPageRecordStateStatics.recordingFor;
    let rowOnChannel: typeof SportsPageRecordStateStatics.rowOnChannel;
    let day: typeof SportsPageRecordStateStatics.day;
    let span: typeof SportsPageRecordStateStatics.span;
    let range: typeof SportsPageRecordStateStatics.range;
    let statusWord: typeof SportsPageRecordStateStatics.statusWord;
    let cancellingFor: typeof SportsPageRecordStateStatics.cancellingFor;
    let guideEndOf: typeof SportsPageRecordStateStatics.guideEndOf;
    let rowGuideEnd: typeof SportsPageRecordStateStatics.rowGuideEnd;
    let slotsOf: typeof SportsPageRecordStateStatics.slotsOf;
    let recordingOf: typeof SportsPageRecordStateStatics.recordingOf;
    let padLocks: typeof SportsPageRecordWindowStatics.padLocks;
    let dropUsual: typeof SportsPageRecordWindowStatics.dropUsual;
    let change: typeof SportsPageRecordWindowStatics.change;
    let gameIdOf: typeof SportsPageWatchStatics.gameIdOf;
    let channelKey: typeof SportsPageWatchStatics.channelKey;
    let rowName: typeof SportsPageWatchStatics.rowName;
    let qualityWords: typeof SportsPageWatchStatics.qualityWords;
    let chipWords: typeof SportsPageWatchStatics.chipWords;
    let dayTime: typeof SportsPageWatchStatics.dayTime;
    let severalAirings: typeof SportsPageWatchStatics.severalAirings;
    let fadeEdges: typeof SportsPageWatchStatics.fadeEdges;
}
interface SportsPage {
    _chipSizes: any;
    held: any;
    window: any;
}
declare namespace SportsPage {
    let CANCELLING: any;
    let GONE: any;
    let HOLD_MS: any;
    let MAX_POST: any;
    let MAX_PRE: any;
    let PAGES: any;
    let STEP_REPEAT_MS: any;
    let TICK: any;
    let UNCHECKED: any;
    let airingId: any;
    let already: any;
    let footerButton: any;
    let refusedHere: any;
    let subHead: any;
}
// pages/SportView.js ends in `module.exports` for the Node tests, so tsc takes it for a module; on the page it is global.
declare const SportView: typeof import('../../public/js/pages/SportView.js')
    & typeof SportViewCardView & typeof SportViewChannelView & typeof SportViewCricketView & typeof SportViewEventsView & typeof SportViewF1View & typeof SportViewFixtureView & typeof SportViewHomeView & typeof SportViewPageView & typeof SportViewSkeletonView & typeof SportViewSportPageView;
