import { TokenSigner } from "./token";
import type { SessionStore } from "../storage/store";

/** How long an idle session stays valid. */
export const IDLE_TIMEOUT_MS = 30 * 60 * 1000;

export interface Session {
  id: string;
  userId: string;
  lastSeen: number;
}

/**
 * Creates, refreshes and ends user sessions.
 * @implements REQ-001
 * @adr ADR-001
 */
export class SessionManager {
  constructor(private store: SessionStore, private signer: TokenSigner) {}

  async start(userId: string): Promise<string> {
    const session: Session = { id: crypto.randomUUID(), userId, lastSeen: Date.now() };
    await this.store.put(session);
    return this.signer.sign(session.id);
  }

  /** Slide the idle window forward when the user is active. */
  async touch(token: string): Promise<Session | null> {
    const id = this.signer.verify(token);
    if (!id) return null;
    const session = await this.store.get(id);
    if (!session || isExpired(session, Date.now())) {
      await this.end(token);
      return null;
    }
    session.lastSeen = Date.now();
    await this.store.put(session);
    return session;
  }

  async end(token: string): Promise<void> {
    const id = this.signer.verify(token);
    if (id) await this.store.delete(id);
  }
}

export function isExpired(session: Session, now: number): boolean {
  return now - session.lastSeen > IDLE_TIMEOUT_MS;
}
