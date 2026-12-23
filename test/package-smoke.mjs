export const provider = 'mulator';
export const args = ['--platform', 'ios'];
export function environment(endpoint) {
  return { MULATOR_API_KEY: 'mul_test', MULATOR_API_URL: endpoint };
}
/** The one endpoint `connect mulator`'s verification calls; anything else is a request it must not make. */
export function respond(url, rejectCredentials) {
  if (new URL(url, 'http://fixture').pathname !== '/api/v1/simulator/sessions')
    return { status: 404, body: { error: { code: 'not_found', message: 'No route.' } } };
  return rejectCredentials
    ? { status: 401, body: { error: { code: 'unauthorized', message: 'Sign in again: the API key is missing, wrong or revoked.' } } }
    : { body: { sessions: [], next_before: null } };
}
export const userAgentPattern = /^agent-device-cli\/\d+\.\d+\.\d+/;
