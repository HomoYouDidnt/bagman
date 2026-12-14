import { createHash } from "node:crypto";

/** Short, one-way tag for a Plaid client ID, so the free-link count follows the keys without storing them. */
export const clientTag = (clientId: string | undefined) => (clientId ? createHash("sha256").update(clientId).digest("hex").slice(0, 12) : null);
