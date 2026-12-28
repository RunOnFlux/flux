// upgrades-from: release
// weight: heavy
/*
 * The standby of a g: app runs the release, whose answer does not say what it could start.
 * The primary, on this tree, has no container and cannot rebuild it: it stays the primary,
 * and stands down once the standby is upgraded, which then runs the app with every file.
 */
import { fileURLToPath } from 'node:url';
import { describe, it, before } from 'mocha';
import { expect } from 'chai';
import { closeRegistryApart } from '../framework/registry-helper.js';
import { resetFdm } from '../framework/fdm-control.js';
import { upgradeBase } from '../framework/upgrade-base.js';
import {
  bootUnbuiltPrimaryFleet, createUnbuiltPrimaryFleet, placeUnbuiltPrimaryApp, FIRST, SECOND,
} from '../framework/unbuilt-primary.js';
import { dumpLogsOnFailure } from '../framework/log-on-failure.js';
import { afterTeardown } from '../framework/teardown-hook.js';

const { tag: BASE_TAG } = upgradeBase(fileURLToPath(import.meta.url));

describe('a g: primary that cannot rebuild its container, beside a standby on the release', function () {
  let env;
  dumpLogsOnFailure(() => env);
  let app;
  let mark;

  before(async function () {
    this.timeout(1200000);
    env = await createUnbuiltPrimaryFleet({ hookCtx: this, env: { nodeImageTags: { [SECOND]: BASE_TAG } } });
    await bootUnbuiltPrimaryFleet(env);
    app = await placeUnbuiltPrimaryApp(env, `e2emixed${Date.now()}`, ['game']);
    mark = env.clients[FIRST].getLastEventId();
  });

  afterTeardown(async function () {
    await resetFdm().catch(() => {});
    await env?.teardown();
  });

  it('stays the primary while the standby does not say what it could start', async function () {
    this.timeout(420000);
    await closeRegistryApart(env.clients[FIRST].container, 'REJECT');
    await app.loseContainer(FIRST, 'game');
    await app.waitForStayed(FIRST, mark);
  });

  it('stands down once the standby is upgraded, which runs the app', async function () {
    this.timeout(900000);
    await env.upgradeNode(SECOND, { tag: env.nodeImageTag(FIRST) });
    await app.waitForRunsAll(SECOND, 420000);
    expect(app.stoodDown(FIRST, mark)).to.have.lengthOf(1);
    expect(await app.read(SECOND, 'game', 'game.txt')).to.equal('game');
  });
});
