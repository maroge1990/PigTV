import express from 'express';
import type { Request, Response } from 'express';
import * as db from '../db.mts';
import type { User } from '../db.mts';
import * as auth from '../auth.mts';
import { createLimiter } from '../services/rateLimit.mts';

const router = express.Router();

// Failed logins per client and username. bcrypt already slows each guess, but
// nothing stopped a patient one from making thousands. Counting only failures
// (and forgetting them on success) means the household is never locked out for
// typing the right password. Keyed on the socket address plus the username, so
// one person's mistakes never block someone else, and never on X-Forwarded-For,
// which a client can set to anything.
const loginFailures = createLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
const loginKey = (req: Request): string => `${req.socket?.remoteAddress || 'unknown'}|${String(req.body?.username || '').trim().toLowerCase()}`;
const beingChecked = new Map<string, number>(); // key -> sign-ins whose answer is not known yet: they may all be failures
const IN_A_MOMENT = 'Too many sign-ins at once. Try again in a moment.';

// How sign-in and bearer tokens find users (server/auth.mts)
auth.configureLocalStrategy(
    async (username) => await db.users.getByUsername(username),
    async (password, hash) => await auth.verifyPassword(password, hash)
);

auth.configureJwtStrategy(
    async (id) => await db.users.getById(id)
);

const NAME_MAX = 64;
const NO_NAME = `The user name must have 1 to ${NAME_MAX} characters`;
/** A user name as it is kept: without spaces around it. Null when it is not a usable one. */
function nameOf(value: unknown): string | null {
    const name = typeof value === 'string' ? value.trim() : '';
    return name && name.length <= NAME_MAX && !/\p{Cc}/u.test(name) ? name : null;
}
const shortPassword = (value: unknown): boolean => typeof value !== 'string' || value.length < 6;

/** A refusal meant for the person (db.mts) with its own status, anything else as a fault. */
function answerError(res: Response, err: unknown, what: string): void {
    const { userFacing, status, message } = err as { userFacing?: boolean; status?: number; message?: string };
    if (userFacing && status) return void res.status(status).json({ error: message });
    console.error(`Error ${what}:`, err);
    res.status(500).json({ error: message || 'Server error' });
}

/**
 * Check if initial setup is required
 * GET /api/auth/setup-required
 */
router.get('/setup-required', async (req, res) => {
    try {
        const userCount = await db.users.count();
        res.json({ setupRequired: userCount === 0 });
    } catch (err) {
        console.error('Error in /setup-required:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * Initial setup - Create admin user
 * POST /api/auth/setup
 */
router.post('/setup', async (req, res) => {
    try {
        const userCount = await db.users.count();

        // Check if setup already done
        if (userCount > 0) {
            return res.status(400).json({ error: 'Setup already completed' });
        }

        const { username: asked, password } = req.body || {};

        if (!asked || !password) {
            return res.status(400).json({ error: 'Username and password required' });
        }
        const username = nameOf(asked);
        if (!username) return res.status(400).json({ error: NO_NAME });

        if (shortPassword(password)) {
            return res.status(400).json({ error: 'Password must be at least 6 characters' });
        }

        // Create admin user
        const passwordHash = await auth.hashPassword(password);
        const adminUser = await db.users.create({
            username,
            passwordHash,
            role: 'admin'
        }, { first: true });

        // Generate token for immediate login
        const token = auth.generateToken(adminUser);

        res.status(201).json({
            message: 'Admin user created successfully',
            token,
            user: adminUser
        });
    } catch (err) {
        answerError(res, err, 'in /setup');
    }
});

/**
 * Login with username and password (bcrypt), answered with a JWT
 * POST /api/auth/login
 */
router.post('/login', (req, res, next) => {
    const key = loginKey(req);
    const { blocked, retryAfterSec } = loginFailures.check(key);
    if (blocked) {
        res.set('Retry-After', String(retryAfterSec));
        return res.status(429).json({ error: 'Too many failed sign-in attempts. Try again later.', retryAfterSec });
    }

    const checking = beingChecked.get(key) ?? 0;
    if (loginFailures.count(key) + checking >= loginFailures.max) return void res.set('Retry-After', '5').status(429).json({ error: IN_A_MOMENT, retryAfterSec: 5 });

    beingChecked.set(key, checking + 1);
    auth.authenticateCredentials(req.body, req.socket?.remoteAddress).then(({ user, message, busy }) => {
        if (busy) return res.set('Retry-After', '5').status(429).json({ error: IN_A_MOMENT, retryAfterSec: 5 });
        if (!user) {
            loginFailures.record(key);
            return res.status(401).json({ error: message || 'Invalid credentials' });
        }
        loginFailures.clear(key);

        // Generate JWT token
        const token = auth.generateToken(user);

        res.json({
            token,
            user: {
                id: user.id,
                username: user.username,
                role: user.role
            }
        });
    }).catch((err) => {
        console.error('Login error:', err);
        res.status(500).json({ error: 'Server error' });
    }).finally(() => {
        const left = beingChecked.get(key)! - 1;
        if (left) beingChecked.set(key, left); else beingChecked.delete(key);
    });
});

/**
 * Logout (client-side handles token removal)
 * POST /api/auth/logout
 */
router.post('/logout', (req, res) => {
    // With JWT, logout is handled client-side by removing the token
    // This endpoint exists for consistency and future server-side token blacklisting
    res.json({ success: true, message: 'Logged out successfully' });
});

/**
 * Get current user
 * GET /api/auth/me
 */
router.get('/me', auth.requireAuth, async (req, res) => {
    try {
        const user = await db.users.getById(req.user!.id);

        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        res.json({
            id: user.id,
            username: user.username,
            role: user.role
        });
    } catch (err) {
        console.error('Error in /me:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * Get all users (admin only)
 * GET /api/auth/users
 */
router.get('/users', auth.requireAuth, auth.requireAdmin, async (req, res) => {
    try {
        const allUsers = await db.users.getAll();

        // Remove password hashes
        const users = allUsers.map(u => {
            const { passwordHash, sessionEpoch, ...userWithoutPassword } = u;
            return userWithoutPassword;
        });

        res.json(users);
    } catch (err) {
        console.error('Error fetching users:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * Create a new user (admin only)
 * POST /api/auth/users
 */
router.post('/users', auth.requireAuth, auth.requireAdmin, async (req, res) => {
    try {
        const { username: asked, password, role } = req.body || {};

        if (!asked || !password || !role) {
            return res.status(400).json({ error: 'Username, password, and role are required' });
        }
        const username = nameOf(asked);
        if (!username) return res.status(400).json({ error: NO_NAME });

        if (shortPassword(password)) {
            return res.status(400).json({ error: 'Password must be at least 6 characters' });
        }

        if (!['admin', 'viewer'].includes(role)) {
            return res.status(400).json({ error: 'Role must be either "admin" or "viewer"' });
        }

        const passwordHash = await auth.hashPassword(password);
        const newUser = await db.users.create({
            username,
            passwordHash,
            role
        });

        res.status(201).json(newUser);
    } catch (err) {
        answerError(res, err, 'creating user');
    }
});

/**
 * Update a user (admin only). A new password signs that user out everywhere (db.users.update).
 * PUT /api/auth/users/:id
 */
router.put('/users/:id', auth.requireAuth, auth.requireAdmin, async (req, res) => {
    try {
        const id = req.params.id as string;
        const { username: asked, password, role } = req.body || {};

        const updates: Partial<User> = {};

        // the web's form sends the name whether or not it was changed: one from before these rules stays usable
        if (asked && asked !== (await db.users.getById(id))?.username) {
            const username = nameOf(asked);
            if (!username) return res.status(400).json({ error: NO_NAME });
            updates.username = username;
        }

        if (password) {
            if (shortPassword(password)) {
                return res.status(400).json({ error: 'Password must be at least 6 characters' });
            }
            updates.passwordHash = await auth.hashPassword(password);
        }

        if (role) {
            if (!['admin', 'viewer'].includes(role)) {
                return res.status(400).json({ error: 'Role must be either "admin" or "viewer"' });
            }

            updates.role = role; // never the last admin's (db.users.update)
        }

        const updatedUser = await db.users.update(id, updates);
        res.json(updatedUser);
    } catch (err) {
        answerError(res, err, 'updating user');
    }
});

/**
 * Delete a user (admin only)
 * DELETE /api/auth/users/:id
 */
router.delete('/users/:id', auth.requireAuth, auth.requireAdmin, async (req, res) => {
    try {
        const id = req.params.id as string;

        // Prevent deleting yourself
        if (parseInt(id) === req.user!.id) {
            return res.status(400).json({ error: 'Cannot delete your own account' });
        }

        await db.users.delete(id);
        res.json({ success: true, message: 'User deleted successfully' });
    } catch (err) {
        answerError(res, err, 'deleting user');
    }
});

// Exposed so tests can inspect and lower the limit.
export default Object.assign(router, { loginFailures });
