/**
 * ASCII Rat - Core Functionality Tests
 *
 * Notes for maintainers:
 * - The app uses top-level `let`/`const` bindings in classic scripts, so
 *   nothing is exposed on `window`; readiness is detected via the rendered
 *   ASCII screen, and tab navigation goes through the app's own functions.
 * - Avoid page.waitForTimeout(); use expect.poll() or locator auto-waiting.
 * - SETTINGS TABS: with a narrow modal, the last tabs (SHARE, ABOUT,
 *   PERFORMANCE) are display:none in the tab bar and only reachable through
 *   the overflow dropdown, whose automated clicks are unreliable. Tests
 *   therefore switch tabs via the app's own `curTab` binding + renderSettings().
 */

const { test, expect } = require('@playwright/test');
const path = require('path');

const BASE_URL = `file://${path.join(__dirname, '..')}/index.html`;

/**
 * Wait until the app has booted and painted its first frame.
 * `url` lets a test navigate to a share link (`index.html?r=<code>`) while
 * reusing the same readiness + first-run-modal handling.
 */
async function waitReady(page, url = BASE_URL) {
  await page.goto(url);
  await page.waitForFunction(() => {
    const pre = document.getElementById('screen');
    return !!pre && pre.textContent.length > 0;
  }, null, { timeout: 15000 });
  // Dismiss the first-run "CREATE YOUR RAT" modal if it is actually open.
  // On repeat visits (setupDone persisted) the overlay is closed with
  // pointer-events: none, but its buttons still report as visible, so a
  // blind click would hang on the hit-target check.
  const overlayShown = await page
    .evaluate(() => document.getElementById('createOverlay').classList.contains('show'))
    .catch(() => false);
  if (overlayShown) await page.locator('#createGo').click();
}

/** Open settings and switch to a tab via the app's own functions. */
async function openSettingsTab(page, tab) {
  // 's' TOGGLES settings; close it first so a second call re-opens instead
  // of silently closing the overlay.
  await page.evaluate(() => closeSettings());
  await page.keyboard.press('s');
  await expect(page.locator('#setOverlay')).toHaveClass(/show/);
  await page.evaluate((t) => { curTab = t; renderSettings(); }, tab);
}

test.beforeEach(async ({ page }) => {
  page.on('pageerror', (err) => { pageErrors.push(String(err)); });
  await waitReady(page);
});

let pageErrors = [];

test.describe('Main page', () => {
  test('renders hint bar with help hint', async ({ page }) => {
    await expect(page.locator('.hint')).toContainText('?');
  });

  test('no console/page errors during idle render', async ({ page }) => {
    await expect.poll(() => pageErrors.length).toBe(0);
  });
});

test.describe('Settings', () => {
  test('STYLE tab shows RAT COMPOSITION + render mode + resolution', async ({ page }) => {
    await openSettingsTab(page, 'STYLE');
    await expect(page.locator('#setPanels')).toContainText('RAT COMPOSITION');
    await expect(page.locator('#setPanels')).toContainText('RENDER RESOLUTION');
    await expect(page.locator('#setPanels button', { hasText: 'POLYGON' }).first()).toBeAttached();
    await expect(page.locator('#setPanels button', { hasText: 'POINTS' }).first()).toBeAttached();
  });

  test('switching to POLYGON mode keeps rendering', async ({ page }) => {
    await openSettingsTab(page, 'STYLE');
    await page.locator('#setPanels button', { hasText: 'POLYGON' }).first().click();
    await expect.poll(() => page.evaluate(() => state.renderMode)).toBe('POLYGON');
    await expect
      .poll(async () => page.evaluate(() => document.getElementById('screen').textContent.length))
      .toBeGreaterThan(0);
    await expect.poll(() => pageErrors.length).toBe(0);
  });

  test('changing resolution reallocates without errors', async ({ page }) => {
    await page.evaluate(() => setResolution(1.5));
    await expect
      .poll(async () => page.evaluate(() => document.getElementById('screen').textContent.length))
      .toBeGreaterThan(0);
    await expect.poll(() => pageErrors.length).toBe(0);
  });

  test('RAT tab has share + ABOUT tab has diagnostics', async ({ page }) => {
    await openSettingsTab(page, 'RAT');
    await expect(
      page.locator('#setPanels button', { hasText: 'SHARE SETUP' })
    ).toBeAttached();
    await openSettingsTab(page, 'ABOUT');
    await expect(page.locator('#setPanels')).toContainText('DIAGNOSTICS');
  });

  // Regression: the Halloween pumpkin-head branch only built the shaded point
  // cloud (pts), never the wireframe mesh (mpts/medges), so in POLYGON mode
  // the rat rendered headless. The pumpkin branch must contribute mesh
  // geometry, and the carved face must actually paint on screen.
  test('halloween pumpkin head renders in POLYGON mode', async ({ page }) => {
    // isOctober is computed at page load; pin the clock to October so the
    // test works in any month. waitReady's goto re-navigates, so the
    // pinned date is in effect when the app scripts load.
    await page.clock.setFixedTime(new Date('2026-10-15T12:00:00'));
    await waitReady(page);

    // Enable Halloween mode the same way the settings toggle does.
    await page.evaluate(() => {
      state.halloween = true;
      applyFestive();
      buildRat(state.rat);
      saveState();
    });

    // The pumpkin branch must contribute wireframe geometry, not just the
    // face loops. Carved-face mesh points exist only in the pumpkin branch,
    // and once halloween is on, the only non-carve mesh beyond the body's
    // front extent (x > headX) is the ridged pumpkin surface + stem - legs,
    // tail and body all stay behind bodyRx < headX.
    await expect
      .poll(() => page.evaluate(() => mpts.filter((p) => p.carve).length))
      .toBeGreaterThan(0);
    await expect
      .poll(() => page.evaluate(() => {
        const hx = 1.55 * state.rat.bodyLen + 0.35 * state.rat.headSize;
        return mpts.filter((p) => p.x > hx && !p.carve).length;
      }))
      .toBeGreaterThan(0);

    // Switch to POLYGON through the settings UI...
    await openSettingsTab(page, 'STYLE');
    await page.locator('#setPanels button', { hasText: 'POLYGON' }).first().click();
    await expect.poll(() => page.evaluate(() => state.renderMode)).toBe('POLYGON');
    // ...then close settings: the main screen only repaints while the
    // settings overlay is closed, so carve spans can never appear on a
    // frozen frame.
    await page.keyboard.press('s');
    await expect(page.locator('#setOverlay')).not.toHaveClass(/show/);

    // Confirm the carved face actually paints with its negative-color
    // span treatment on the live POLYGON-mode screen.
    await expect
      .poll(() => page.evaluate(() => document.querySelectorAll('#screen .carve').length))
      .toBeGreaterThan(0);
    await expect.poll(() => pageErrors.length).toBe(0);
  });
});

test.describe('Christmas (v7)', () => {
  // isDecember is a const computed at page load, exactly like isOctober, so
  // every seasonal test pins the fake clock BEFORE the navigation. The fake
  // clock survives navigation and does not freeze rAF (see
  // .opencode/memory/ascii-rat-testing.md). Christmas mode is on by default.
  const DECEMBER = new Date('2026-12-15T12:00:00');

  test('December load selects the CHRISTMAS palette', async ({ page }) => {
    await page.clock.setFixedTime(DECEMBER);
    await waitReady(page);

    await expect(page.locator('body')).toHaveClass(/christmas/);
    await expect.poll(() => page.evaluate(() => state.palette)).toBe('CHRISTMAS');
    await expect.poll(() => pageErrors.length).toBe(0);
  });

  test('CHRISTMAS MODE toggle round-trips through a reload', async ({ page }) => {
    await page.clock.setFixedTime(DECEMBER);
    await waitReady(page);

    // Toggle off the same way the SEASONAL toggle does, then reload. The
    // fake clock survives navigation, so the boot still runs in December.
    await page.evaluate(() => {
      state.christmas = false;
      applyFestive();
      saveState();
    });
    await page.reload();
    await expect(page.locator('body')).not.toHaveClass(/christmas/);
    expect(await page.evaluate(() => state.palette)).not.toBe('CHRISTMAS');
    // The snow and wind layers answer the same resolver: both must be gone.
    expect(await page.evaluate(() => !!document.getElementById('snowLayer'))).toBe(false);
    expect(await page.evaluate(() => !!document.getElementById('windLayer'))).toBe(false);

    // Toggle back on: December is still pinned, so the reload restores both
    // the body class and the festive palette.
    await page.evaluate(() => {
      state.christmas = true;
      applyFestive();
      saveState();
    });
    await page.reload();
    await expect(page.locator('body')).toHaveClass(/christmas/);
    await expect.poll(() => page.evaluate(() => state.palette)).toBe('CHRISTMAS');
    await expect.poll(() => pageErrors.length).toBe(0);
  });

  // Mirror of the Halloween pumpkin regression: the hat is additive geometry
  // on the normal head and must feed mpts/medges as well as pts, or it
  // vanishes in POLYGON mode. Non-carve hat mesh points are tagged with the
  // part the renderer colours: FUR (brim + pompom) or CAP (cone).
  test('santa hat contributes mesh and paints in both render modes', async ({ page }) => {
    await page.clock.setFixedTime(DECEMBER);
    await waitReady(page);

    // Enable Christmas mode the same way the settings toggle does.
    await page.evaluate(() => {
      state.christmas = true;
      applyFestive();
      buildRat(state.rat);
      saveState();
    });

    await expect
      .poll(() => page.evaluate(() => mpts.filter((p) => p.part === 'FUR' || p.part === 'CAP').length))
      .toBeGreaterThan(0);
    expect(await page.evaluate(() => mpts.filter((p) => p.part === 'FUR').length)).toBeGreaterThan(0);
    expect(await page.evaluate(() => mpts.filter((p) => p.part === 'CAP').length)).toBeGreaterThan(0);

    // POINTS is the default: the hat cells paint with their per-part spans.
    await expect
      .poll(() => page.evaluate(() => document.querySelectorAll('#screen .hatfur').length))
      .toBeGreaterThan(0);
    await expect
      .poll(() => page.evaluate(() => document.querySelectorAll('#screen .hatcap').length))
      .toBeGreaterThan(0);

    // Switch to POLYGON through the settings UI, then close it: the main
    // screen only repaints while the settings overlay is closed.
    await openSettingsTab(page, 'STYLE');
    await page.locator('#setPanels button', { hasText: 'POLYGON' }).first().click();
    await expect.poll(() => page.evaluate(() => state.renderMode)).toBe('POLYGON');
    await page.keyboard.press('s');
    await expect(page.locator('#setOverlay')).not.toHaveClass(/show/);
    // The first frame after closing still holds the frozen POINTS render, so
    // wait two rAF ticks: #screen must be a real POLYGON repaint before the
    // hat-span polls, or they resolve on the stale POINTS frame.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    await expect
      .poll(() => page.evaluate(() => document.querySelectorAll('#screen .hatfur').length))
      .toBeGreaterThan(0);
    await expect
      .poll(() => page.evaluate(() => document.querySelectorAll('#screen .hatcap').length))
      .toBeGreaterThan(0);
    await expect.poll(() => pageErrors.length).toBe(0);
  });

  test('snow layer mounts in December, aria-hidden and inert', async ({ page }) => {
    await page.clock.setFixedTime(DECEMBER);
    await waitReady(page);

    const snow = page.locator('#snowLayer');
    await expect(snow).toHaveCount(1);
    await expect(snow).toHaveAttribute('aria-hidden', 'true');
    // One <span> per flake, density default S2 = 40 (state.snowAmount).
    await expect(snow.locator('.snowflake')).toHaveCount(40);
    expect(await page.evaluate(() => state.snowAmount)).toBe(40);
    expect(await page.evaluate(() =>
      getComputedStyle(document.getElementById('snowLayer')).pointerEvents)).toBe('none');
  });

  test('wind canvas mounts in December, behind the stage and inert', async ({ page }) => {
    await page.clock.setFixedTime(DECEMBER);
    await waitReady(page);

    const wind = page.locator('#windLayer');
    await expect(wind).toHaveCount(1);
    await expect(wind).toHaveAttribute('aria-hidden', 'true');
    const style = await page.evaluate(() => {
      const cs = getComputedStyle(document.getElementById('windLayer'));
      return { pointerEvents: cs.pointerEvents, zIndex: cs.zIndex };
    });
    expect(style.pointerEvents).toBe('none');
    expect(style.zIndex).toBe('-1');
    // A 0x0 backing store would pass the attribute checks but draw nothing.
    const size = await page.evaluate(() => {
      const c = document.getElementById('windLayer');
      return { w: c.width, h: c.height };
    });
    expect(size.w).toBeGreaterThan(0);
    expect(size.h).toBeGreaterThan(0);
  });

  test('v3 share code round-trips the Christmas setup', async ({ page }) => {
    await page.clock.setFixedTime(DECEMBER);
    await waitReady(page);

    const code = await page.evaluate(() => {
      state.christmas = true;
      state.snowEnabled = true;
      state.snowAmount = 27;
      state.snowSpeed = 13;
      applyFestive();
      saveState();
      return window.encodeShareCode();
    });
    expect(code.length).toBe(35);
    expect(await page.evaluate((c) => window.decodeShareCode(c).version, code)).toBe(3);

    // A one-character payload mutation must be rejected by the trailing
    // checksum. The loop only guards against the 1-in-62 chance that a given
    // payload edit re-derives the same checksum character.
    const mutated = await page.evaluate((c) => {
      for (let i = 0; i < c.length - 1; i++) {
        const m = c.slice(0, i) + (c[i] === 'A' ? 'B' : 'A') + c.slice(i + 1);
        if (window.decodeShareCode(m) === null) return m;
      }
      return null;
    }, code);
    expect(mutated).not.toBeNull();

    // Apply the real code through the link path the app itself shares. The
    // clock stays pinned, so the boot that consumes ?r= runs in December.
    await waitReady(page, `${BASE_URL}?r=${code}`);
    await expect(page.locator('body')).toHaveClass(/christmas/);
    await expect(page.locator('#snowLayer .snowflake')).toHaveCount(27);
    expect(await page.evaluate(() => state.snowAmount)).toBe(27);
    await expect.poll(() => pageErrors.length).toBe(0);
  });

  test('December with the mode off mounts no seasonal layers', async ({ page }) => {
    // Seed the save before the app's scripts run: an explicit christmas:false
    // in localStorage is what an off-season visitor would have.
    await page.addInitScript(() => {
      try {
        localStorage.setItem('asciiRat.v6', JSON.stringify({ christmas: false }));
      } catch (e) {}
    });
    await page.clock.setFixedTime(DECEMBER);
    await waitReady(page);

    await expect(page.locator('body')).not.toHaveClass(/christmas/);
    expect(await page.evaluate(() => state.palette)).not.toBe('CHRISTMAS');
    expect(await page.evaluate(() => !!document.getElementById('snowLayer'))).toBe(false);
    expect(await page.evaluate(() => !!document.getElementById('windLayer'))).toBe(false);
    await expect.poll(() => pageErrors.length).toBe(0);
  });

  test('June default mounts no seasonal layers', async ({ page }) => {
    // Default state has christmas:true, but isDecember is false: the calendar
    // gate alone must keep the body class, palette and layers off.
    await page.clock.setFixedTime(new Date('2026-06-15T12:00:00'));
    await waitReady(page);

    await expect(page.locator('body')).not.toHaveClass(/christmas/);
    expect(await page.evaluate(() => state.palette)).not.toBe('CHRISTMAS');
    expect(await page.evaluate(() => !!document.getElementById('snowLayer'))).toBe(false);
    expect(await page.evaluate(() => !!document.getElementById('windLayer'))).toBe(false);
    await expect.poll(() => pageErrors.length).toBe(0);
  });
});

test.describe('Maze game', () => {
  test('opens and shows score', async ({ page }) => {
    await page.keyboard.press('m');
    await expect(page.locator('#gameOverlay')).toHaveClass(/show/);
    await expect(page.locator('#gameFoot')).toContainText('SCORE');
  });
});

test.describe('Mobile viewport', () => {
  // Regression: a @media (max-width: 767px) rule used to force
  // `.overlay { pointer-events: auto }`, so closed (opacity: 0) overlays
  // still covered the screen and swallowed every click.
  test.use({ viewport: { width: 400, height: 800 } });

  test('closed overlays do not block pointer events', async ({ page }) => {
    // No invisible overlay may sit on top of the page.
    const hitAnOverlay = await page.evaluate(() => {
      const el = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
      return !!el && !!el.closest('.overlay');
    });
    expect(hitAnOverlay).toBe(false);

    // A real click must reach the stage.
    await page.locator('#screen').click();

    // Settings must still open and close at this width.
    await page.keyboard.press('s');
    await expect(page.locator('#setOverlay')).toHaveClass(/show/);
    await page.keyboard.press('s');
    await expect(page.locator('#setOverlay')).not.toHaveClass(/show/);

    // And the page is interactive again afterwards.
    await page.locator('#screen').click();
  });
});
