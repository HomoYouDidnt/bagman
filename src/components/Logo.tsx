// Bagman's mark: a briefcase. The app icon and the start page show a hand carrying it (desktop/build/icon.png);
// at the small sizes used here the hand turns to mush, so it's the case alone, with a light edge for dark themes.
export function BagMark({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden className="shrink-0">
      <g fill="none" stroke="#f3f5e6" strokeLinejoin="round">
        <path d="M11.5 11 V7.5 C11.5 6 12.5 5 14 5 H18 C19.5 5 20.5 6 20.5 7.5 V11" strokeWidth="5" />
        <rect x="2" y="10" width="28" height="19" rx="3.5" strokeWidth="3" />
      </g>
      <path d="M11.5 11 V7.5 C11.5 6 12.5 5 14 5 H18 C19.5 5 20.5 6 20.5 7.5 V11" fill="none" stroke="#3d2914" strokeWidth="2.4" />
      <rect x="2" y="10" width="28" height="19" rx="3.5" fill="#a46e3c" stroke="#3d2914" strokeWidth="1.2" />
      <path d="M2 16 H30" stroke="#3d2914" strokeWidth="1.2" />
      <rect x="7" y="14" width="4" height="4" rx="1" fill="#f0c452" />
      <rect x="21" y="14" width="4" height="4" rx="1" fill="#f0c452" />
    </svg>
  );
}

export function Logo() {
  return (
    <span className="flex items-center gap-2 font-semibold text-lg tracking-tight">
      <BagMark size={30} />
      Bagman
    </span>
  );
}
