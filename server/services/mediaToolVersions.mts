// Bounded, URL-free tool identity for startup logs and Status. No feed is opened.
import childProcess from 'node:child_process';
const { spawnSync } = childProcess;
export interface ToolVersion { version: string | null; origin: 'unavailable' | 'system' | 'bundled' | 'custom' }
export interface MediaTools { ffmpeg: ToolVersion; ffprobe: ToolVersion; mismatch: boolean }
type Ran = { status: number | null; stdout?: string; error?: Error | undefined };
type Exec = (file: string, args: string[], options: { encoding: 'utf8'; timeout: number; maxBuffer: number }) => Ran;
function inspect(paths: { ffmpeg?: string | null; ffprobe?: string | null }, exec: Exec = spawnSync): MediaTools {
    const result = {} as MediaTools;
    for (const tool of ['ffmpeg', 'ffprobe'] as const) {
        const file = paths[tool];
        const origin = !file ? 'unavailable' : file === tool ? 'system'
            : /ffmpeg-static|@ffprobe-installer/.test(file) ? 'bundled' : 'custom';
        let version = null;
        if (file) {
            let r: Ran;
            try { r = exec(file, ['-version'], { encoding: 'utf8', timeout: 2000, maxBuffer: 1024 * 1024 }); } catch { r = { status: -1 }; }
            if (!r.error && r.status === 0) version = new RegExp(`^${tool} version n?(\\d+(?:\\.\\d+){1,2})(?:[ +\\-]|$)`).exec(r.stdout || '')?.[1] || null;
        }
        result[tool] = { version, origin };
    }
    result.mismatch = !!result.ffmpeg.version && !!result.ffprobe.version && result.ffmpeg.version !== result.ffprobe.version;
    return result;
}
export { inspect };
