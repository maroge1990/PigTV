// RecordingsPage (tsconfig.web.json): what tsc cannot follow by itself. The methods each part adds with Object.assign, and
// what the object keeps on itself from outside its own file.
type TRecordingsPageComingUp = typeof RecordingsPageComingUp;
type TRecordingsPagePlayer = typeof RecordingsPagePlayer;
type TRecordingsPageRecorded = typeof RecordingsPageRecorded;
type TRecordingsPageRules = typeof RecordingsPageRules;
type TRecordingsPageUndo = typeof RecordingsPageUndo;
interface RecordingsPage extends TRecordingsPageComingUp, TRecordingsPagePlayer, TRecordingsPageRecorded, TRecordingsPageRules, TRecordingsPageUndo {}
interface RecordingsPage {
    _breaksTimer: any;
    _onPlayerKey: any;
    _playerOpener: any;
    _playerOverlay: any;
    _positionTracker: any;
    _resumePrompt: any;
    drawnWinners: any;
}
