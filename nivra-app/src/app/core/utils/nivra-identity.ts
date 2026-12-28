import { formatNivraNumber } from './nivra-number';

interface IdentityProfile {
  alias?: string | null;
  displayName?: string | null;
  nivraNumber?: string | null;
  phone?: string | null;
  isPrivateAccount?: boolean;
}

// Only the old private-registration format is inferred on older API versions.
// Hiding a normal profile from discovery does not turn it into an ID account.
export function isLegacyPrivateAlias(alias: string | null | undefined): boolean {
  return /^n_[a-f0-9]{24}$/i.test(alias?.trim() ?? '');
}

export function isNivraIdAccount(profile: IdentityProfile | null | undefined): boolean {
  return profile?.isPrivateAccount ?? (!profile?.phone && isLegacyPrivateAlias(profile?.alias));
}

export function identityDisplayName(profile: IdentityProfile | null | undefined, fallback = ''): string {
  const name = profile?.displayName?.trim();
  if (name && !isLegacyPrivateAlias(name)) return name;
  if (isNivraIdAccount(profile) && isLegacyPrivateAlias(profile?.alias)) {
    const number = formatNivraNumber(profile?.nivraNumber);
    return number ? `Nivra ${number}` : 'Nivra ID';
  }
  return profile?.phone?.trim() || profile?.alias?.trim() || fallback;
}

const femininePlaces = ['luna', 'bruma', 'nube', 'aura', 'noche', 'brisa', 'sombra', 'isla', 'selva', 'ola', 'roca', 'flor'];
const aliasPlaces = [...femininePlaces, 'eco', 'sol', 'bosque', 'cielo', 'mar', 'rio', 'valle', 'faro', 'lago', 'rayo', 'viento', 'monte'];
const aliasMoods = ['azul', 'lunar', 'libre', 'polar', 'dorado', 'secreto', 'sereno', 'suave', 'claro', 'oculto', 'magico', 'verde', 'feliz', 'noble', 'vivo', 'brillante'];

// This is a draft suggestion, never a password or an automatically saved alias.
// The regular server availability check still owns uniqueness.
export function suggestNivraAlias(previous = ''): string {
  const values = crypto.getRandomValues(new Uint32Array(3));
  let index = values[0] % aliasPlaces.length;
  if (previous.startsWith(aliasPlaces[index] + '.')) index = (index + 1) % aliasPlaces.length;
  const mood = aliasMoods[values[1] % aliasMoods.length];
  const adjective = index < femininePlaces.length ? mood.replace(/o$/, 'a') : mood;
  return `${aliasPlaces[index]}.${adjective}${10 + values[2] % 90}`;
}
