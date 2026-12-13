/**
 * Gateway traffic-light (v1.6) — one dot per marketplace showing its circuit
 * breaker state in the top bar. Operators see WHY pulls are paused without
 * opening a console: green = healthy, amber = half-open (probing), red = open.
 * Purely a posture read (5 s poll) — no secrets, no requests of its own.
 */
import { useEffect, useState } from 'react';
import { marketplaceBreakerPosture, type MarketplaceBreakerStatus } from '@/lib/marketplace/httpClient';

const DOT: Record<string, string> = {
  closed: 'bg-accent-green',
  half_open: 'bg-accent-yellow animate-pulse',
  open: 'bg-accent-red',
};

const LABEL: Record<string, string> = {
  closed: 'healthy',
  half_open: 'probing',
  open: 'paused',
};

export default function GatewayLights() {
  const [posture, setPosture] = useState<MarketplaceBreakerStatus[]>(() => marketplaceBreakerPosture());

  useEffect(() => {
    const t = setInterval(() => setPosture(marketplaceBreakerPosture()), 5_000);
    return () => clearInterval(t);
  }, []);

  return (
    <div
      className="flex items-center gap-1"
      title={posture
        .map((p) => `${p.marketplace}: ${LABEL[p.state] ?? p.state} (${p.failures} fail${p.failures === 1 ? '' : 's'})`)
        .join(' · ')}
      aria-label="Marketplace gateway circuit breakers"
    >
      {posture.map((p) => (
        <span
          key={p.marketplace}
          className={`w-[6px] h-[6px] rounded-full ${DOT[p.state] ?? 'bg-white/30'}`}
        />
      ))}
    </div>
  );
}
