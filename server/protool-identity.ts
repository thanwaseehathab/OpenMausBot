// Who a Protool sign-in is, as its session records it. On its own, imported by the session store and the visibility rules.
const USER_ID = "protool:";
const EMAIL_DOMAIN = "@protool.local";

export function isProtoolSession(session: { userId?: string }): boolean {
  return session.userId?.startsWith(USER_ID) === true;
}

export function isProtoolEmail(email: string | undefined): boolean {
  return email?.trim().toLowerCase().endsWith(EMAIL_DOMAIN) === true;
}

export function protoolIdentity(name: string): { userId: string; email: string } {
  const account = name.trim().toLowerCase();
  return { userId: `${USER_ID}${account}`, email: `${account}${EMAIL_DOMAIN}` };
}

export function protoolAccount(userId: string): string {
  return userId.slice(USER_ID.length);
}
