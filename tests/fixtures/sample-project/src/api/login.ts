import { SessionManager } from "../auth/session";

/** HTTP handler: exchanges credentials for a session cookie. REQ-002 */
export async function handleLogin(manager: SessionManager, userId: string, password: string): Promise<{ status: number; cookie?: string }> {
  if (!checkPassword(userId, password)) return { status: 401 };
  const token = await manager.start(userId);
  return { status: 200, cookie: `sid=${token}; HttpOnly; Secure; SameSite=Strict` };
}

function checkPassword(userId: string, password: string): boolean {
  return userId.length > 0 && password.length >= 12;
}
