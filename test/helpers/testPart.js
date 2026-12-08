// Which part of a split test file this process runs (recording-segments.test.js): set by the part's own file before
// it loads the shared one; unset, the shared file runs its 'main' part.
let current = null;
module.exports = { set(name) { current = name; }, get: () => current };
