'use client';

import { useCallback, useEffect, useState } from 'react';
import { API_BASE_URL, apiRequest, initializeStaffCsrf, type StaffContext } from '../lib/api-client';
import StaffLogin from './staff-login';

interface OutletChoice { tenantId: string; outletId: string; tenantName: string; outletName: string; role: string }
interface WaiterTask { taskId: string; serviceUnitId: string; sourceId: string; taskType: string; status: string; createdAt: string }
interface AssistanceRequest { requestId: string; serviceUnitId: string; requestType: string; customerMessage: string; status: string; createdAt: string }
interface ReadyOrder { orderId:string; serviceUnitId:string; lines:Array<{lineId:string;quantity:number;itemName:string;customerInstructions:string;customizations:Array<{groupName:string;options:string[]}>}> }
interface KitchenTicket { ticketId: string; orderId: string; stationId: string; status: string; queuedAt: string; items: Array<{ticketItemId:string;lineId:string;quantity:number;customerInstructions:string;itemSnapshot:unknown}> }
interface FloorMap { capturedAt: string; tables: Array<{position: {serviceUnitId:string;displayName?:string};displayStatus:string;activeGuestSession:boolean;lineCounts:Record<string,number>;assistance:Array<{requestId:string;requestType:string;status:string}>}> }
interface Dashboard { capturedAt:string;floor:{activeGuestSessions:number;configuredTables:number};orders:{submittedOrders:number;submittedLines:number;preparingLines:number;readyLines:number;servedLines:number};assistance:{open:number;acknowledged:number};waiterTasks:{open:number;confirmed:number} }

export default function StaffWorkspace() {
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

  async function login(identifierValue:string,passwordValue:string){
    setLoading(true);setError('');
    try{
      await initializeStaffCsrf();
      await apiRequest('/api/v1/staff/login',{method:'POST',staff:true,body:{identifier:identifierValue,password:passwordValue}});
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

  if(!outlets.length&&!context){ return <StaffLogin error={error} notice={notice} loading={loading} onPasswordLogin={login}/>; }

  return <main className="staff-shell"><header className="staff-topbar"><div><p className="eyebrow gold">VYORA · OPERATIONS</p><h1>{context?context.role.replace('_',' '):'Choose your outlet'}</h1><p>{context?'Connected to verified operational records.':'Select an active outlet for this session.'}</p></div><div className="staff-account-actions"><a className="staff-logout staff-link-provider" href={API_BASE_URL+'/api/v1/staff/oauth/google/start?intent=link'}>Link Google</a><a className="staff-logout staff-link-provider" href={API_BASE_URL+'/api/v1/staff/oauth/apple/start?intent=link'}>Link Apple</a><button className="staff-logout" onClick={()=>void logout()}>Sign out</button></div></header>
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
