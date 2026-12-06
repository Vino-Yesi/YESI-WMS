/**
 * YESI brand marks (v3.2 green/teal) — recreation of the YSi isometric cube
 * logo and the gradient "yesi-WMS" wordmark per the approved reference.
 *
 * The cube is pure inline SVG (no bitmap asset, crisp at any DPI):
 *  - three isometric faces (top / left / right) in the brand lime-green/teal
 *  - the teal slab on the top-right corner
 *  - big italic "Y · S · i" lettering mapped onto the faces via skew transforms
 *  - a blurred green duplicate underneath for the neon glow
 */

export function YesiLogo({ size = 108, glow = true }: { size?: number; glow?: boolean }) {
  const uid = 'yesiCubeG';
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 140 140"
      fill="none"
      role="img"
      aria-label="YESI cube logo"
      style={glow ? { filter: 'drop-shadow(0 0 24px rgba(74,222,128,0.55))' } : undefined}
    >
      <defs>
        <linearGradient id={`${uid}-top`} x1="22" y1="16" x2="118" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#d9f99d" />
          <stop offset="1" stopColor="#65a30d" />
        </linearGradient>
        <linearGradient id={`${uid}-left`} x1="22" y1="40" x2="70" y2="116" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#4ade80" />
          <stop offset="1" stopColor="#15803d" />
        </linearGradient>
        <linearGradient id={`${uid}-right`} x1="118" y1="40" x2="70" y2="116" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#059669" />
          <stop offset="1" stopColor="#064e3b" />
        </linearGradient>
        <linearGradient id={`${uid}-slab`} x1="86" y1="18" x2="126" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#2dd4bf" />
          <stop offset="1" stopColor="#0d9488" />
        </linearGradient>
        <filter id={`${uid}-soft`} x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="3" />
        </filter>
      </defs>

      {/* glow underlay */}
      {glow && (
        <g filter={`url(#${uid}-soft)`} opacity={0.5}>
          <polygon points="70,16 118,40 70,64 22,40" fill="#4ade80" />
          <polygon points="22,40 70,64 70,116 22,92" fill="#22c55e" />
          <polygon points="70,64 118,40 118,92 70,116" fill="#059669" />
        </g>
      )}

      {/* faces */}
      <polygon points="70,16 118,40 70,64 22,40" fill={`url(#${uid}-top)`} />
      <polygon points="22,40 70,64 70,116 22,92" fill={`url(#${uid}-left)`} />
      <polygon points="70,64 118,40 118,92 70,116" fill={`url(#${uid}-right)`} />

      {/* teal slab on the top-right corner (the reference's signature wedge) */}
      <polygon points="84,22 118,39 118,54 84,37" fill={`url(#${uid}-slab)`} />
      <polygon points="84,37 118,54 104,61 84,51" fill="#0f766e" />
      <polygon points="84,22 98,29 84,36 70,29" fill="#99f6e4" opacity={0.9} />

      {/* face edges */}
      <g stroke="rgba(236,253,245,0.35)" strokeWidth="1.2" strokeLinejoin="round" fill="none">
        <polygon points="70,16 118,40 70,64 22,40" />
        <polyline points="22,40 70,64 118,40" opacity={0.5} />
        <polyline points="70,64 70,116" opacity={0.5} />
      </g>

      {/* lettering — big italic Y on the left face, big S+i on the right face */}
      <g style={{ fontFamily: "'Segoe UI', 'Helvetica Neue', Arial, sans-serif", fontWeight: 800, fontStyle: 'italic' }}>
        <text
          x="32"
          y="79"
          fontSize="46"
          fill="#0b2e14"
          opacity={0.95}
          transform="skewY(24)"
        >
          Y
        </text>
        <text
          x="82"
          y="138"
          fontSize="40"
          fill="#ecfdf5"
          opacity={0.97}
          transform="skewY(-24)"
        >
          S
        </text>
        <text
          x="100"
          y="70"
          fontSize="22"
          fill="#ffffff"
          opacity={0.95}
          transform="skewY(-14)"
        >
          i
        </text>
      </g>
    </svg>
  );
}

/** Gradient wordmark — "yesi-WMS" in the reference's lime→teal→steel ramp. */
export function YesiWordmark({ className = '' }: { className?: string }) {
  return (
    <span
      className={`font-extrabold tracking-tight select-none ${className}`}
      style={{
        backgroundImage: 'linear-gradient(92deg, #a3e635 0%, #4ade80 30%, #2dd4bf 58%, #38bdf8 82%, #7c93a8 100%)',
        WebkitBackgroundClip: 'text',
        backgroundClip: 'text',
        color: 'transparent',
        filter: 'drop-shadow(0 0 18px rgba(74,222,128,0.35))',
      }}
    >
      yesi-WMS
    </span>
  );
}
