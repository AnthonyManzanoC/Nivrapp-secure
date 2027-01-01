// Run in isolated CI against the standard app bundle, not the design-preview entry.
// CI=true node tools/check-mobile-design.cjs nivra-app/dist/nivra-app/browser artifacts/settings --settings
const assert = require('node:assert/strict');

// As in auth-accounts.integration.spec.ts, the profile and session exist solely for this test.
const createdAt = '2026-10-26T00:00:00Z';
const privacySettings = { readReceipts: true, allowScreenshots: true, allowForwarding: true, profilePhotoVisibility: 'contacts' };
const user = { id: 'preview-owner', alias: 'alex', displayName: 'Alex Martínez', privacySettings, createdAt };
const device = { id: 'preview-device', userId: user.id, isTrusted: true, createdAt, name: 'Chrome' };
const session = {
  user, device,
  tokens: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', accessTokenExpiresAt: new Date(Date.now() + 3600000).toISOString() },
};

const responses = new Map([
  ['/me', user], ['/devices', [device]], ['/privacy', privacySettings],
  ['/monetization/entitlements', { planCode: 'free', maxLinkedDevices: 3, maxGroupParticipants: 100 }],
  ['/account/app-lock', { userId: user.id, revision: 0, enabled: false, pinEnvelope: null, updatedAt: createdAt }],
  ['/account/appearance', { revision: 3, icon: 'ivory' }],
  ['/contacts/blocks', []], ['/devices/history-transfer/pending', []],
  ['/auth/recovery/email', { email: null, verified: false }],
  ['/client/compatibility', { minimumCallProtocol: 1 }],
]);

exports.mockRequest = async (call, base, {requestId, request}) => {
  const path = new URL(request.url).pathname;
  const preflight = request.method === 'OPTIONS';
  if (!preflight && (request.method !== 'GET' || !responses.has(path))) {
    return call('Fetch.failRequest', {requestId, errorReason:'BlockedByClient'});
  }
  return call('Fetch.fulfillRequest', {
    requestId, responseCode: 200,
    responseHeaders: [
      {name:'Content-Type', value:'application/json'},
      {name:'Access-Control-Allow-Origin', value:base},
      {name:'Access-Control-Allow-Methods', value:'GET, OPTIONS'},
      {name:'Access-Control-Allow-Headers', value:request.headers['Access-Control-Request-Headers'] || 'authorization, content-type'},
    ],
    body: Buffer.from(JSON.stringify(preflight ? {} : responses.get(path))).toString('base64'),
  });
};

exports.check = async ({call, base, viewport, evaluate, waitFor, capture, tap, errors}) => {
  // Feed a synthetic first session to the app's normal local restore path in a fresh browser profile.
  const {identifier} = await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `if (location.origin === ${JSON.stringify(base)}) localStorage.setItem('nivra.auth', ${JSON.stringify(JSON.stringify(session))})`,
  });
  const home = `!location.hash && document.querySelector('.settings-home app-account-navigation')?.getClientRects().length
    && document.querySelector('.settings-profile')?.textContent.includes('${user.displayName}')
    && !document.querySelector('.settings-detail, .account-section, .daily-launch')`;
  const detail = id => `!document.querySelector('.daily-launch') && location.hash === '#${id}' && document.querySelector('.settings-detail-header .settings-back')?.getClientRects().length
    && !document.querySelector('.settings-home')?.getClientRects().length
    && document.querySelectorAll('.settings-detail > section').length === 1
    && document.querySelector('.settings-detail > section#${id}')?.getClientRects().length`;
  const fits = async selector => assert(await evaluate(`(() => {
    const surface = document.querySelector('${selector}');
    return surface.scrollWidth <= surface.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth;
  })()`), selector + ' fits the viewport');

  for (const [width, height, mobile] of [[390, 844, true], [1440, 900, false]]) {
    await viewport(width, height, mobile);
    for (const theme of ['light', 'dark']) {
      const name = 'settings-' + width + '-' + theme;
      await call('Emulation.setEmulatedMedia', { features: [{ name:'prefers-color-scheme', value:theme }] });
      await call('Page.navigate', { url:base+'/app/account?check='+name });
      await waitFor(`location.search === '?check=${name}' && ${home}`);
      if (width === 390 && theme === 'light') await call('Page.removeScriptToEvaluateOnNewDocument', {identifier});
      await waitFor(`document.documentElement.style.colorScheme === '${theme}'`);
      if (!mobile) {
        await waitFor(`document.querySelector('.rail-logo[src$="launcher-ivory.svg"]')?.naturalWidth > 0
          && document.querySelector('link[rel~="icon"]')?.href.endsWith('/launcher-ivory.png?v=3')`);
        if (theme === 'light') {
          for (const expanded of [false, true, false]) {
            if (await evaluate("document.querySelector('.rail-toggle').ariaExpanded") !== String(expanded)) {
              await evaluate("document.querySelector('.rail-toggle').click()");
            }
            await waitFor(`document.querySelector('.rail-toggle')?.ariaExpanded === '${expanded}'
              && getComputedStyle(document.querySelector('.rail')).backgroundColor === 'rgb(255, 255, 255)'
              && (document.querySelector('.rail').offsetWidth > 120) === ${expanded}`);
            if (expanded) await capture(name + '-expanded');
          }
        }
      }
      await capture(name + '-home');
      await fits('.settings-home');

      await tap('app-account-navigation [data-section="account-privacy"]');
      await waitFor(detail('account-privacy') + " && !!document.querySelector('#account-privacy select')");
      await capture(name + '-privacy');
      await fits('.settings-detail');
      await tap('.settings-detail-header .settings-back');
      await waitFor(home);

      await tap('.settings-profile');
      await waitFor(detail('account-profile') + " && !!document.querySelector('#account-profile .profile-hero')");
      await capture(name + '-profile');
      assert.equal(await evaluate("document.querySelector('.profile-photo-visibility select')?.value"),
        privacySettings.profilePhotoVisibility, 'the photo selector shows the saved visibility when the profile opens');
      await fits('.settings-detail');
      await evaluate('history.back()');
      await waitFor(home);
    }
  }
  const sections = await evaluate(`Array.from(document.querySelectorAll('.settings-home [data-section]'), el => el.dataset.section)`);
  assert(sections.includes('account-switch') && sections.includes('account-language'), 'accounts and language are in the menu');
  for (const id of sections) {
    await evaluate(`document.querySelector('.settings-home [data-section="${id}"]').click()`);
    await waitFor(detail(id));
    await evaluate("document.querySelector('.settings-back').click()");
    await waitFor(home);
  }

  await call('Page.navigate', { url:base+'/app/account#account-link' });
  await waitFor(detail('account-link'));
  await tap('.settings-detail-header .settings-back');
  await waitFor(home);
  assert.deepEqual(errors, [], 'settings should not throw runtime errors');
  console.log('PASS isolated settings menu, individual sections, back and deep links on mobile and desktop in light and dark.');
};
