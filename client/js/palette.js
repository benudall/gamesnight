// Single source of truth for the room color palette. Imported by the room
// core (player colors), main.js, and the drawing games (canvas swatches).
export const PALETTE = [
  '#000000', '#808080', '#ffffff', '#ff0000', '#ff8000', '#ffff00', '#00ff00',
  '#008000', '#00ffff', '#0000ff', '#ff00ff', '#8000ff', '#895129', '#e2b99d',
];

// Player identity colors: the drawing palette minus black/grey/white, which
// vanish or blend into the dark UI. Drawing games keep the full PALETTE.
export const PLAYER_PALETTE = PALETTE.slice(3);

// A player color is either a fixed palette entry or a custom #rrggbb hex that
// stays visible on the dark background (not near-black or near-white).
export function isLegalPlayerColor(color) {
  if (PLAYER_PALETTE.includes(color)) return true;
  if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/.test(color)) return false;
  const channel = (hex) => {
    const v = parseInt(hex, 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(color.slice(1, 3)) + 0.7152 * channel(color.slice(3, 5))
    + 0.0722 * channel(color.slice(5, 7));
  return luminance >= 0.07 && luminance <= 0.93;
}
