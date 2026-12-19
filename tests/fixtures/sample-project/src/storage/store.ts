import type { Session } from "../auth/session";

export interface SessionStore {
  get(id: string): Promise<Session | undefined>;
  put(session: Session): Promise<void>;
  delete(id: string): Promise<void>;
}

/** Keeps sessions in process memory. Lost on restart. */
export class MemorySessionStore implements SessionStore {
  private map = new Map<string, Session>();
  async get(id: string) {
    return this.map.get(id);
  }
  async put(session: Session) {
    this.map.set(session.id, session);
  }
  async delete(id: string) {
    this.map.delete(id);
  }
}
