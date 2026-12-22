/** The types every TypeScript route shares. Types only: nothing here runs. */

/** The signed-in account, as auth.mts leaves it on a request that requireAuth or requireAdmin let through. */
export interface Account { id: number; username: string; role: string; /** the paired device whose token was used; null for a password login */ deviceId?: string | null; /** the token's sign-in epoch (db.users.update) */ sessionEpoch?: number }

declare global {
    namespace Express {
        interface Request { user?: Account }
    }
}
