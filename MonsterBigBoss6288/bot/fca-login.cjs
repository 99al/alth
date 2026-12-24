'use strict';

function loginPromiseApi(login, credentials, options) {
  if (typeof login !== 'function') {
    return Promise.reject(new TypeError('FCA login must be a function'));
  }

  return Promise.resolve()
    .then(() => login(credentials, options))
    .then(result => {
      const api = result && typeof result === 'object' && result.api && typeof result.api === 'object'
        ? result.api
        : result;
      if (
        !api ||
        typeof api !== 'object' ||
        Array.isArray(api) ||
        typeof api.listenMqtt !== 'function' ||
        typeof api.sendMessage !== 'function'
      ) {
        throw new Error('FCA login returned no API context');
      }
      return api;
    });
}

module.exports = { loginPromiseApi };
