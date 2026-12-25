import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';
import JWT_SECRET from './authSecret.mts';
import { users } from './db.mts';
import * as deviceAuth from './services/deviceAuth.mts';
import * as webSignIn from './services/webSignIn.mts';
import type { User } from './db.mts';
import type { Account } from './routes/types.mts';

/**
 * Authentication and Authorization Module
 * Handles user authentication and role-based access control with bearer tokens: a
 * browser's own (services/webSignIn.mts), or a JWT (a paired device's), verified directly with jsonwebtoken (0136; passport, passport-jwt
 * and passport-local were removed - they wrapped exactly this).
 */

// JWT Secret - In production, use environment variable
const JWT_EXPIRY = '24h';

/**
 * Hash password using bcrypt
 */
export async function hashPassword(password: string): Promise<string> {
    const salt = await bcrypt.genSalt(10);
    return bcrypt.hash(password, salt);
}

/**
 * Verify password against hash
 */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
}

/**
 * A token for this person's sign-in with a password: it lasts while it is used (webSignIn.mts, #654). While the database
 * cannot be written to (a full disk) it is one that needs nothing kept and ends after a day, so Status can still be reached.
 */
export function signIn(user: Pick<User, 'id' | 'username' | 'role' | 'sessionEpoch'>): string {
    try { return webSignIn.start(user); } catch (err) {
        console.warn('[Auth] A sign-in could not be kept, so it lasts a day:', (err as Error).message);
        return generateToken(user);
    }
}

/** Signing out ends the sign-in the request came with. A paired device's stays: it is removed on the Devices page. */
export function signOut(req: Request): void {
    const token = bearerToken(req);
    if (!token) return;
    if (webSignIn.isOne(token)) return webSignIn.end(token);
    try { if (!(jwt.verify(token, JWT_SECRET) as unknown as Claims).deviceId) webSignIn.end(token, true); } catch { /* no good already */ }
}

/**
 * Generate JWT token
 */
export function generateToken(user: Pick<User, 'id' | 'username' | 'role' | 'sessionEpoch'>): string {
    return jwt.sign(
        {
            id: user.id,
            username: user.username,
            role: user.role,
            epoch: user.sessionEpoch || 0
        },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRY }
    );
}

// How users are looked up. routes/auth.mts sets these at load; until then the
// user store is asked directly, so a route mounted without routes/auth.mts still
// authenticates.
type ByUsername = (username: string) => Promise<User | null | undefined>;
type PasswordCheck = (password: string, hash: string) => Promise<boolean>;
type ById = (id: number) => Promise<User | null | undefined>;
let lookupByUsername: ByUsername = async (username) => users.getByUsername(username);
let checkPassword: PasswordCheck = async (password, hash) => verifyPassword(password, hash);
let lookupById: ById = async (id) => users.getById(id);

/** Where username/password sign-in finds a user and checks the password. */
export function configureLocalStrategy(getUserByUsername: ByUsername, verifyUserPassword: PasswordCheck): void {
    lookupByUsername = getUserByUsername;
    checkPassword = verifyUserPassword;
}

/** Where a bearer token's user is looked up (its role comes from the store, not the token). */
export function configureJwtStrategy(getUserById: ById): void {
    lookupById = getUserById;
}

/**
 * Passwords are checked one at a time: each takes tens of milliseconds of the thread that also serves every stream. With
 * this many waiting, or this many from one address, another is not taken on: one address never holds the others up.
 */
const MAX_WAITING = 20;
const MAX_WAITING_EACH = 5;
let waiting = 0;
const waitingFrom = new Map<string, number>();
let last: Promise<unknown> = Promise.resolve();
const isFull = (from: string): boolean => waiting >= MAX_WAITING || (waitingFrom.get(from) ?? 0) >= MAX_WAITING_EACH;
function inTurn<T>(from: string, check: () => Promise<T>): Promise<T> {
    waiting++;
    waitingFrom.set(from, (waitingFrom.get(from) ?? 0) + 1);
    const mine = last.then(check).finally(() => {
        waiting--;
        const left = waitingFrom.get(from)! - 1;
        if (left) waitingFrom.set(from, left); else waitingFrom.delete(from);
    });
    last = mine.catch(() => {});
    return mine;
}
/** Nobody's: what a password is compared with when there is no such user, so that every sign-in goes the same way. */
const NO_HASH = '$2b$10$fG6IyQKU/MTd44gWeKKHsen6tsarzdCiD1eOZkYom8W2g5ZN55unq';

/**
 * Username/password sign-in, as passport-local did it: the credentials come
 * from the JSON body; either missing (or not text) is "Missing credentials", an unknown user
 * or a wrong password "Invalid credentials". Resolves { user } or
 * { user: false, message }, with `busy` when it was not looked at; a lookup or bcrypt failure rejects (a 500).
 * `from`: the address it came from. A name is looked up as typed, then without spaces around it, as new names are kept.
 */
export async function authenticateCredentials(body: { username?: unknown; password?: unknown } | null | undefined, from = 'unknown'): Promise<{ user: User; message?: undefined; busy?: undefined } | { user: false; message: string; busy?: boolean }> {
    const username = body?.username;
    const password = body?.password;
    if (!username || !password || typeof username !== 'string' || typeof password !== 'string') return { user: false, message: 'Missing credentials' };
    if (isFull(from)) return { user: false, message: 'Too many sign-ins at once. Try again in a moment.', busy: true };
    return inTurn(from, async () => {
        const user = await lookupByUsername(username) || (username.trim() !== username ? await lookupByUsername(username.trim()) : null);
        const isValid = await checkPassword(password, user?.passwordHash || NO_HASH);
        if (!user?.passwordHash || !isValid) return { user: false, message: 'Invalid credentials' };
        return { user };
    });
}

/** The token from `Authorization: Bearer <token>` (scheme case-insensitive), else null. */
function bearerToken(req: Request): string | null {
    const header = req.headers?.authorization;
    if (typeof header !== 'string') return null;
    const match = header.match(/(\S+)\s+(\S+)/);
    return match && match[1]!.toLowerCase() === 'bearer' ? match[2]! : null;
}

/** What PigTV signs into a token (generateToken above, deviceAuth's device tokens), or keeps of a browser's sign-in. */
interface Claims { id: number; deviceId?: string; epoch?: number }

/**
 * The user a token names, or null when it does not verify, the user no longer
 * exists, their password has changed since it was issued (1137: `epoch`; a token
 * from before then has none, which is 0), or the device has been revoked. What passport-jwt's strategy did,
 * step for step. The role comes from the user store, never from the token, so
 * a demoted or deleted user loses access at once rather than at expiry.
 */
async function userFromToken(token: string | null, client: string | null = null): Promise<Account | null> {
    if (!token || typeof token !== 'string') return null;
    let payload: Claims;
    const kept = webSignIn.isOne(token) ? webSignIn.find(token) : null;
    if (kept) payload = { id: kept.user_id, epoch: kept.epoch };
    else {
        try {
            payload = jwt.verify(token, JWT_SECRET) as unknown as Claims;
        } catch (err) {
            return null;
        }
        if (webSignIn.isEnded(token)) return null;
    }

    const user = await lookupById(payload.id);
    if (!user) return null;
    if ((payload.epoch || 0) !== (user.sessionEpoch || 0)) return null;

    // Device tokens are long-lived by design, so revocation has to be
    // checked on use rather than left to expiry.
    if (payload.deviceId) {
        if (!deviceAuth.isDeviceValid(payload.deviceId)) return null;
        deviceAuth.touchDevice(payload.deviceId, client);
    }
    if (kept) webSignIn.used(token, kept);

    return {
        id: user.id,
        username: user.username,
        role: user.role,
        deviceId: payload.deviceId || null,
        sessionEpoch: payload.epoch || 0
    };
}

/** The user a request's bearer header names, or null (see userFromToken). */
async function userFromBearer(req: Request): Promise<Account | null> {
    return userFromToken(bearerToken(req), deviceAuth.clientHeader(req));
}

/**
 * Middleware: require a valid bearer token. 401 "Unauthorized" (plain, as
 * passport answered) without one; a failing user lookup goes to Express's
 * error handler.
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
    userFromBearer(req).then((user) => {
        if (!user) {
            res.statusCode = 401;
            return res.end('Unauthorized');
        }
        req.user = user;
        next();
    }, next);
}

/**
 * Authenticate a stream request. Always enforced (R01): the media endpoints
 * (/api/proxy, /api/transcode, the recordings' media routes) serve only PigTV's
 * own clients, so there is no unauthenticated mode and no setting to turn it off.
 *
 * A media player cannot send an Authorization header: a <video src> and
 * AVPlayer both just issue a plain GET. So stream endpoints accept the token
 * as a query parameter instead, which is the usual answer and the reason those
 * URLs should be treated as bearer tokens in their own right (they are kept
 * out of logs by redact(), and every response carries Referrer-Policy:
 * no-referrer).
 *
 * The token is validated exactly as userFromBearer does (userFromToken): token
 * verified, user looked up in the store (the role is the store's, not the
 * token's), device revocation checked. Any failure, including a user-store
 * error, is a 401 JSON: a stream request is never let through unchecked.
 */
export function streamAuth(req: Request, res: Response, next: NextFunction) {
    const queryToken = typeof req.query?.token === 'string' ? req.query.token : null;
    const token = queryToken || bearerToken(req);
    if (!token) return res.status(401).json({ error: 'Authentication required' });
    userFromToken(token, deviceAuth.clientHeader(req)).then((user) => {
        if (!user) return res.status(401).json({ error: 'Invalid or expired token' });
        req.user = user;
        next();
    }, () => res.status(401).json({ error: 'Invalid or expired token' }));
}

/**
 * Middleware: Require admin role
 */
export function requireAdmin(req: Request, res: Response, next: NextFunction) {
    if (!req.user || req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Forbidden - Admin access required' });
    }
    next();
}
