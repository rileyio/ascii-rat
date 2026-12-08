"use strict";

// ---------- Snow System: Christmas glyph flakes behind the stage ----------
//
// Snow is deliberately NOT a background (BGS) entry and not an extension of the
// leaf system: it is its own fixed DOM layer of monospace glyphs. One <span>
// per flake keeps the ASCII premise and costs no render loop - the fall, sway
// and wind drift are a single CSS animation per flake.
//
// One gate expression lives here and nowhere else: festiveSeason() is the
// shared seasonal resolver in state.js, so the snow, the palette, the body
// class and the rat all agree on what "Christmas" means.
const SNOW_GLYPHS = ["*", "+", "\u00B7", "x", "\u2745"];

function snowAllowed() {
  return festiveSeason() === "CHRISTMAS";
}

// Injected stylesheet, same shape as the leaf system's generated <style>.
function generateSnowCSS() {
  const oldStyle = document.getElementById("snowStyles");
  if (oldStyle) oldStyle.remove();

  const style = document.createElement("style");
  style.id = "snowStyles";
  style.textContent = `
    .snow-layer {
      position: fixed;
      inset: 0;
      pointer-events: none;
      overflow: hidden;
      /* behind the stage and the rest of the UI, like the leaf layer */
      z-index: -1;
    }
    .snowflake {
      position: absolute;
      top: 0;
      left: 0;
      line-height: 1;
      font-family: inherit;
      color: var(--fg-hat-fur, #eef6ff);
      text-shadow: 0 0 6px var(--glow);
      pointer-events: none;
      user-select: none;
      will-change: transform;
      animation-name: snowFall;
      animation-timing-function: linear;
      animation-iteration-count: infinite;
    }
    /* calm fall with a lateral component: the wind pushes each flake a little
       left and right while it drops from above the viewport to below it */
    @keyframes snowFall {
      0%   { transform: translate(0, -14vh); }
      18%  { transform: translate(1.6vw, 16vh); }
      42%  { transform: translate(-1.1vw, 40vh); }
      66%  { transform: translate(1.4vw, 66vh); }
      86%  { transform: translate(-0.7vw, 92vh); }
      100% { transform: translate(0.4vw, 114vh); }
    }
    /* the flakes are decoration: reduced motion hides them outright (the
       global reduced-motion rule would otherwise freeze them mid-screen) */
    @media (prefers-reduced-motion: reduce) {
      .snow-layer { display: none !important; }
    }
  `;
  document.head.appendChild(style);
}

// Create the falling-snow layer. Rebuilt from scratch on every settings change.
function createSnow() {
  const oldContainer = document.getElementById("snowLayer");
  if (oldContainer) oldContainer.remove();

  if (state.snowEnabled === false || !snowAllowed()) return;

  const container = document.createElement("div");
  container.id = "snowLayer";
  container.className = "snow-layer";
  container.setAttribute("aria-hidden", "true");
  document.body.appendChild(container);

  // `undefined` means an older save that predates the field: use S2 defaults.
  // An explicit 0 is honoured and empties the layer.
  const count = Math.max(0, Math.round(state.snowAmount === undefined ? 40 : state.snowAmount));
  const baseDuration = state.snowSpeed === undefined ? 10 : state.snowSpeed;

  for (let i = 0; i < count; i++) {
    const flake = document.createElement("span");
    flake.className = "snowflake";
    flake.setAttribute("aria-hidden", "true");
    flake.textContent = SNOW_GLYPHS[Math.floor(Math.random() * SNOW_GLYPHS.length)];

    // each flake gets its own size, fall time and opacity so the field reads
    // as weather rather than a repeating pattern
    const size = 9 + Math.random() * 6;
    const duration = Math.max(3, baseDuration * (0.75 + Math.random() * 0.5));
    flake.style.left = `${Math.random() * 100}%`;
    flake.style.fontSize = `${size.toFixed(1)}px`;
    flake.style.opacity = (0.35 + Math.random() * 0.45).toFixed(2);
    flake.style.animationDuration = `${duration.toFixed(2)}s`;
    // negative delay: every flake starts mid-fall, so the screen is already
    // populated on the first paint instead of waiting through a stagger
    flake.style.animationDelay = `${(-Math.random() * duration).toFixed(2)}s`;

    container.appendChild(flake);
  }
}

// Apply snow settings: rebuild the layer and its stylesheet live.
function applySnowSettings() {
  if (!snowAllowed()) {
    cleanupSnow();
    return;
  }
  generateSnowCSS();
  createSnow();
}

// Cleanup snow: remove the layer and the injected stylesheet.
function cleanupSnow() {
  const container = document.getElementById("snowLayer");
  if (container) container.remove();
  const style = document.getElementById("snowStyles");
  if (style) style.remove();
}
