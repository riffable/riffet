import { createElement, type SVGProps } from 'react';
import Alert02Icon from '@hugeicons/core-free-icons/Alert02Icon';
import AlertCircleIcon from '@hugeicons/core-free-icons/AlertCircleIcon';
import ArrowRight02Icon from '@hugeicons/core-free-icons/ArrowRight02Icon';
import Cancel01Icon from '@hugeicons/core-free-icons/Cancel01Icon';
import CheckmarkCircle02Icon from '@hugeicons/core-free-icons/CheckmarkCircle02Icon';
import ChevronDownIcon from '@hugeicons/core-free-icons/ChevronDownIcon';
import InformationCircleIcon from '@hugeicons/core-free-icons/InformationCircleIcon';
import LoaderCircleIcon from '@hugeicons/core-free-icons/LoaderCircleIcon';
import QrCodeIcon from '@hugeicons/core-free-icons/QrCodeIcon';
import RefreshCwIcon from '@hugeicons/core-free-icons/RefreshCwIcon';
import RotateCcwIcon from '@hugeicons/core-free-icons/RotateCcwIcon';
import Tick02Icon from '@hugeicons/core-free-icons/Tick02Icon';

/**
 * The icon wrappers, and the few glyphs the page needs before the workbench chunk arrives: the
 * sign-in screen, the UI primitives it uses (fields, menus, toasts, dialogs) and the page error boundary.
 * Everything else lives in `icons.tsx`, which re-exports these, so it loads with the workbench.
 * A glyph from there used by one of these early modules pulls that whole file back into the entry.
 */
export type IconProps = SVGProps<SVGSVGElement> & {
  size?: string | number | undefined;
};

/** Hugeicons' `[tag, attrs][]` node list on a 24×24 grid. */
export type IconGlyph = readonly (readonly [string, Readonly<Record<string, string | number>>])[];

function renderGlyph(glyph: IconGlyph, strokeWidth: string | number | undefined) {
  return glyph.map(([tag, attrs], index) => {
    const key = attrs.key ?? index;
    if (strokeWidth === undefined || (attrs.stroke === undefined && attrs.strokeWidth === undefined)) {
      return createElement(tag, { ...attrs, key });
    }
    return createElement(tag, { ...attrs, key, strokeWidth });
  });
}

function makeIcon(glyph: IconGlyph, defaultFill: string) {
  return function Icon({ size, strokeWidth, fill = defaultFill, 'aria-hidden': ariaHidden, ...props }: IconProps) {
    const labelled = Boolean(props['aria-label'] || props['aria-labelledby']);
    const hidden = ariaHidden ?? (labelled ? undefined : true);
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size ?? 24}
        height={size ?? 24}
        viewBox="0 0 24 24"
        fill={fill}
        aria-hidden={hidden}
        {...props}
      >
        {renderGlyph(glyph, strokeWidth)}
      </svg>
    );
  };
}

/**
 * Wraps a Hugeicons glyph with its native 1.5 stroke on a 24×24 viewBox.
 * Call sites size icons with Tailwind (`size-*` / `[&_svg]:size-*`); `strokeWidth` stays overridable.
 */
export function icon(glyph: IconGlyph) {
  return makeIcon(glyph, 'none');
}

/** The same outline, filled in: something is on (saved, starred, fast) or it is a transport control (play, stop). */
export function filled(glyph: IconGlyph) {
  return makeIcon(glyph, 'currentColor');
}

export const IconArrowRight = icon(ArrowRight02Icon);
export const IconCheck = icon(Tick02Icon);
export const IconChevronDown = icon(ChevronDownIcon);
export const IconCircleAlert = icon(AlertCircleIcon);
export const IconCircleCheck = icon(CheckmarkCircle02Icon);
export const IconInfo = icon(InformationCircleIcon);
export const IconLoaderCircle = icon(LoaderCircleIcon);
export const IconRefreshCw = icon(RefreshCwIcon);
export const IconRotateCcw = icon(RotateCcwIcon);
export const IconTriangleAlert = icon(Alert02Icon);
export const IconX = icon(Cancel01Icon);
/** Pairing by QR code; here because the sign-in screen offers it. */
export const IconQrCode = icon(QrCodeIcon);
