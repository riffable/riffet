// Shared with scripts/gen-brand.ts. The original dark IDs are stored in existing preferences.
// Each row pairs the two mane colours. The monochrome choice matches the head on each tile.
const accents = [
  ['blue',     '#5b8cff', '#3867f0'],
  ['purple',   '#a78bfa', '#8050d6'],
  ['magenta',  '#e879f9', '#c437bb'],
  ['pink',     '#f472b6', '#d93477'],
  ['red',      '#f87171', '#dc3636'],
  ['orange',   '#f5a142', '#d36610'],
  ['yellow',   '#facc15', '#bc8900'],
  ['lime',     '#a3e635', '#70a317'],
  ['green',    '#3fcf8e', '#159957'],
  ['cyan',     '#22d3ee', '#008fa8'],
  ['graphite', '#9aa0a8', '#69717d'],
  ['white',    '#f4f4f2', '#000000'],
] as const;

export const darkIcons = accents.map(([color, accent]) => ({
  id: color, color, accent, tile: '#15171a', front: '#ffffff',
}));

export const lightIcons = accents.map(([color, , accent]) => {
  const mane = color === 'white' ? 'black' : color;
  return { id: `light-${mane}`, color: mane, accent, tile: '#ffffff', front: '#000000' } as const;
});

export const appIconGroups = [lightIcons, darkIcons];
export const appIcons = appIconGroups.flat();
export type AppIcon = (typeof appIcons)[number];
