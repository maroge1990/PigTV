import childProcess from 'node:child_process';

/**
 * child_process.spawn with one way to fail before it returns: it throws (#587). Out of file handles, Node returns a
 * process with no pipes whose 'error' comes in the next tick: using a pipe throws first, nobody hears that 'error', and it
 * ends the server. Every other failure is an 'error' event, always heard here, so a caller only adds what it does about it.
 */
export const spawn = ((command: string, args: string[], options: childProcess.SpawnOptions = {}) => {
    const proc = childProcess.spawn(command, args, options);
    proc.on('error', () => { /* the caller's own listener says so */ });
    const kinds = Array.isArray(options.stdio) ? options.stdio : [0, 1, 2].map(() => options.stdio ?? 'pipe');
    if ([proc.stdin, proc.stdout, proc.stderr].some((pipe, i) => kinds[i] === 'pipe' && !pipe)) {
        throw new Error('the program could not be started: no file handles left');
    }
    return proc;
}) as typeof childProcess.spawn;
