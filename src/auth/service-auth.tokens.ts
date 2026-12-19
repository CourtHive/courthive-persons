// DI token for the resolved ServiceAuthConfig. Separate from the guard so
// tests can provide a config without importing the guard's module graph, and
// so the guard never reads `process.env` at request time — the fail-closed
// decision is made once, at boot, where a bad configuration stops the process
// instead of quietly admitting the next request.

export const SERVICE_AUTH_CONFIG = 'courthive-persons:service-auth-config';
