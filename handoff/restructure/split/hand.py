FILE.update({'LinkGate':'PigState','WatchAsk':'RecordingsUI','PlayerGamesFixture':'PlayerUI','TuningCardContent':'PlayerCore','TopShelfExport':'PigState','LibrarySearch':'SearchCore'})
for n in('AppPopUp','AppPopUpLayer','UndoToast'): ITEM[('AppPresenter',n)]='PigKit'
ITEM[('AppPresenter','View')]='PigKit'
for n in('WatchAsk','WatchAskCard','WatchAskPopUp'): ITEM[('PigPopUp',n)]='RecordingsUI'
CUTS|={('AppModel','LibraryView'),('ChannelArtwork','GuidePerf'),('PigLogoContrast','SportCardTint'),('PageWords','SportFrontText'),('RecordingSides','FixtureText'),
('AppModel','GuideFixtures'),('BrowseModel','GuideFixtures'),('BrowseModel','GuidePerf'),('SportHomeRules','RecordedRules')}
