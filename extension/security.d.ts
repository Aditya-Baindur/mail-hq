export function fillForm(input: { origin: string; username: string; password: string; email?: string; mode?: 'login' | 'signup' | 'new-password' }): { ok: boolean; code?: string; fields?: number };
