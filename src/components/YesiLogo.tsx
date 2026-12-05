/**
 * YESI brand marks (v3.1) — recreation of the YSi isometric cube logo and the
 * gradient "Yesi-WMS" wordmark used on the sign-in screen.
 *
 * The cube is pure inline SVG (no bitmap asset, crisp at any DPI):
 *  - three isometric faces (top / left / right) in the brand purples
 *  - the signature orange slab on the top-right corner
 *  - big italic "Y · S · i" lettering mapped onto the faces via skew transforms
 *  - a blurred purple duplicate underneath for the neon glow
 */

export function YesiLogo({ size = 108, glow = true }: { size?: number; glow?: boolean }) {
  const uid = 'yesiCube';
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 140 140"
      fill="none"
      role="img"
      aria-label="YESI cube logo"
      style={glow ? { filter: 'drop-shadow(0 0 22px rgba(139,92,246,0.55))' } : undefined}
    >
      <defs>
        <linearGradient id={`${uid}-top`} x1="22" y1="16" x2="118" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#c4b5fd" />
          <stop offset="1" stopColor="#8b5cf6" />
        </linearGradient>
        <linearGradient id={`${uid}-left`} x1="22" y1="40" x2="70" y2="116" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#8b5cf6" />
          <stop offset="1" stopColor="#6d28d9" />
        </linearGradient>
        <linearGradient id={`${uid}-right`} x1="118" y1="40" x2="70" y2="116" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#5b21b6" />
          <stop offset="1" stopColor="#3b0f86" />
        </linearGradient>
        <linearGradient id={`${uid}-orange`} x1="86" y1="18" x2="126" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#fb923c" />
          <stop offset="1" stopColor="#f97316" />
        </linearGradient>
        <filter id={`${uid}-soft`} x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="3" />
        </filter>
      </defs>

      {/* glow underlay */}
      {glow && (
        <g filter={`url(#${uid}-soft)`} opacity={0.5}>
          <polygon points="70,16 118,40 70,64 22,40" fill="#8b5cf6" />
          <polygon points="22,40 70,64 70,116 22,92" fill="#7c3aed" />
          <polygon points="70,64 118,40 118,92 70,116" fill="#6d28d9" />
        </g>
      )}

      {/* faces */}
      <polygon points="70,16 118,40 70,64 22,40" fill={`url(#${uid}-top)`} />
      <polygon points="22,40 70,64 70,116 22,92" fill={`url(#${uid}-left)`} />
      <polygon points="70,64 118,40 118,92 70,116" fill={`url(#${uid}-right)`} />

      {/* orange slab on the top-right corner (the reference's signature wedge) */}
      <polygon points="84,22 118,39 118,54 84,37" fill={`url(#${uid}-orange)`} />
      <polygon points="84,37 118,54 104,61 84,51" fill="#ea580c" />
      <polygon points="84,22 98,29 84,36 70,29" fill="#fdba74" opacity={0.9} />

      {/* face edges */}
      <g stroke="rgba(255,255,255,0.35)" strokeWidth="1.2" strokeLinejoin="round" fill="none">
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
          fill="#2a1660"
          opacity={0.95}
          transform="skewY(24)"
        >
          Y
        </text>
        <text
          x="82"
          y="138"
          fontSize="40"
          fill="#f3e8ff"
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

/** Gradient wordmark — "Yesi-WMS" in the reference's purple→blue neon. */
export function YesiWordmark({ className = '' }: { className?: string }) {
  return (
    <span
      className={`font-extrabold tracking-tight bg-clip-text text-transparent select-none ${className}`}
      style={{
        backgroundImage: 'linear-gradient(92deg, #8b5cf6 0%, #7c3aed 35%, #3b82f6 75%, #38bdf8 100%)',
        filter: 'drop-shadow(0 0 18px rgba(124,58,237,0.45))',
      }}
    >
      Yesi-WMS
    </span>
  );
}
