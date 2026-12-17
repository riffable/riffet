import type { ReactNode } from 'react';

// Refined 24×24 thin-stroke icons shared by the Phone Screen panel and its popovers.
// Stroke geometry stays 1.65 and buttons stay size-7 so the rail/nav visual language is unchanged.

export type IconProps = { className?: string };

export function Svg({ className, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export const IconPower = (p: IconProps) => (
  <Svg {...p}><path d="M12 3v8" /><path d="M6.8 6.4a7.5 7.5 0 1 0 10.4 0" /></Svg>
);
export const IconVolumeUp = (p: IconProps) => (
  <Svg {...p}>
    <path d="M11 5.5 6.5 9H3.5v6h3L11 18.5v-13Z" />
    <path d="M15.2 9.2a4.2 4.2 0 0 1 0 5.6" />
    <path d="M18 6.5a8 8 0 0 1 0 11" />
  </Svg>
);
export const IconVolumeDown = (p: IconProps) => (
  <Svg {...p}>
    <path d="M11 5.5 6.5 9H3.5v6h3L11 18.5v-13Z" />
    <path d="M15.2 9.4a3.8 3.8 0 0 1 0 5.2" />
  </Svg>
);
export const IconRotate = (p: IconProps) => (
  <Svg {...p}><path d="M20 12a8 8 0 1 1-2.34-5.66" /><path d="M20 4v4.5h-4.5" /></Svg>
);
export const IconBell = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6.5 9.5a5.5 5.5 0 0 1 11 0c0 4.5 1.8 6 1.8 6H4.7s1.8-1.5 1.8-6Z" />
    <path d="M10 18.5a2 2 0 0 0 4 0" />
  </Svg>
);
export const IconSave = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 4v10" />
    <path d="M8.2 10.2 12 14l3.8-3.8" />
    <path d="M4.5 16.5v2a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-2" />
  </Svg>
);
export const IconText = (p: IconProps) => (
  <Svg {...p}><path d="M5 6h14" /><path d="M12 6v12.5" /><path d="M8.5 18.5h7" /></Svg>
);
export const IconApps = (p: IconProps) => (
  <Svg {...p}>
    <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
    <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
    <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" />
    <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
  </Svg>
);
export const IconStop = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <rect x="9" y="9" width="6" height="6" rx="1" />
  </Svg>
);
export const IconBack = (p: IconProps) => (
  <Svg {...p}><path d="M15 5.5 8.5 12 15 18.5" /></Svg>
);
export const IconHome = (p: IconProps) => (
  <Svg {...p}><circle cx="12" cy="12" r="6.8" /></Svg>
);
export const IconRecents = (p: IconProps) => (
  <Svg {...p}><rect x="5.5" y="5.5" width="13" height="13" rx="2.4" /></Svg>
);
export const IconSend = (p: IconProps) => (
  <Svg {...p}><path d="M4.5 12h15" /><path d="M13.5 6.5 19.5 12l-6 5.5" /></Svg>
);
export const IconLaunch = (p: IconProps) => (
  <Svg {...p}><path d="M6.5 17.5 17.5 6.5" /><path d="M9 6.5h8.5V15" /></Svg>
);
export const IconSearch = (p: IconProps) => (
  <Svg {...p}><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></Svg>
);

export function IconButton({ label, onClick, disabled, active, danger, type = 'button', children, className = '' }: {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  active?: boolean;
  danger?: boolean;
  type?: 'button' | 'submit';
  children: ReactNode;
  className?: string;
}) {
  const tone = danger
    ? 'text-danger/85 hover:bg-danger-soft hover:text-danger'
    : active
      ? 'bg-hover text-fg'
      : 'text-fg-3 hover:bg-hover hover:text-fg';
  return (
    <button
      type={type}
      title={label}
      aria-label={label}
      aria-pressed={active || undefined}
      onClick={onClick}
      disabled={disabled}
      className={`grid size-7 shrink-0 place-items-center rounded-md outline-none transition-colors focus-visible:ring-2 focus-visible:ring-focus disabled:pointer-events-none disabled:opacity-35 ${tone} ${className}`}
    >
      {children}
    </button>
  );
}
