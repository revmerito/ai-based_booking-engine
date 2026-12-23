// Helpers for staff-set hotel logins (team onboarding hands credentials over).

export const DASHBOARD_LOGIN_URL = 'https://app.staybooker.ai/login';

// 12 characters from an unambiguous alphabet, always mixing cases, a digit and a symbol.
export function generatePassword(): string {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '@#$%&*'];
  const all = sets.join('');
  const pick = (chars: string) => chars[crypto.getRandomValues(new Uint32Array(1))[0] % chars.length];
  const out = sets.map(pick);
  while (out.length < 12) out.push(pick(all));
  for (let i = out.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join('');
}

export function loginDetailsText(hotelName: string, email: string, password: string): string {
  return `Staybooker dashboard login for ${hotelName}\n\nLogin: ${DASHBOARD_LOGIN_URL}\nEmail: ${email}\nPassword: ${password}\n\nPlease change your password after your first login (Profile → Change password).`;
}
