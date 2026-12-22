// ChannelList (tsconfig.web.json): what tsc cannot follow by itself. The methods each part adds with Object.assign, and
// what the object keeps on itself from outside its own file.
type TChannelListContextMenu = typeof ChannelListContextMenu;
type TChannelListFavourites = typeof ChannelListFavourites;
type TChannelListLiveGames = typeof ChannelListLiveGames;
interface ChannelList extends TChannelListContextMenu, TChannelListFavourites, TChannelListLiveGames {}
declare namespace ChannelList {
    let gameSnapshot: typeof ChannelListLiveGamesStatics.gameSnapshot;
}
interface ChannelList {
    _favStore: any;
    _gamesWired: any;
    _switchWired: any;
    firstRun: any;
}
