import { THEME_ROLES } from '@contracts';
import { PLUGIN_BASE_STYLE, PLUGIN_STYLE_TOKENS, type BridgeTheme } from '@riffet/plugin-web';

/*
 * The server delivers the sandboxed shell. The web host sends the palette and
 * `PLUGIN_BASE_STYLE` at the handshake, then pushes theme changes over the bridge.
 */

/** The embedding policy of the iframe. The server's shell enforces these directives too. */
export function pluginPolicy(network: boolean): string {
  return [
    "default-src 'none'", "script-src 'unsafe-inline' blob:", "style-src 'unsafe-inline'", 'img-src data: blob:', 'font-src data:',
    `connect-src ${network ? 'https:' : "'none'"}`, "base-uri 'none'", "form-action 'none'",
  ].join('; ');
}

/** A colour value that is safe to write into a style rule: the palette's own forms, nothing that could close the rule or the element. */
const SAFE_VALUE = /^[#(),.%\w\s/+-]{1,80}$/;

/** The colour roles of the palette in effect on the app's document element, and the text scale. */
export function readTheme(root: HTMLElement = document.documentElement): BridgeTheme {
  const style = getComputedStyle(root);
  const vars: Record<string, string> = {};
  for (const role of THEME_ROLES) {
    const value = style.getPropertyValue(`--${role}`).trim();
    if (SAFE_VALUE.test(value)) vars[`--${role}`] = value;
  }
  // The reader's text size: the page's text tokens multiply by it (`PLUGIN_BASE_STYLE`).
  const scale = style.getPropertyValue('--text-scale').trim();
  if (SAFE_VALUE.test(scale)) vars['--text-scale'] = scale;
  for (const tier of ['control', 'container', 'card'] as const) {
    const radius = style.getPropertyValue(`--corner-${tier}`).trim();
    if (SAFE_VALUE.test(radius)) vars[`--riffet-radius-${tier}`] = radius;
  }
  return { scheme: root.classList.contains('dark') ? 'dark' : 'light', vars };
}

/** Shared by the web frame and the bundled phone WebView resources. */
export function controlsStyle(css: string): string {
  return `${css}\n${PLUGIN_STYLE_TOKENS}\nhtml:root{--corner-control:var(--riffet-radius-control);--corner-card:var(--riffet-radius-card);--corner-container:var(--riffet-radius-container)}`;
}

export function bootstrapStyle(theme: BridgeTheme, controls?: string): string {
  const vars = Object.entries(theme.vars).filter(([name, value]) => /^--[a-z0-9-]+$/.test(name) && SAFE_VALUE.test(value)).map(([name, value]) => `${name}:${value}`).join(';');
  const base = controls ? controlsStyle(controls) : PLUGIN_BASE_STYLE;
  return `${base}:root{color-scheme:${theme.scheme};${vars}}`;
}

/** Server-served sandboxed shell for isolated web views (avoids inheriting the parent document's `script-src 'self'` via `srcdoc`). */
export function pluginFrameUrl(network: boolean): string {
  return network ? '/plugin-view?network=1' : '/plugin-view';
}
