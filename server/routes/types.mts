/** The types every TypeScript route shares. Types only: nothing here runs. */

/** The signed-in account, as auth.js leaves it on a request that requireAuth or requireAdmin let through. */
export interface Account { id: number; username: string; role: string }

declare global {
    namespace Express {
        interface Request { user?: Account }
    }
}
