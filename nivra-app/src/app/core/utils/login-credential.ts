import { firstValueFrom, timeout } from 'rxjs';
import type { NivraApiService } from '../services/nivra-api.service';

interface CredentialParameters { protocol: string; salt: string | null; }
export interface LoginProof { password: string; authKey?: string; authSalt?: string; upgradeCredential?: true; }
const protocol = 'nivra-auth-v1';
const incompatible = () => Error('La versión del servidor cambió. Vuelve a iniciar sesión.');

function base64(bytes: Uint8Array): string { return btoa(String.fromCharCode(...bytes)); }

export async function deriveLoginProof(password: string, salt: string): Promise<LoginProof> {
  if (!/^[a-zA-Z0-9+/]{22}==$/.test(salt)) throw incompatible();
  const random = Uint8Array.from(atob(salt), c => c.charCodeAt(0));
  if (random.length !== 16 || base64(random) !== salt) throw incompatible();
  const encoder = new TextEncoder();
  const domain = encoder.encode(protocol + '\0');
  const inputSalt = new Uint8Array(domain.length + random.length);
  inputSalt.set(domain);
  inputSalt.set(random, domain.length);
  const input = encoder.encode(password);
  try {
    const key = await crypto.subtle.importKey('raw', input, 'PBKDF2', false, ['deriveBits']);
    const derived = new Uint8Array(await crypto.subtle.deriveBits({
      name: 'PBKDF2', hash: 'SHA-256', salt: inputSalt, iterations: 600000,
    }, key, 256));
    // An old API must reject this request, never store the derived value as a password.
    try { return { password: '', authSalt: salt, authKey: base64(derived) }; }
    finally { derived.fill(0); }
  } finally { input.fill(0); }
}

export async function loginProof(api: NivraApiService, password: string,
  purpose: 'login' | 'current' | 'new', alias?: string): Promise<LoginProof> {
  if (purpose === 'new' && (password.length < 10 || !password.trim())) {
    throw Error('Usa una contraseña de al menos 10 caracteres.');
  }
  if (purpose === 'login' && !alias) throw incompatible();
  let params: CredentialParameters;
  try {
    params = await firstValueFrom(api.post<CredentialParameters>('/auth/credential',
      { purpose, ...(purpose === 'login' ? { alias } : {}) }, { skipAuth: purpose !== 'current' }).pipe(timeout(150000)));
  } catch (error: any) {
    // Compatibility with deployments predating credential separation. A failed
    // login, timeout or malformed challenge must never trigger a password retry.
    if (error?.status !== 404) throw error;
    const previous = await firstValueFrom(api.get<{ version: string; minimumCallProtocol: number }>(
      '/client/compatibility', { skipAuth: true }).pipe(timeout(60000)));
    if (previous?.minimumCallProtocol !== 2 || !/^12\.0\.[0-7]$/.test(previous.version)) throw incompatible();
    return { password };
  }
  if (params?.protocol !== protocol) throw incompatible();
  if (purpose === 'new') return deriveLoginProof(password, base64(crypto.getRandomValues(new Uint8Array(16))));
  if (params.salt === null) {
    // One old password verification is required to transition a legacy row.
    return purpose === 'login' ? { password, upgradeCredential: true } : { password };
  }
  return deriveLoginProof(password, params.salt);
}

export async function resolvedProof(first: LoginProof, password: string, salt?: string | null): Promise<LoginProof> {
  if (first.upgradeCredential) {
    if (!salt) throw incompatible();
    return deriveLoginProof(password, salt);
  }
  if (first.authSalt && first.authSalt !== salt) throw incompatible();
  return first;
}
