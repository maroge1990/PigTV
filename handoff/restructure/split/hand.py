FILE.update({'LinkGate':'PigState','WatchAsk':'RecordingsUI','PlayerGamesFixture':'PlayerUI','TuningCardContent':'PlayerCore','TopShelfExport':'PigState','LibrarySearch':'SearchCore'})
for n in('AppPopUp','AppPopUpLayer','UndoToast'): ITEM[('AppPresenter',n)]='PigKit'
ITEM[('AppPresenter','View')]='PigKit'
for n in('WatchAsk','WatchAskCard','WatchAskPopUp'): ITEM[('PigPopUp',n)]='RecordingsUI'
CUTS|={('AppModel','LibraryView'),('ChannelArtwork','GuidePerf'),('PigLogoContrast','SportCardTint'),('PageWords','SportFrontText'),('RecordingSides','FixtureText'),
('AppModel','GuideFixtures'),('BrowseModel','GuideFixtures'),('BrowseModel','GuidePerf'),('SportHomeRules','RecordedRules')}
CUTS|={('SportHomePage','View')}
FILE.update({'PlayerButtons':'PlayerUI','PadPlayerModel':'PlayerUI'})
ITEM_K={('PigPopUp','View','watchAskPopUp'):'RecordingsUI'}  # (file, first member) -> target for one extension among several of a type
FILE.update({'BrowseStores':'PigState','SportFollowSettingsModel':'PigState'})
ITEM.update({('StreamInfo','PlaybackModel'):'PlayerUI',('PagePlaceholders','GuideGridPlaceholder'):'GuideUI',('PagePlaceholders','RecordingsPlaceholder'):'RecordingsUI',
('PlayerTVModel','PlayerQualityList'):'PlayerUI',('LibrarySearch','LibrarySearchFollow'):'SearchUI',('ChannelQuality','PhoneChannelTap'):'SportCore',('ChannelQuality','ChannelGrouping'):'SportCore'})
CUTS.clear(); CUTS|={('SportHomePage','View'),('AppModel','LibraryView')}
del FILE['SportFollowSettingsModel']
for n in('AppPresenter','AppPresentation','BackgroundWork','PendingUntil'): ITEM[('AppPresenter',n)]='PigBase'
# extension members whose name others share, so the graph can't see their users (ambig.py lists them)
ITEM_K.update({('DetailComponents','GuideProgramme','timeRange'):'PigBase',('RecordingProgress','Recording','progress'):'SportCore',('RecordPage','AppModel','record'):'PigState',('RecordPage','AppModel','recordWhenListed'):'PigState'})
CUTS.clear()
ITEM_K[('AppPresenter','View','appPopUpsOver')]='PigState'; ITEM_K[('AppPresenter','AppPopUpPages','install')]='PigKit'
for n in('AppPopUpLayer','AppPopUpPages','UndoToast'): ITEM[('AppPresenter',n)]='PigState'
ITEM_K[('BrowseModel','RecordingRuleOwner','changeRuleAnswering')]='SportCore'  # the defaults beside their protocol (Codex 6)
