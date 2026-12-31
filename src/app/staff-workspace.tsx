'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { API_BASE_URL, apiRequest, initializeStaffCsrf, type StaffContext } from '../lib/api-client';

interface OutletChoice { tenantId: string; outletId: string; tenantName: string; outletName: string; role: string }
interface WaiterTask { taskId: string; serviceUnitId: string; sourceId: string; taskType: string; status: string; createdAt: string }
interface AssistanceRequest { requestId: string; serviceUnitId: string; requestType: string; customerMessage: string; status: string; createdAt: string }
interface ReadyOrder { orderId:string; serviceUnitId:string; lines:Array<{lineId:string;quantity:number;itemName:string;customerInstructions:string;customizations:Array<{groupName:string;options:string[]}>}> }
interface KitchenTicket { ticketId: string; orderId: string; stationId: string; status: string; queuedAt: string; items: Array<{ticketItemId:string;lineId:string;quantity:number;customerInstructions:string;itemSnapshot:unknown}> }
interface FloorMap { capturedAt: string; tables: Array<{position: {serviceUnitId:string;displayName?:string};displayStatus:string;activeGuestSession:boolean;lineCounts:Record<string,number>;assistance:Array<{requestId:string;requestType:string;status:string}>}> }
interface Dashboard { capturedAt:string;floor:{activeGuestSessions:number;configuredTables:number};orders:{submittedOrders:number;submittedLines:number;preparingLines:number;readyLines:number;servedLines:number};assistance:{open:number;acknowledged:number};waiterTasks:{open:number;confirmed:number} }

export default function StaffWorkspace() {
  const [identifier,setIdentifier]=useState('');
  const [password,setPassword]=useState('');
  const [outlets,setOutlets]=useState<OutletChoice[]>([]);
  const [outletId,setOutletId]=useState('');
  const [context,setContext]=useState<StaffContext|null>(null);
  const [tasks,setTasks]=useState<WaiterTask[]>([]);
  const [readyOrders,setReadyOrders]=useState<ReadyOrder[]>([]);
  const [assistance,setAssistance]=useState<AssistanceRequest[]>([]);
  const [tickets,setTickets]=useState<KitchenTicket[]>([]);
  const [floor,setFloor]=useState<FloorMap|null>(null);
  const [dashboard,setDashboard]=useState<Dashboard|null>(null);
  const [error,setError]=useState('');
  const [loading,setLoading]=useState(false);
  const [notice,setNotice]=useState('');

  const loadOutlets=useCallback(async()=>{
    await initializeStaffCsrf();
    const result=await apiRequest<{outlets:OutletChoice[]}>('/api/v1/staff/outlets',{staff:true});
    setOutlets(result.outlets);
    const saved=typeof sessionStorage!=='undefined'?sessionStorage.getItem('vyora.staff.outlet'):null;
    if(saved&&result.outlets.some(item=>item.outletId===saved)) setOutletId(saved);
  },[]);

  const selectOutlet=useCallback(async(id:string)=>{
    setOutletId(id);
    setContext(null);
    setError('');
    sessionStorage.setItem('vyora.staff.outlet',id);
    try{
      const value=await apiRequest<StaffContext>('/api/v1/staff/context',{staff:true,headers:{'X-Outlet-Id':id}});
      setContext(value);
    }catch(cause){setError(cause instanceof Error?cause.message:'Could not open this outlet.');}
  },[]);

  useEffect(()=>{
    const params=new URLSearchParams(window.location.search);
    const status=params.get('oauth');
    const provider=params.get('provider');
    if(status){
      const providerLabel=provider==='google'?'Google':provider==='apple'?'Apple':'social';
      if(status==='success'){
        setNotice(providerLabel+' sign-in successful. Select your outlet to continue.');
        setError('');
      }else if(status==='linked'){
        setNotice(providerLabel+' account linked. You can now use it to sign in.');
        setError('');
      }else if(status==='not-linked'){
        setError('This '+providerLabel+' account is not linked to an existing Vyora staff account. Use your staff password and link it from your authenticated account.');
        setNotice('');
      }else if(status==='unavailable'){
        setError(providerLabel+' sign-in is not configured by the Vyora administrator yet.');
        setNotice('');
      }else{
        setError(providerLabel+' sign-in could not be completed. Please try again or use your staff password.');
        setNotice('');
      }
      params.delete('oauth');
      params.delete('provider');
      const query=params.toString();
      window.history.replaceState({},'',window.location.pathname+(query?'?'+query:'')+window.location.hash);
    }
  },[]);

  useEffect(()=>{
    let active=true;
    void loadOutlets().then(async()=>{
      if(!active)return;
      const saved=sessionStorage.getItem('vyora.staff.outlet');
      if(saved) await selectOutlet(saved);
    }).catch(()=>undefined);
    return()=>{active=false;};
  },[loadOutlets,selectOutlet]);

  const refresh=useCallback(async()=>{
    if(!context)return;
    const headers={'X-Outlet-Id':context.outletId};
    try{
      if(context.role==='waiter'){
        const value=await apiRequest<WaiterTask[]>('/api/v1/waiter/tasks',{staff:true,headers});
        setTasks(value);
        const [requests,ready]=await Promise.all([
          apiRequest<AssistanceRequest[]>('/api/v1/assistance/queue',{staff:true,headers}),
          apiRequest<ReadyOrder[]>('/api/v1/waiter/orders/ready',{staff:true,headers}),
        ]);
        setAssistance(requests);setReadyOrders(ready);
      }else if(context.role==='kitchen'){
        setTickets(await apiRequest<KitchenTicket[]>('/api/v1/kitchen/tickets',{staff:true,headers}));
      }else{
        const [map,stats,requests]=await Promise.all([
          apiRequest<FloorMap>('/api/v1/floor/map',{staff:true,headers}),
          apiRequest<Dashboard>('/api/v1/manager/dashboard',{staff:true,headers}),
          apiRequest<AssistanceRequest[]>('/api/v1/assistance/queue',{staff:true,headers}),
        ]);
        setFloor(map);setDashboard(stats);setAssistance(requests);
      }
      setError('');
    }catch(cause){setError(cause instanceof Error?cause.message:'Could not refresh operational data.');}
  },[context]);

  useEffect(()=>{
    if(!context)return;
    void refresh();
    const timer=window.setInterval(()=>{void refresh();},5000);
    const csrfTimer=window.setInterval(()=>{void initializeStaffCsrf().catch(()=>undefined);},10*60*1000);
    return()=>{window.clearInterval(timer);window.clearInterval(csrfTimer);};
  },[context,refresh]);

  async function login(event:FormEvent<HTMLFormElement>){
    event.preventDefault();setLoading(true);setError('');
    try{
      await initializeStaffCsrf();
      await apiRequest('/api/v1/staff/login',{method:'POST',staff:true,body:{identifier,password}});
      setPassword('');
      await loadOutlets();
      setNotice('Signed in. Select your outlet to continue.');
    }catch(cause){setError(cause instanceof Error?cause.message:'Sign in failed.');}
    finally{setLoading(false);}
  }

  async function logout(){
    try{await apiRequest('/api/v1/staff/logout',{method:'POST',staff:true});}
    catch(cause){setError(cause instanceof Error?cause.message:'Could not sign out safely.');return;}
    setContext(null);setOutlets([]);setOutletId('');setTasks([]);setReadyOrders([]);setTickets([]);setAssistance([]);setFloor(null);setDashboard(null);
    sessionStorage.removeItem('vyora.staff.outlet');
    setNotice('Signed out.');
  }

  async function action(path:string,body?:unknown){
    if(!context)return;
    setLoading(true);setError('');
    try{
      await apiRequest(path,{method:'POST',staff:true,headers:{'X-Outlet-Id':context.outletId},body});
      setNotice('Action completed.');
      await refresh();
    }catch(cause){setError(cause instanceof Error?cause.message:'Action could not be completed.');}
    finally{setLoading(false);}
  }

  async function serveReadyLine(orderId:string,lineId:string){
    if(!context)return;
    setLoading(true);setError('');
    try{
      await apiRequest('/api/v1/waiter/orders/'+orderId+'/lines/'+lineId+'/serve',{
        method:'POST',staff:true,headers:{'X-Outlet-Id':context.outletId},
        idempotencyKey:crypto.randomUUID(),
      });
      setNotice('Order line marked served.');
      await refresh();
    }catch(cause){setError(cause instanceof Error?cause.message:'Serving confirmation failed.');}
    finally{setLoading(false);}
  }

  if(!outlets.length&&!context){
    return <main className="staff-shell"><header className="staff-header"><div className="staff-brand-copy"><p className="eyebrow gold">VYORA · TEAM ACCESS</p><h1>Staff <em>workspace</em></h1></div><p className="staff-brand-tagline">Intelligence behind every service. Excellence in every experience.</p></header>
      <form className="staff-login" onSubmit={event=>void login(event)}><h2>Sign in</h2><label>Email or staff identifier<input required autoComplete="username" value={identifier} onChange={event=>setIdentifier(event.target.value)}/></label><label>Password<input required type="password" autoComplete="current-password" value={password} onChange={event=>setPassword(event.target.value)}/></label><button disabled={loading}>{loading?'Signing in…':'Continue'}</button>{error&&<p className="staff-error" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}<div className="staff-social-divider" aria-hidden="true"><span></span><strong>OR</strong><span></span></div><div className="staff-social-options"><a className="staff-social-button" href={API_BASE_URL+'/api/v1/staff/oauth/google/start'} aria-label="Continue with Google" title="Continue with Google"><span className="staff-social-icon google-social-icon" aria-hidden="true"><svg viewBox="0 0 48 48" role="img"><path fill="#4285F4" d="M43.6 24.5c0-1.4-.1-2.8-.4-4.1H24v7.8h11a9.4 9.4 0 0 1-4.1 6.2v5.1h6.7c3.9-3.6 6-8.8 6-15Z"/><path fill="#34A853" d="M24 44c5.5 0 10.1-1.8 13.5-4.9l-6.7-5.1c-1.8 1.2-4 1.9-6.8 1.9-5.2 0-9.6-3.5-11.2-8.2H5.9v5.2A20 20 0 0 0 24 44Z"/><path fill="#FBBC05" d="M12.8 27.7a12 12 0 0 1 0-7.4v-5.2H5.9a20 20 0 0 0 0 17.8l6.9-5.2Z"/><path fill="#EA4335" d="M24 12.1c3 0 5.7 1 7.8 3.1l5.8-5.8C34.1 6.1 29.5 4 24 4A20 20 0 0 0 5.9 15.1l6.9 5.2C14.4 15.6 18.8 12.1 24 12.1Z"/></svg></span></a><a className="staff-social-button staff-social-button-apple" href={API_BASE_URL+'/api/v1/staff/oauth/apple/start'} aria-label="Continue with Apple" title="Continue with Apple"><span className="staff-social-icon" aria-hidden="true"><svg viewBox="0 0 24 24" role="img"><path fill="currentColor" d="M16.37 12.26c.02 2.1 1.84 2.8 1.86 2.81-.02.05-.29 1-.96 1.98-.58.85-1.18 1.7-2.13 1.72-.93.02-1.23-.55-2.3-.55-1.06 0-1.4.53-2.28.57-.91.03-1.6-.92-2.18-1.77-1.19-1.73-2.1-4.9-.88-7.04.6-1.06 1.67-1.73 2.82-1.75.88-.02 1.7.6 2.3.6.59 0 1.7-.74 2.87-.63.49.02 1.86.2 2.74 1.5-.07.04-1.64.96-1.62 2.56ZM14.48 6.7c.48-.58.8-1.4.72-2.2-.7.03-1.55.47-2.05 1.05-.45.52-.84 1.35-.74 2.14.78.06 1.58-.4 2.07-.99Z"/></svg></span></a></div><p className="staff-social-note">Sign in with an identity already linked to your Vyora staff account.</p></form>
      <span className="vyora-brand-mark" aria-label="Vyora">V</span>
    </main>;
  }

  return <main className="staff-shell"><header className="staff-topbar"><div><p className="eyebrow gold">VYORA · OPERATIONS</p><h1>{context?context.role.replace('_',' '):'Choose your outlet'}</h1><p>{context?'Connected to verified operational records.':'Select an active outlet for this session.'}</p></div><div className="staff-account-actions"><a className="staff-logout staff-link-provider" href={API_BASE_URL+'/api/v1/staff/oauth/google/start?intent=link'}>Link Google</a><button className="staff-logout" onClick={()=>void logout()}>Sign out</button></div></header>
    <section className="staff-outlet-select"><label>ACTIVE OUTLET<select value={outletId} onChange={event=>void selectOutlet(event.target.value)}><option value="">Select an outlet</option>{outlets.map(item=><option key={item.outletId} value={item.outletId}>{item.tenantName} · {item.outletName} · {item.role}</option>)}</select></label>{context&&<span className="staff-connected">SESSION VERIFIED · {context.role.toUpperCase()}</span>}</section>
    {error&&<p className="staff-error" role="alert">{error}</p>}{notice&&<p className="staff-notice" role="status">{notice}</p>}
    {!context?<p className="staff-empty">Select an outlet to load its operational workspace.</p>:<>
      {context.role==='kitchen'&&<section className="staff-section"><div className="staff-section-title"><div><p className="eyebrow">KITCHEN DISPLAY</p><h2>Live preparation tickets</h2></div><button onClick={()=>void refresh()}>Refresh</button></div>{tickets.length===0?<p className="staff-empty">No active tickets assigned to your stations.</p>:tickets.map(ticket=><article className="staff-ticket" key={ticket.ticketId}><div className="staff-ticket-heading"><strong>Ticket {ticket.ticketId.slice(0,8).toUpperCase()}</strong><span>{ticket.status.replaceAll('_',' ')}</span></div>{ticket.items.map(item=><div className="staff-ticket-item" key={item.ticketItemId}><strong>{item.quantity} × {typeof item.itemSnapshot==='object'&&item.itemSnapshot!==null&&'itemName' in item.itemSnapshot?String((item.itemSnapshot as {itemName:unknown}).itemName):'Menu item'}</strong><p>{item.customerInstructions||'No special instructions'}</p></div>)}<div className="staff-actions">{ticket.status==='QUEUED'&&<button disabled={loading} onClick={()=>void action('/api/v1/kitchen/tickets/'+ticket.ticketId+'/start')}>Start cooking</button>}{ticket.status==='IN_PREPARATION'&&<button disabled={loading} onClick={()=>void action('/api/v1/kitchen/tickets/'+ticket.ticketId+'/ready')}>Mark ready</button>}</div></article>)}</section>}
      {context.role==='waiter'&&<section className="staff-section"><div className="staff-section-title"><div><p className="eyebrow">WAITER CONSOLE</p><h2>Assigned service tasks</h2></div><button onClick={()=>void refresh()}>Refresh</button></div>{tasks.length===0?<p className="staff-empty">No open tasks in your assigned sections.</p>:tasks.map(task=><article className="staff-task" key={task.taskId}><div><strong>{task.taskType.replaceAll('_',' ')}</strong><p>Service unit {task.serviceUnitId.slice(0,8).toUpperCase()}</p><small>{task.status}</small></div><div className="staff-actions">{task.status==='OPEN'&&<button disabled={loading} onClick={()=>void action('/api/v1/waiter/tasks/'+task.taskId+'/confirm')}>Confirm</button>}{task.status==='CONFIRMED'&&<button disabled={loading} onClick={()=>void action('/api/v1/waiter/tasks/'+task.taskId+'/complete')}>Complete</button>}</div></article>)}
        <div className="staff-section-title"><div><p className="eyebrow">KITCHEN HANDOFF</p><h2>Ready to serve</h2></div></div>
        {readyOrders.length===0?<p className="staff-empty">No ready order lines in your assigned sections.</p>:readyOrders.map(order=><article className="staff-task" key={order.orderId}><div><strong>Order {order.orderId.slice(0,8).toUpperCase()} · Unit {order.serviceUnitId.slice(0,8).toUpperCase()}</strong>{order.lines.map(line=><div key={line.lineId}><p>{line.quantity} × {line.itemName}</p>{line.customizations.map(group=><small key={group.groupName}>{group.groupName}: {group.options.join(', ')}</small>)}{line.customerInstructions&&<p>Instructions: {line.customerInstructions}</p>}<div className="staff-actions"><button disabled={loading} onClick={()=>void serveReadyLine(order.orderId,line.lineId)}>Confirm served</button></div></div>)}</div></article>)}
      </section>}
      {(context.role==='owner'||context.role==='manager')&&<><section className="staff-metrics">{dashboard&&[['ACTIVE GUEST SESSIONS',dashboard.floor.activeGuestSessions],['CONFIGURED TABLES',dashboard.floor.configuredTables],['SUBMITTED ORDERS',dashboard.orders.submittedOrders],['PREPARING LINES',dashboard.orders.preparingLines],['READY LINES',dashboard.orders.readyLines],['OPEN ASSISTANCE',dashboard.assistance.open]].map(([label,value])=><article key={String(label)}><p className="eyebrow">{label}</p><strong>{value}</strong></article>)}</section><section className="staff-section"><div className="staff-section-title"><div><p className="eyebrow">FLOOR OPERATIONS</p><h2>Service floor status</h2></div><button onClick={()=>void refresh()}>Refresh</button></div>{!floor?.tables.length?<p className="staff-empty">No floor layout has been configured for this outlet yet.</p>:<div className="staff-floor-grid">{floor.tables.map((table,index)=><article key={table.position.serviceUnitId}><span>UNIT {String(index+1).padStart(2,'0')}</span><strong>{table.position.displayName??table.position.serviceUnitId.slice(0,8)}</strong><b>{table.displayStatus.replaceAll('_',' ')}</b><small>{table.activeGuestSession?'Guest session active':'No active guest session'}</small></article>)}</div>}</section></>}
      <section className="staff-section"><div className="staff-section-title"><div><p className="eyebrow">SERVICE COORDINATION</p><h2>Assistance queue</h2></div></div>{assistance.length===0?<p className="staff-empty">No open assistance requests.</p>:assistance.map(request=><article className="staff-task" key={request.requestId}><div><strong>{request.requestType}</strong><p>Unit {request.serviceUnitId.slice(0,8).toUpperCase()} · {request.customerMessage||'No additional message'}</p><small>{request.status}</small></div><div className="staff-actions">{request.status==='OPEN'&&<button disabled={loading} onClick={()=>void action('/api/v1/assistance/'+request.requestId+'/acknowledge')}>Acknowledge</button>}{request.status!=='RESOLVED'&&<button disabled={loading} onClick={()=>void action('/api/v1/assistance/'+request.requestId+'/resolve')}>Resolve</button>}</div></article>)}</section>
    </>}
    <footer className="staff-footer">Operational records are scoped to the selected outlet. Refresh interval: 5 seconds.</footer>
    <span className="vyora-brand-mark" aria-label="Vyora">V</span>
  </main>;
}
