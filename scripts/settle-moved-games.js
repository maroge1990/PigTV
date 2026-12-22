// Before a rollback below server 4.4.0: cancel the recordings that wait for their game's new time (#458). Such a booking
// stands at the game's old time until the guide lists the new one; an older build does not know that and would record it.
// Run inside the container, before it is replaced: docker exec PigTV node scripts/settle-moved-games.js
const n = require('../server/services/recordingRules.mts').settleForRollback();
console.log(`Cancelled ${n} recording${n === 1 ? '' : 's'} at a time its game has moved from.`);
process.exit(0);
