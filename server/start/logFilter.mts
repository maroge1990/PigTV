import { format } from 'node:util';
import { redact } from '../redact.mts';

// Every line the server prints goes through redact() here, whatever it was made of: a name a provider or a person chose,
// an error object with all it carries. Each caller still words its own line; this is for what it did not think of.
for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const print = console[level].bind(console);
    console[level] = (...parts: unknown[]) => print('%s', redact(format(...parts)));
}
