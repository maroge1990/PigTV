// SettingsPage (tsconfig.web.json): what tsc cannot follow by itself. The methods each part adds with Object.assign, and
// what the object keeps on itself from outside its own file.
interface SettingsPage {
    _saveStates: any;
}
