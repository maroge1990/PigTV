// What the web app's scripts share that tsc cannot see by itself (tsconfig.web.json). Declarations only: nothing here
// runs, and the page never loads this file.

// hls.js is vendored (public/js/vendor) and not typed here.
declare const Hls: any;

// providerReminders.js sets this one on window only, from inside a function.
declare const ProviderReminders: {
    localDay(date?: Date): string;
    lines: (...args: any[]) => any;
    dismissedToday: (...args: any[]) => any;
    dismiss: (...args: any[]) => any;
};

// These files end in `module.exports` for the Node tests, so tsc takes them for modules; on the page their names are global.
declare const UI: typeof import('../../public/js/ui.js');
declare const SportFollowModel: typeof import('../../public/js/pages/SportSettings.js').SportFollowModel;
declare const SportFollowSettings: typeof import('../../public/js/pages/SportSettings.js').SportFollowSettings;

// The names each script also puts on window.
interface Window {
    API: typeof API;
    BackupLinksSettings: typeof BackupLinksSettings;
    ChannelList: typeof ChannelList;
    EpgGuide: typeof EpgGuide;
    FirstRun: typeof FirstRun;
    GuidePage: typeof GuidePage;
    Icons: typeof Icons;
    LinkFormat: typeof LinkFormat;
    LivePage: typeof LivePage;
    ProviderFormat: typeof ProviderFormat;
    ProvidersSettings: typeof ProvidersSettings;
    RecordingsPage: typeof RecordingsPage;
    SettingsPage: typeof SettingsPage;
    SourceManager: typeof SourceManager;
    SportView: typeof import('../../public/js/pages/SportView.js');
    SportsPage: typeof SportsPage;
    StatusPage: typeof StatusPage;
    Theme: typeof Theme;
    UI: typeof UI;
    VideoPlayer: typeof VideoPlayer;
    Hls: any;
    app: App;
    FavouriteStore: typeof FavouriteStore;
    RecordingsFeed: typeof RecordingsFeed;
    SearchPanel: typeof SearchPanel;
    ProviderReminders: typeof ProviderReminders;
}
