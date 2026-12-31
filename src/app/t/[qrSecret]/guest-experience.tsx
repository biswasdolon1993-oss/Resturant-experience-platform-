'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiRequest, formatMoney, type GuestOrder, type GuestSession, type MenuResponse } from '../../../lib/api-client.ts';
import { saveGuestSession } from '../../../lib/guest-session.ts';

interface CartLine {
  itemId: string;
  name: string;
  quantity: number;
  customizations: Array<{ groupId: string; optionIds: string[] }>;
  instructions: string;
  estimatedUnitPrice: number;
}

export default function GuestExperience({ qrSecret }: { qrSecret: string }) {
  const [session, setSession] = useState<GuestSession | null>(null);
  const [menu, setMenu] = useState<MenuResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [instructions, setInstructions] = useState<Record<string, string>>({});
  const [cart, setCart] = useState<CartLine[]>([]);
  const [draftOrderId, setDraftOrderId] = useState<string | null>(null);
  const [draftLineCount, setDraftLineCount] = useState(0);
  const [order, setOrder] = useState<GuestOrder | null>(null);
  const [busy, setBusy] = useState(false);
  const [assistanceMessage, setAssistanceMessage] = useState('');
  const [assistanceStatus, setAssistanceStatus] = useState('');

  useEffect(() => {
    let active = true;
    async function initialize() {
      try {
        const result = await apiRequest<GuestSession>('/api/v1/guest/sessions/initialize', {
          method: 'POST', body: { qrSecret },
        });
        if (!active) return;
        saveGuestSession(result);
        setSession(result);
        const response = await apiRequest<MenuResponse>('/api/v1/guest/menu', { guestToken: result.token });
        if (active) setMenu(response);
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : 'This table QR code could not be opened.');
      } finally {
        if (active) setLoading(false);
      }
    }
    void initialize();
    return () => { active = false; };
  }, [qrSecret]);

  const refreshOrder = useCallback(async (orderId: string, guestToken: string) => {
    const result = await apiRequest<GuestOrder>('/api/v1/orders/' + orderId, { guestToken });
    setOrder(result);
  }, []);

  useEffect(() => {
    if (!session) return;
    const timer = window.setInterval(async () => {
      try {
        const renewed = await apiRequest<GuestSession>('/api/v1/guest/sessions/initialize', {
          method: 'POST', body: { qrSecret },
        });
        saveGuestSession(renewed);
        setSession(renewed);
      } catch {
        setError('Your table session could not be renewed. Please scan the table QR code again.');
      }
    }, 4 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [session?.serviceUnitSessionId, qrSecret]);

  useEffect(() => {
    if (!order || order.status !== 'SUBMITTED' || !session) return;
    const timer = window.setInterval(() => {
      void refreshOrder(order.orderId, session.token).catch(() => undefined);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [order?.orderId, order?.status, refreshOrder, session]);

  const cartTotal = useMemo(() => cart.reduce((sum, line) => sum + line.estimatedUnitPrice * line.quantity, 0), [cart]);

  function toggleOption(itemId: string, groupId: string, optionId: string, maximum: number) {
    const key = itemId + ':' + groupId;
    setSelected(current => {
      const existing = current[key] ?? [];
      const next = existing.includes(optionId)
        ? existing.filter(id => id !== optionId)
        : existing.length >= maximum ? [...existing.slice(1), optionId] : [...existing, optionId];
      return { ...current, [key]: next };
    });
  }

  function addToCart(item: MenuResponse['items'][number]) {
    const customizations = item.customizationGroups.map(group => ({
      groupId: group.groupId,
      optionIds: selected[item.itemId + ':' + group.groupId] ?? [],
    })).filter(group => group.optionIds.length > 0);
    for (const group of item.customizationGroups) {
      const count = selected[item.itemId + ':' + group.groupId]?.length ?? 0;
      if (count < group.minSelections || count > group.maxSelections) {
        setError('Choose the required options for ' + item.name + ' — ' + group.name + '.');
        return;
      }
    }
    const adjustment = item.customizationGroups.reduce((sum, group) =>
      sum + group.options.filter(option => (selected[item.itemId + ':' + group.groupId] ?? []).includes(option.optionId))
        .reduce((groupSum, option) => groupSum + option.priceDeltaMinorUnits, 0), 0);
    const quantity = Math.max(1, Math.min(99, quantities[item.itemId] ?? 1));
    setCart(current => [...current, {
      itemId: item.itemId, name: item.name, quantity, customizations,
      instructions: instructions[item.itemId] ?? '',
      estimatedUnitPrice: item.basePriceMinorUnits + adjustment,
    }]);
    setError('');
  }

  async function submitOrder() {
    if (!session || cart.length === 0 || busy) return;
    setBusy(true); setError('');
    try {
      const draftId = draftOrderId ?? (await apiRequest<GuestOrder>('/api/v1/orders', {
        method: 'POST', guestToken: session.token, body: {},
      })).orderId;
      setDraftOrderId(draftId);
      for (let index = draftLineCount; index < cart.length; index += 1) {
        const line = cart[index]!;
        await apiRequest<GuestOrder>('/api/v1/orders/' + draftId + '/lines', {
          method: 'POST', guestToken: session.token,
          body: {
            itemId: line.itemId, quantity: line.quantity,
            customizations: line.customizations, customerInstructions: line.instructions,
          },
        });
        setDraftLineCount(index + 1);
      }
      const submitted = await apiRequest<GuestOrder>('/api/v1/orders/' + draftId + '/submit', {
        method: 'POST', guestToken: session.token,
      });
      setOrder(submitted);
      setCart([]);
      setDraftOrderId(null);
      setDraftLineCount(0);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Order could not be submitted. Your cart has been kept.');
    } finally {
      setBusy(false);
    }
  }

  async function requestAssistance(requestType: 'WAITER' | 'WATER' | 'BILL' | 'GENERAL') {
    if (!session || busy) return;
    setBusy(true); setAssistanceStatus('');
    try {
      await apiRequest('/api/v1/guest/assistance', {
        method: 'POST', guestToken: session.token,
        body: { requestType, customerMessage: assistanceMessage },
      });
      setAssistanceStatus('Your request has been sent to the restaurant team.');
      setAssistanceMessage('');
    } catch (cause) {
      setAssistanceStatus(cause instanceof Error ? cause.message : 'Request could not be sent.');
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <main className="guest-shell"><p className="eyebrow">VYORA · TABLE SERVICE</p><h1>Opening your table</h1><p>Verifying the QR session and loading the current menu…</p></main>;
  if (error && !menu) return <main className="guest-shell"><p className="eyebrow">VYORA · TABLE SERVICE</p><h1>Table unavailable</h1><p role="alert">{error}</p><p>Please ask a team member for assistance.</p></main>;

  return (
    <main className="guest-shell">
      <header className="guest-header"><div><p className="eyebrow gold">VYORA · HOSPITALITY</p><h1>Your table, <em>your way.</em></h1><p>Browse the menu, customize your order and request service.</p></div><span className="guest-table-tag">TABLE SERVICE</span></header>
      {error && <p className="guest-alert" role="alert">{error}</p>}
      <section className="guest-menu-section"><div className="guest-section-heading"><div><p className="eyebrow">THE MENU</p><h2>Explore the kitchen</h2></div><span>{menu?.items.length ?? 0} available items</span></div>
        {menu?.categories.map(category => {
          const items = menu.items.filter(item => item.categoryId === category.categoryId);
          if (!items.length) return null;
          return <section className="guest-category" key={category.categoryId}><h3>{category.name}</h3><div className="guest-item-grid">
            {items.map(item => <article className="guest-item" key={item.itemId}>
              <div className="guest-item-heading"><div><h4>{item.name}</h4><p>{item.description}</p></div><strong>{formatMoney(item.basePriceMinorUnits)}</strong></div>
              {item.customizationGroups.map(group => <fieldset className="guest-options" key={group.groupId}><legend>{group.name}{group.required ? ' · REQUIRED' : ''}</legend>
                {group.options.map(option => <label key={option.optionId}><input type="checkbox" checked={(selected[item.itemId + ':' + group.groupId] ?? []).includes(option.optionId)} onChange={() => toggleOption(item.itemId, group.groupId, option.optionId, group.maxSelections)} /><span>{option.name}</span><small>{option.priceDeltaMinorUnits ? (option.priceDeltaMinorUnits > 0 ? '+' : '') + formatMoney(option.priceDeltaMinorUnits) : 'Included'}</small></label>)}
              </fieldset>)}
              <label className="guest-instructions">Kitchen instructions <input value={instructions[item.itemId] ?? ''} maxLength={1000} onChange={event => setInstructions(current => ({ ...current, [item.itemId]: event.target.value }))} placeholder="Optional request" /></label>
              <div className="guest-item-actions"><label>Qty <input type="number" min={1} max={99} value={quantities[item.itemId] ?? 1} onChange={event => setQuantities(current => ({ ...current, [item.itemId]: Math.max(1, Math.min(99, Number(event.target.value) || 1)) }))} /></label><button type="button" disabled={draftOrderId!==null} onClick={() => addToCart(item)}>Add to order</button></div>
            </article>)}
          </div></section>;
        })}
      </section>
      <aside className="guest-cart"><div className="guest-section-heading"><div><p className="eyebrow">YOUR SELECTION</p><h2>Order review</h2></div><strong>{cart.length} lines</strong></div>
        {cart.length === 0 ? <p className="guest-muted">Your selection is empty. Add an item from the menu to begin.</p> : cart.map((line,index) => <div className="guest-cart-line" key={line.itemId + ':' + index}><span>{line.quantity} × {line.name}</span><strong>{formatMoney(line.estimatedUnitPrice * line.quantity)}</strong><button type="button" disabled={draftOrderId!==null} onClick={() => setCart(current => current.filter((_,i) => i !== index))}>Remove</button></div>)}
        <div className="guest-cart-total"><span>Estimated total</span><strong>{formatMoney(cartTotal)}</strong></div>
        <button className="guest-primary-action" type="button" disabled={!cart.length || busy} onClick={() => void submitOrder()}>{busy ? 'Processing…' : 'Confirm and send order'}</button>
        {draftOrderId&&<p className="guest-muted">Order preparation was interrupted. Retry to safely continue the same draft; avoid changing the cart until it completes.</p>}
        <p className="guest-muted">Final prices and availability are validated by the restaurant system before submission.</p>
      </aside>
      {order && <section className="guest-order-status"><p className="eyebrow gold">ORDER TRACKER</p><h2>Order in progress</h2><p>Reference {order.orderId.slice(0,8).toUpperCase()} · {order.status}</p><div className="guest-order-lines">{order.lines.map(line => <div key={line.lineId}><span>{line.quantity} × {line.item.name}</span><strong>{line.status.replaceAll('_',' ')}</strong></div>)}</div><p className="guest-muted">Status refreshes automatically while this page remains open.</p></section>}
      <section className="guest-assistance"><p className="eyebrow">TABLE CONCIERGE</p><h2>Need something?</h2><div className="guest-assistance-actions"><button type="button" onClick={() => void requestAssistance('WAITER')} disabled={busy}>Call waiter</button><button type="button" onClick={() => void requestAssistance('WATER')} disabled={busy}>Request water</button><button type="button" onClick={() => void requestAssistance('BILL')} disabled={busy}>Request bill</button></div><label>Message (optional)<textarea value={assistanceMessage} maxLength={1000} onChange={event => setAssistanceMessage(event.target.value)} placeholder="Tell the team what you need" /></label>{assistanceStatus && <p role="status">{assistanceStatus}</p>}</section>
      <footer className="guest-footer">VYORA · SERVICE WITHOUT FRICTION</footer>
    </main>
  );
}
