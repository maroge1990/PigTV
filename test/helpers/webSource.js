const fs = require('node:fs');
const path = require('node:path');

// A page or component of the web app, or its stylesheet, is a main file and the parts index.html loads after it, in this
// order (test/web-parts.test.js holds this list to index.html, so nothing here reads that page: a test then depends only
// on the files it runs, and scripts/test-impact.js can tell). A test names the main file and gets the whole.
const PUBLIC = path.join(__dirname, '../../public');
const under = (folder, names) => names.split(' ').map(n => `${folder}/${n}.js`);
const PARTS = {
    'js/components/VideoPlayer.js': under('js/components/player', 'Session Recovery Report Controls Tracks Actions NowPlaying Card'),
    'js/components/ChannelList.js': under('js/components/channels', 'Favourites LiveGames'),
    'js/components/EpgGuide.js': under('js/components/guide', 'Band ChannelDay Recording ProgrammeMenu'),
    'js/pages/RecordingsPage.js': under('js/pages/recordings', 'Groups Recorded ComingUp Rules Undo Player Controls'),
    'js/pages/SportView.js': under('js/pages/sport', 'ChannelView CardView SkeletonView HomeLists HomeView SportPageView FixtureView F1View CricketView EventsView LeaguePageView'),
    'js/pages/SportsPage.js': under('js/pages/sport', 'HomePage SportLists LeaguePages Watch GameMenu RecordState RecordWindow'),
    'js/pages/Settings.js': under('js/pages/settings', 'Menu GuideCategories ProviderOptions Playback Hardware Lineup EpgMatching SportPreview Recording Appearance Devices Users Notifications'),
    'css/main.css': 'live guide settings controls content states responsive admin live-controls recordings cards providers last'.split(' ').map(n => `css/${n}.css`)
};

/** A file of public/ and the parts it is split into, in load order. */
const webFiles = (file) => [file, ...(PARTS[file] || [])];
/** Their source as one script or stylesheet (for vm.runInContext, or to match against). */
const webSource = (file) => webFiles(file).map(f => fs.readFileSync(path.join(PUBLIC, f), 'utf8')).join('\n');

/** SportView in Node itself, for a test that needs no page; `UI` must be a global (helpers/webUi.js globalUi). */
const sportView = () => new Function(`${webSource('js/pages/SportView.js')}\nreturn SportView;`)();

module.exports = { PUBLIC, PARTS, webFiles, webSource, sportView };
