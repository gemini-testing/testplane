"use strict";

const { ExistingBrowser } = require("../../browser/existing-browser");
const { Calibrator } = require("../../browser/calibrator");
const { WorkerEvents } = require("../../events");
const ipc = require("../../utils/ipc");

module.exports = class BrowserPool {
    static create(config, emitter) {
        return new BrowserPool(config, emitter);
    }

    constructor(config, emitter) {
        this._config = config;
        this._emitter = emitter;
        this._calibrator = new Calibrator();
    }

    async getBrowser({ browserId, browserVersion, sessionId, sessionCaps, sessionOpts, state }) {
        const browser = ExistingBrowser.create(this._config, {
            id: browserId,
            version: browserVersion,
            state,
            emitter: this._emitter,
        });

        try {
            await browser.init({ sessionId, sessionCaps, sessionOpts }, this._calibrator);

            this._emitter.emit(WorkerEvents.NEW_BROWSER, browser.publicAPI, { browserId: browser.id, browserVersion });

            return browser;
        } catch (error) {
            if (!browser) {
                throw error;
            }

            browser.markAsBroken({ stubBrowserCommands: true });
            await this.freeBrowser(browser);

            throw Object.assign(error, { meta: browser.meta });
        }
    }

    async freeBrowser(browser) {
        try {
            await browser.quit();
        } finally {
            ipc.emit(`worker.${browser.sessionId}.freeBrowser`, browser.state);
        }
    }
};
