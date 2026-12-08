// The 'failover' part of recording-segments.test.js, in its own process so the parts run at once (see the top of that file).
require('./helpers/testPart').set('failover');
require('./recording-segments.test.js');
