"use strict";

const { cleanupRrweb, installRrwebAndCollectEvents, markRrwebContextAsFresh } = require("src/browser/history/rrweb");

describe("browser/history/rrweb", () => {
    const sandbox = sinon.createSandbox();

    afterEach(() => sandbox.restore());

    describe("cleanup", () => {
        let session;

        beforeEach(() => {
            session = {
                sessionId: "same-session",
                capabilities: { browserName: "chrome" },
                execute: sandbox.stub().resolves({ isRrwebInstalled: true, rrwebEvents: [] }),
            };
        });

        it("should skip cleanup in a fresh context without recording attempts", async () => {
            markRrwebContextAsFresh(session);

            await cleanupRrweb(session, {});

            assert.notCalled(session.execute);
        });

        it("should keep cleanup for an attachment with unknown recorder state", async () => {
            await cleanupRrweb(session, {});

            assert.calledOnce(session.execute);
        });

        it("should collect snapshots and clean up after recording in a fresh context", async () => {
            markRrwebContextAsFresh(session);
            const events = [{ type: 2, timestamp: 123, data: {} }];
            session.execute.resolves({ isRrwebInstalled: true, rrwebEvents: events });

            assert.deepEqual(await installRrwebAndCollectEvents(session, {}), events);
            session.execute.resetHistory();
            await cleanupRrweb(session, {});

            assert.calledOnce(session.execute);
        });

        it("should clean up after an installation error even if isolation finishes later", async () => {
            let rejectInstallation;
            session.execute.returns(new Promise((_, reject) => (rejectInstallation = reject)));
            const error = new Error("connection lost after script execution");

            const installation = installRrwebAndCollectEvents(session, {});
            markRrwebContextAsFresh(session);
            rejectInstallation(error);
            await assert.isRejected(installation, error);
            session.execute.resolves();
            session.execute.resetHistory();
            await cleanupRrweb(session, {});

            assert.calledOnce(session.execute);
        });

        it("should retry cleanup after a failed cleanup instead of assuming the context is clean", async () => {
            markRrwebContextAsFresh(session);
            await installRrwebAndCollectEvents(session, {});
            session.execute.resetHistory();
            session.execute.rejects(new Error("cleanup failed"));
            await cleanupRrweb(session, {});
            session.execute.resolves();

            await cleanupRrweb(session, {});

            assert.calledTwice(session.execute);
        });

        it("should not trust a new attachment solely because its session id was seen in a fresh context", async () => {
            markRrwebContextAsFresh(session);
            const anotherAttachment = { ...session, execute: sandbox.stub().resolves() };

            await cleanupRrweb(anotherAttachment, {});

            assert.calledOnce(anotherAttachment.execute);
        });
    });

    describe("internet explorer", () => {
        let session;

        beforeEach(() => {
            session = {
                capabilities: { browserName: "internet explorer" },
                execute: sandbox.stub(),
            };
        });

        it("should not install rrweb", async () => {
            const events = await installRrwebAndCollectEvents(session, {});

            assert.deepEqual(events, []);
            assert.notCalled(session.execute);
        });

        it("should not clean up rrweb", async () => {
            await cleanupRrweb(session, {});

            assert.notCalled(session.execute);
        });
    });
});
