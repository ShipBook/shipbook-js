const { TestEnvironment } = require('jest-environment-jsdom');

// jsdom has no fetch API and no structuredClone; the SDK and the fake IndexedDB use Node's.
module.exports = class extends TestEnvironment {
  async setup() {
    await super.setup();
    Object.assign(this.global, { fetch, Headers, Request, Response, structuredClone });
  }
};
