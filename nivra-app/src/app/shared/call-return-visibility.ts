export function globalCallReturnVisible(context: { url: string; authenticated: boolean; locked: boolean; active: boolean; phase: string }): boolean {
  return context.authenticated && !context.locked && context.active && !['idle', 'ringing'].includes(context.phase)
    && !/^\/app(?:\/|[?#]|$)/.test(context.url);
}
