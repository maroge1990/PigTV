// EpgGuide (tsconfig.web.json): what tsc cannot follow by itself. The methods each part adds with Object.assign, and
// what the object keeps on itself from outside its own file.
type TEpgGuideProgrammeMenu = typeof EpgGuideProgrammeMenu;
type TEpgGuideRecording = typeof EpgGuideRecording;
type TEpgGuideSearch = typeof EpgGuideSearch;
interface EpgGuide extends TEpgGuideProgrammeMenu, TEpgGuideRecording, TEpgGuideSearch {}
declare namespace EpgGuide {
    let isActiveSchedule: typeof EpgGuideRecordingStatics.isActiveSchedule;
    let recordingText: typeof EpgGuideRecordingStatics.recordingText;
    let recordingMarkHtml: typeof EpgGuideRecordingStatics.recordingMarkHtml;
}
interface EpgGuide {
    _searchProgrammes: any;
}
