'use client';

import { useEffect, useState } from 'react';

type Section = 'FLOOR' | 'STATS' | 'VAULT' | 'ORDERS' | 'AI CORE';

const navigation: { id: Section; subtitle: string; icon: string }[] = [
  { id: 'FLOOR', subtitle: 'Live service map', icon: '⌗' },
  { id: 'STATS', subtitle: 'Performance', icon: '▥' },
  { id: 'VAULT', subtitle: 'Profit protection', icon: '◇' },
  { id: 'ORDERS', subtitle: 'Order flow', icon: '≋' },
  { id: 'AI CORE', subtitle: 'Operations insight', icon: '✳' },
];

const units = [
  { name: 'Table 01', zone: 'Main hall', statusCode: 'FOOD_SERVED', state: 'Food served', tone: 'success', detail: 'Food has been marked served', session: 'No active guest session', order: 'ORD-2046 · Food served', assistance: 'No open assistance request' },
  { name: 'Table 02', zone: 'Main hall', statusCode: 'ORDER_PENDING_SERVICE', state: 'Order pending service', tone: 'warning', detail: 'Order awaiting service', session: 'Guest session active · illustrative', order: 'ORD-2048 · Preparing in kitchen', assistance: 'No open assistance request' },
  { name: 'Table 03', zone: 'Window', statusCode: 'ASSISTANCE', state: 'Assistance required', tone: 'danger', detail: 'Guest requested help', session: 'Guest session active · illustrative', order: 'No active order confirmed', assistance: 'Help request awaiting staff response · illustrative' },
  { name: 'Table 04', zone: 'Window', statusCode: 'NO_ACTIVE_SESSION', state: 'No active session', tone: 'idle', detail: 'No guest session verified', session: 'No active guest session verified', order: 'No order recorded', assistance: 'No open assistance request' },
  { name: 'Table 05', zone: 'Terrace', statusCode: 'SESSION_NO_ORDER', state: 'Session active · no order', tone: 'idle-session', detail: 'Guest session active; no order submitted', session: 'Guest session active · illustrative', order: 'No order submitted', assistance: 'No open assistance request' },
  { name: 'Table 06', zone: 'Terrace', statusCode: 'ORDER_PENDING_SERVICE', state: 'Order pending service', tone: 'warning', detail: 'Order awaiting service', session: 'Guest session active · illustrative', order: 'ORD-2047 · Preparing in kitchen', assistance: 'No open assistance request' },
];

const orders = [
  { id: 'ORD-2048', table: 'Table 02', items: '2 items · Paneer Tikka, Naan', age: '08 min', state: 'Preparing', tone: 'warning' },
  { id: 'ORD-2047', table: 'Table 06', items: '3 items · Dal Makhani, Rice, Roti', age: '12 min', state: 'Preparing', tone: 'warning' },
  { id: 'ORD-2046', table: 'Table 01', items: '1 item · Masala Chai', age: 'Completed', state: 'Served', tone: 'success' },
];

function Metric({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <article className="metric-card">
      <p className="eyebrow">{label}</p>
      <p className="metric-value">{value}</p>
      <p className="metric-note">{note}</p>
    </article>
  );
}

function Status({ tone, children }: { tone: string; children: string }) {
  return <span className={`status-pill status-${tone}`}><i />{children}</span>;
}

export default function HomePage() {
  const [active, setActive] = useState<Section>('FLOOR');
  const [period, setPeriod] = useState('DAY');
  const [selectedUnit, setSelectedUnit] = useState<(typeof units)[number] | null>(null);

  useEffect(() => {
    if (!selectedUnit) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelectedUnit(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedUnit]);

  return (
    <div className="control-room-layout">
      <aside className="command-rail" aria-label="Primary command navigation">
        <a className="rail-brand" href="#" aria-label="Restaurant Intelligence home">
          <span className="brand-mark" aria-hidden="true">R</span>
          <span><strong>RI</strong><small>CONTROL</small></span>
        </a>
        <p className="rail-caption">COMMAND</p>
        <nav className="rail-navigation" aria-label="Manager workspaces">
          {navigation.map(item => (
            <button key={item.id} className={active === item.id ? 'rail-link rail-link-active' : 'rail-link'} onClick={() => setActive(item.id)} aria-current={active === item.id ? 'page' : undefined}>
              <span className="rail-link-icon">{item.icon}</span>
              <span><b>{item.id}</b><small>{item.subtitle}</small></span>
              {active === item.id && <i className="rail-active-mark" />}
            </button>
          ))}
        </nav>
        <div className="rail-bottom"><span className="rail-status-dot" /><span>WORKSPACE PREVIEW</span></div>
      </aside>
      <main className="command-shell">
      <header className="topbar">
        <a className="brand-lockup" href="#" aria-label="Restaurant Intelligence home">
          <span className="brand-mark" aria-hidden="true">R</span>
          <span><strong>RESTAURANT</strong><small>INTELLIGENCE SYSTEM</small></span>
        </a>
        <div className="topbar-right">
          <span className="environment-tag"><i /> DEMO WORKSPACE</span>
          <div className="profile-chip"><span className="profile-avatar">M</span><span><b>Manager</b><small>Demo outlet</small></span></div>
        </div>
      </header>

      <section className="welcome-row">
        <div>
          <p className="eyebrow gold">OPERATIONS OVERVIEW <span className="eyebrow-line" /></p>
          <h1>Command <em>Center</em></h1>
          <p className="welcome-copy">A clear view of service, people and performance.</p>
        </div>
        <div className="date-card"><span className="live-dot" /> <span>LOCAL DEMO VIEW</span><b>Live data not connected</b></div>
      </section>

      <section className="metric-grid" aria-label="Demo operational metrics">
        <Metric label="ORDERS TODAY" value="—" note="Waiting for live connection" />
        <Metric label="ACTIVE SERVICE UNITS" value="—" note="Occupancy not yet verified" />
        <Metric label="KITCHEN IN PROGRESS" value="—" note="No live kitchen feed" />
        <Metric label="ASSISTANCE REQUESTS" value="—" note="No live assistance feed" />
      </section>

      <section className="workspace-panel" id="workspace" aria-live="polite">
        <div className="panel-heading">
          <div><p className="eyebrow">WORKSPACE</p><h2>{active === 'AI CORE' ? 'Operations intelligence' : active === 'VAULT' ? 'Revenue protection' : active === 'STATS' ? 'Performance overview' : active === 'ORDERS' ? 'Order operations' : 'Service floor'}</h2></div>
          <span className="demo-stamp">ILLUSTRATIVE PREVIEW</span>
        </div>

        <div key={active} className="animate-workspace-reveal">
        {active === 'FLOOR' && (
          <div className="floor-content">
            <div className="floor-summary"><div><b>Service unit map</b><span>Illustrative states · Not connected to physical occupancy</span></div><div className="legend" aria-label="Service unit status legend"><span><i className="dot-success" />Food served</span><span><i className="dot-warning" />Order pending service</span><span><i className="dot-danger" />Assistance</span><span><i className="dot-idle" />Session, no order</span><span><i className="dot-idle dot-idle-empty" />No active session</span></div></div>
            <div className="floor-plan-grid" aria-label="Illustrative restaurant floor plan">
              {['Main hall', 'Window', 'Terrace'].map((zone, zoneIndex) => (
                <section className={`floor-zone floor-zone-${zoneIndex + 1}`} key={zone}>
                  <div className="floor-zone-heading"><span className="zone-marker" /><div><b>{zone}</b><small>{zoneIndex === 0 ? 'CENTRAL SERVICE' : zoneIndex === 1 ? 'WINDOW SEATING' : 'OPEN AIR SEATING'}</small></div></div>
                  <div className="zone-unit-grid">
                    {units.filter(unit => unit.zone === zone).map(unit => {
                      const index = units.indexOf(unit);
                      return (
                        <button type="button" className={`unit-card unit-card-selectable ${unit.tone === 'danger' ? 'unit-card-assistance' : ''} ${selectedUnit?.name === unit.name ? 'unit-card-selected' : ''}`} key={unit.name} onClick={() => setSelectedUnit(unit)} aria-pressed={selectedUnit?.name === unit.name} aria-label={`Open ${unit.name} details. Demo state: ${unit.state}.`}>
                          <div className="unit-top"><span className="unit-tag"><span>UNIT {String(index + 1).padStart(2, '0')}</span><small>TABLE</small></span><span className="unit-demo-tag">DEMO</span></div>
                          <Status tone={unit.tone}>{unit.state}</Status>
                          <h3>{unit.name}</h3><div className="unit-foot">{unit.detail}</div>
                          <span className="unit-open-hint">OPEN DETAILS <span aria-hidden="true">↗</span></span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
            {selectedUnit && (
              <div className="detail-drawer-layer">
                <button className="detail-drawer-scrim" type="button" aria-label="Close service unit details" onClick={() => setSelectedUnit(null)} />
                <aside className="service-unit-drawer" role="dialog" aria-modal="true" aria-labelledby="unit-drawer-title">
                  <div className="drawer-grabber" />
                  <div className="drawer-heading"><div><p className="eyebrow gold">SERVICE UNIT DETAIL</p><h3 id="unit-drawer-title">{selectedUnit.name}</h3><span>{selectedUnit.zone} · UNIT {String(units.indexOf(selectedUnit) + 1).padStart(2, '0')}</span></div><button type="button" className="drawer-close" onClick={() => setSelectedUnit(null)} aria-label="Close details">×</button></div>
                  <div className="drawer-status-row"><span className="eyebrow">CURRENT STATE</span><Status tone={selectedUnit.tone}>{selectedUnit.state}</Status></div>
                  <div className="drawer-facts">
                    <section><p className="eyebrow">GUEST SESSION</p><strong>{selectedUnit.session}</strong></section>
                    <section><p className="eyebrow">ORDER STATUS</p><strong>{selectedUnit.order}</strong></section>
                    <section><p className="eyebrow">ASSISTANCE</p><strong>{selectedUnit.assistance}</strong></section>
                  </div>
                  <p className="drawer-disclaimer">Illustrative preview only. These details are sample states, not live restaurant records or verified physical occupancy.</p>
                </aside>
              </div>
            )}
          </div>
        )}

        {active === 'STATS' && (
          <div className="section-content">
            <div className="period-switch" role="group" aria-label="Reporting period">{['DAY','MONTH','YEAR'].map(item => <button key={item} className={period === item ? 'period-active' : ''} onClick={() => setPeriod(item)}>{item}</button>)}</div>
            <div className="empty-state"><span className="empty-icon">▥</span><h3>{period} performance awaits verified data</h3><p>Revenue, order volume, turnover and upsell attribution will appear here when connected to trusted operational records.</p></div>
          </div>
        )}

        {active === 'VAULT' && (
          <div className="section-content vault-grid">{[['FOOD & INGREDIENT COST','Not connected'],['NET PROFIT MARGIN','Not calculated'],['DISCOUNT / VOID LEAKAGE','Not available'],['NET CASH FLOW','Not available']].map(([label,value]) => <article className="vault-card" key={label}><p className="eyebrow">{label}</p><strong>{value}</strong><span>Requires verified financial records</span></article>)}</div>
        )}

        {active === 'ORDERS' && (
          <div className="section-content">
            <div className="order-cards">{orders.map(order => <article className="order-card" key={order.id}><div className="order-card-top"><b>{order.id}</b><Status tone={order.tone}>{order.state}</Status></div><p>{order.table}</p><strong>{order.items}</strong><span className="tabular-nums order-age">{order.age}</span></article>)}</div>
            <table className="order-table"><thead><tr><th>ORDER</th><th>SERVICE UNIT</th><th>ITEM SUMMARY</th><th>AGE</th><th>STATUS</th></tr></thead><tbody>{orders.map(order => <tr key={order.id}><td>{order.id}</td><td>{order.table}</td><td>{order.items}</td><td className="tabular-nums">{order.age}</td><td><Status tone={order.tone}>{order.state}</Status></td></tr>)}</tbody></table>
            <p className="data-note">Illustrative sample orders. No guest or kitchen actions are connected in this preview.</p>
          </div>
        )}

        {active === 'AI CORE' && (
          <div className="section-content ai-preview"><div className="ai-orb">✳</div><div><p className="eyebrow gold">ADVISORY LAYER · PREVIEW</p><h3>Your operations co-pilot starts with trusted data.</h3><p>When operational feeds are connected, this space can surface bottlenecks, service risks and margin opportunities. Recommendations remain advisory; staff retain control of decisions.</p><span className="coming-tag">AWAITING OPERATIONAL CONNECTION</span></div></div>
        )}
        </div>
      </section>

      <nav className="action-dock" aria-label="Manager workspace navigation">
        {navigation.map(item => <button key={item.id} className={active === item.id ? 'dock-item dock-active transition-all duration-200 ease-out active:scale-[0.95] active:bg-[#E5B96F]/10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#E5B96F]/50' : 'dock-item transition-all duration-200 ease-out active:scale-[0.95] active:bg-[#E5B96F]/10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#E5B96F]/50'} onClick={() => { setActive(item.id); if (window.matchMedia('(max-width: 600px)').matches) document.getElementById('workspace')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }} aria-current={active === item.id ? 'page' : undefined}><span className="dock-icon">{item.icon}</span><span className="dock-label">{item.id}</span><span className="dock-subtitle">{item.subtitle}</span></button>)}
      </nav>
      <footer className="page-footer"><span>HOSPITALITY OPERATIONS PLATFORM</span><span>FOUNDATION PREVIEW <i /> LIVE SERVICES NOT YET CONNECTED</span></footer>
      </main>
    </div>
  );
}
