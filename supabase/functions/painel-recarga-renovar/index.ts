/**
 * Server-only Painel Recarga bridge.
 *
 * IMPORTANT:
 * - This is inert until PAINEL_RECARGA_ENABLED=true, and real renewals are
 *   further gated behind PAINEL_RECARGA_LIVE_ENABLED=true.
 * - Save PAINEL_RECARGA_TOKEN only as an Edge Function secret, never VITE_*.
 * - Do not use the browser to call the provider API directly.
 * - For every new MaxFlix monthly renewal, send ONE external cycle (ciclos:1).
 * - 202, 207, incerto, network timeouts, or failed results NEVER commit locally.
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  buildPanelRecargaBody, confirmedRenewalDatesFromPanel, financialTransitionError, panelRouteForClient, parsePanelRecargaResponse, validatePanelRenewalDraft, parsePanelPilotBatch, parsePanelRolloutTargets, isPanelRolloutTarget, broadPanelRenewalEligible, generalZeroActiveEligible, generalZeroActiveIssue, broadOverdueEligible, generalOverdueRenewalIssue, PANEL_GENERAL_SERVERS, HUMBERTO_OVERDUE_PILOT, humbertoOverdueIssue, panelDateToISO,
  RECARGA_BASE_URL, rolloutRenewalIssue, panelPackageSafetyIssue, LEAL_PAULO_PREPAID_SECOND, lealPauloPrepaidSecondIssue, type ExternalOutcome,
} from "../_shared/painel-recarga.ts";

const ownerId="c70b3e1f-e5d2-4caf-ae09-019964dbf30e";
const headers={
  "Access-Control-Allow-Origin":"*",
  "Access-Control-Allow-Headers":"authorization,apikey,x-client-info,content-type",
  "Access-Control-Allow-Methods":"POST,OPTIONS",
  "Content-Type":"application/json; charset=utf-8",
};
const reply=(status:number,payload:Record<string,unknown>)=>
  new Response(JSON.stringify(payload),{status,headers});
type Mode="simulate"|"check_simulation"|"preflight"|"renew"|"check"|"pilot_targets"|"record_cancelled";
type ClientRow={id:string;name:string;login:string;server:string;due_date:string;financial_due_date:string|null;access_type:string|null;paid:number;cost:number;prev_paid:number;prev_cost:number};
type Options={months:number;dueDate:string;financialDueDate:string;cost:number;monthlyPaid:number;prevPaid:number;paymentAmount:number;paymentCost:number;paymentConfirmed?:boolean;pilotKind?:"unpaid"|"overdue"|"zero_active";paymentDate?:string};
type Job={
  id:string;client_id:string|null;login:string;server:string;expected_due_date:string;
  new_due_date:string;financial_due_date:string;idempotency_key:string;
  state:string;local_values:Options;external_order_id:string|null;
};
type SimulationJob={
  id:string;client_id:string|null;login:string;server:string;expected_due_date:string;
  idempotency_key:string;state:"created"|"waiting"|"uncertain"|"completed"|"failed";
  panel_due_date:string|null;external_order_id:string|null;external_message:string|null;
  external_http_status:number|null;created_at:string;
};
const isDate=(value:unknown):value is string=>typeof value==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(value);
const safeNumber=(value:unknown)=>typeof value==="number"&&Number.isFinite(value)&&value>=0&&value<=1_000_000;
function parseLocalOptions(input:unknown):Options|null{
  if(typeof input!=="object"||!input||Array.isArray(input))return null;
  const o=input as Record<string,unknown>;
  if(!Number.isInteger(o.months)||Number(o.months)<1||Number(o.months)>120)return null;
  if(!isDate(o.dueDate)||!isDate(o.financialDueDate)||o.financialDueDate<o.dueDate)return null;
  for(const key of ["cost","monthlyPaid","prevPaid","paymentAmount","paymentCost"]){
    if(!safeNumber(o[key]))return null;
  }
  if(o.pilotKind!==undefined&&!["unpaid","overdue","zero_active"].includes(o.pilotKind as string))return null;
  if(o.pilotKind==="overdue"&&!isDate(o.paymentDate))return null;
  if(o.pilotKind!=="overdue"&&o.paymentDate!==undefined)return null;
  if(o.paymentConfirmed!==undefined&&typeof o.paymentConfirmed!=="boolean")return null;
  return o as unknown as Options;
}

Deno.serve(async(request)=>{
  if(request.method==="OPTIONS")return new Response(null,{status:204,headers});
  if(request.method!=="POST")return reply(405,{ok:false,message:"Método não permitido."});
  if(Deno.env.get("PAINEL_RECARGA_ENABLED")!=="true")
    return reply(503,{ok:false,disabled:true,message:"Integração desativada até configuração e validação do token."});

  const supabaseUrl=Deno.env.get("SUPABASE_URL");
  const anonKey=Deno.env.get("SUPABASE_ANON_KEY")??Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
  const token=Deno.env.get("PAINEL_RECARGA_TOKEN");
  if(!supabaseUrl||!anonKey||!token)
    return reply(503,{ok:false,message:"Integração sem credenciais seguras configuradas."});
  const bearer=request.headers.get("Authorization")??"";
  if(!bearer.startsWith("Bearer "))return reply(401,{ok:false,message:"Autenticação necessária."});
  const userDb=createClient(supabaseUrl,anonKey,{
    auth:{persistSession:false,autoRefreshToken:false},
    global:{headers:{Authorization:bearer}},
  });
  const {data:auth,error:authError}=await userDb.auth.getUser(bearer.slice(7));
  if(authError||auth.user?.id!==ownerId)
    return reply(403,{ok:false,message:"Conta não autorizada para renovações."});

  let input:Record<string,unknown>;
  try{
    const parsed=await request.json();
    if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))throw Error("Invalid JSON");
    input=parsed as Record<string,unknown>;
  }catch{
    return reply(400,{ok:false,message:"Corpo JSON inválido."});
  }
  const mode=input.mode as Mode;
  if(!["simulate","check_simulation","preflight","renew","check","pilot_targets","record_cancelled"].includes(mode))
    return reply(400,{ok:false,message:"Modo inválido."});
  // Batch list is owner-only, read-only and does not call the provider.
  // Empty or malformed secret => no permitted cases (fail closed).
  const batchPilotCases=parsePanelPilotBatch(Deno.env.get("PAINEL_RECARGA_PILOT_BATCH"));
  // New authorization for only the already-paid SECOND cycle. Old package
  // and batch flags cannot authorize another provider request by themselves.
  const packagePilotOn=Deno.env.get("PAINEL_RECARGA_LEALPAULO_PREPAID2_ENABLED")==="true";
  const packagePilot=packagePilotOn ? [LEAL_PAULO_PREPAID_SECOND] : [];
  // Temporary, exclusively scoped live window: 03:00 Brasília on 07/11/2026.
  // The expiry stops NEW renewals automatically. Existing LealPaulo jobs may
  // still be reconciled via check with their saved idempotency key.
  const exclusiveLiveUntilMs=Date.parse("2026-11-07T06:00:00Z");
  const exclusiveWindowOpen=Date.now()<exclusiveLiveUntilMs;
  const authorizedPilots=[...batchPilotCases,...packagePilot];
  // A separate, default-off rollout switch is required in addition to the
  // global live switch. Publishing this code cannot authorize mass renewal.
  const oldRolloutTargets=parsePanelRolloutTargets(Deno.env.get("PAINEL_RECARGA_ROLLOUT_TARGETS"));
  // Separate target list: Fast/All Play remain excluded from the daily rollout.
  const canaryTargets=parsePanelRolloutTargets(Deno.env.get("PAINEL_RECARGA_CANARY_TARGETS"));
  const rolloutTargets=[...oldRolloutTargets,...canaryTargets];
  const canaryTargetIds=new Set(rolloutTargets.map(t=>t.clientId));
  if(canaryTargetIds.size!==rolloutTargets.length)rolloutTargets.length=0;
  // Independent kill switch: code deployment alone NEVER enables all clients.
  const generalFlag=Deno.env.get("PAINEL_RECARGA_GENERAL_ENABLED")==="true";
  const rolloutEnabled=Deno.env.get("PAINEL_RECARGA_ROLLOUT_ENABLED")==="true"
    &&Deno.env.get("PAINEL_RECARGA_LIVE_ENABLED")==="true"
    &&(rolloutTargets.length>0||generalFlag);
  const generalEnabled=rolloutEnabled&&generalFlag;
  // Free renewals require a second, exact-client owner allowlist.
  const freeCanaryTargets=parsePanelRolloutTargets(Deno.env.get("PAINEL_RECARGA_FREE_TARGETS"));
  // A second owner-scoped, default-off switch controls the overdue workflow.
  // It is stored in RLS-protected settings so a GitHub deploy alone cannot
  // authorize renewals. Live provider/rollout switches still apply.
  let generalOverdueEnabled=false;
  if(generalEnabled){
    const {data:overdueSettings,error:overdueConfigError}=await userDb.from("settings")
      .select("panel_overdue_enabled").eq("id","default").maybeSingle();
    generalOverdueEnabled=!overdueConfigError
      &&overdueSettings?.panel_overdue_enabled===true;
  }
  const overdueEnabled=generalEnabled
    &&Deno.env.get("PAINEL_RECARGA_HUMBERTO_OVERDUE_ENABLED")==="true";
  const overdueDay=new Date().toLocaleDateString("sv-SE",{timeZone:"America/Sao_Paulo"});
  const overdueTarget=overdueEnabled
    &&overdueDay>=HUMBERTO_OVERDUE_PILOT.paymentDate
    &&overdueDay<=HUMBERTO_OVERDUE_PILOT.lastTestDate
    ?HUMBERTO_OVERDUE_PILOT:null;
  // A SECOND, default-off flag for active zero-value subscriptions. Exact free
  // pilot targets remain intact for legacy audited renewals.
  const generalZeroEnabled=generalEnabled
    &&Deno.env.get("PAINEL_RECARGA_ZERO_ACTIVE_GENERAL_ENABLED")==="true";
  const freeCanaryEnabled=generalEnabled
    &&Deno.env.get("PAINEL_RECARGA_FREE_ENABLED")==="true";
  const freePilotCases=freeCanaryEnabled
    ?freeCanaryTargets.filter(t=>PANEL_GENERAL_SERVERS.includes(
      t.server as typeof PANEL_GENERAL_SERVERS[number]))
      .map(t=>({...t,kind:"unpaid" as const}))
    :[];
  authorizedPilots.push(...freePilotCases);
  if(mode==="pilot_targets")
    return reply(200,{ok:true,readOnly:true,
      targets:exclusiveWindowOpen?packagePilot:[],
      freeTargets:freePilotCases,
      overdueTarget,
      generalOverdueEnabled,generalZeroEnabled,
      rolloutEnabled,rolloutTargets:rolloutEnabled?rolloutTargets:[],
      generalEnabled,generalServers:generalEnabled?PANEL_GENERAL_SERVERS:[],
      exclusiveWindowOpen});
  if(mode==="record_cancelled"){
    // No provider call. The owner must FIRST cancel the exact order in the
    // external Panel Recarga website. SQL permits only waiting/uncertain/failed
    // orders with an established external order ID; never confirmed requests.
    const jobId=input.jobId;
    if(typeof jobId!=="string"||!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(jobId)
      ||typeof input.orderId!=="string"||typeof input.evidence!=="string"
      ||input.confirmText!=="CANCELADO")
      return reply(400,{ok:false,message:"Confirmação e referência do cancelamento obrigatórias."});
    const {data,error}=await userDb.rpc("record_panel_cancelled_for_manual",{
      p_job_id:jobId,p_order_id:input.orderId,
      p_confirm_text:input.confirmText,p_evidence:input.evidence,
    });
    if(error)return reply(409,{ok:false,
      message:"Não foi possível autorizar recuperação manual: "+error.message.slice(0,160)});
    return reply(200,{ok:true,recorded:true,state:"cancelled",readOnly:false,
      jobId:data?.jobId??jobId,orderId:data?.orderId??input.orderId,
      message:"Cancelamento registrado. Renove DIRETAMENTE no servidor; somente depois registre a renovação manual na MaxFlix."});
  }
  if(typeof input.clientId!=="string"||!isDate(input.expectedDueDate))
    return reply(400,{ok:false,message:"Cliente e vencimento esperado obrigatórios."});
  const {data:client,error:clientError}=await userDb.from("clients")
    .select("id,name,login,server,due_date,financial_due_date,access_type,paid,cost,prev_paid,prev_cost")
    .eq("id",input.clientId).maybeSingle();
  if(clientError||!client)return reply(404,{ok:false,message:"Cliente não encontrado ou sem autorização."});
  const customer=client as ClientRow;
  if(!customer.login.trim())
    return reply(400,{ok:false,message:"Cliente sem login do painel."});
  const base=RECARGA_BASE_URL;
  const expected=input.expectedDueDate as string;


  // New package receipts use the same safe checks in preview and again
  // before reserving a job. No provider calls or financial writes here.
  const packageReadinessIssue=async(values:Options,preview=false):Promise<string|null>=>{
    if(![3,6,12].includes(values.months)||customer.financial_due_date!==customer.due_date)
      return null;
    if(!generalEnabled||!broadPanelRenewalEligible(customer,overdueDay))
      return "Cliente fora da liberação de pacotes pagos ativos.";
    const issue=rolloutRenewalIssue(customer,preview?{...values,paymentConfirmed:true}:values);
    if(issue)return issue;
    const servers=["Uniplay","UniP2P"].includes(customer.server)
      ?["Uniplay","UniP2P"]:[customer.server];
    const [jobs,rewards,movements,reserved,payments]=await Promise.all([
      userDb.from("external_renewal_jobs").select("id").eq("client_id",customer.id)
        .in("state",["created","waiting","uncertain","external_confirmed","needs_review"]).limit(1),
      userDb.from("referral_rewards").select("id").eq("client_id",customer.id)
        .eq("reward","mes_gratis").eq("status","pendente").limit(1),
      userDb.from("server_credit_movements").select("kind,quantity,created_at")
        .in("server",servers).order("created_at",{ascending:false}),
      userDb.from("external_renewal_jobs").select("id").in("server",servers)
        .in("state",["created","waiting","uncertain","external_confirmed","needs_review"]),
      userDb.from("payments").select("id").eq("client_id",customer.id)
        .eq("paid_at",overdueDay).limit(1),
    ]);
    if(jobs.error||rewards.error||movements.error||reserved.error||payments.error)
      return "Não foi possível conferir saldo, pagamentos e pendências. Nenhum pedido enviado.";
    return panelPackageSafetyIssue({pendingJob:!!jobs.data?.length,
      pendingReferral:!!rewards.data?.length,paymentAlreadyRecorded:!!payments.data?.length,
      movements:movements.data??[],reservedCredits:reserved.data?.length??0});
  };

  // READ-ONLY PREVIEW. Never calls the provider, never reserves a job,
  // and never creates payments, credits or date changes.
  if(mode==="preflight"){
    if(customer.due_date!==expected)
      return reply(409,{ok:false,previewOnly:true,message:"Vencimento do cadastro alterado; atualize a página."});
    if(!panelRouteForClient(customer.server))
      return reply(422,{ok:false,previewOnly:true,message:"Servidor não homologado para esta integração."});
    const values=parseLocalOptions(input.options);
    if(!values)
      return reply(400,{ok:false,previewOnly:true,message:"Plano, valores ou vencimentos inválidos."});
    if(values.pilotKind==="zero_active"){
      const issue=generalZeroEnabled
        ?generalZeroActiveIssue(customer,values,overdueDay)
        :"Renovação geral de valor zerado ainda está desabilitada.";
      if(issue)return reply(403,{ok:false,previewOnly:true,pilotRestricted:true,
        message:issue+" Nenhum pedido enviado."});
    }
    if(values.pilotKind==="overdue"){
      const exact=!!overdueTarget&&customer.id===overdueTarget.clientId
        &&customer.server===overdueTarget.server
        &&customer.due_date===overdueTarget.expectedDueDate;
      const issue=exact?humbertoOverdueIssue(customer,values,overdueDay)
        :generalOverdueEnabled
          ?generalOverdueRenewalIssue(customer,values,overdueDay)
          :"Mensalidades vencidas ainda não estão habilitadas para renovação integrada.";
      if(issue)return reply(403,{ok:false,previewOnly:true,pilotRestricted:true,
        message:issue+" Nenhum pedido enviado."});
    }
    const selectedCase=authorizedPilots.find(item=>
      item.clientId===customer.id&&item.server===customer.server
      &&item.expectedDueDate===expected);
    if(selectedCase?.kind==="prepaid2"){
      const issue=lealPauloPrepaidSecondIssue(customer,values);
      if(issue)return reply(409,{ok:false,previewOnly:true,pilotRestricted:true,
        message:issue+" Nenhum pedido enviado."});
    }
    if(!selectedCase){
      const packageIssue=await packageReadinessIssue(values,true);
      if(packageIssue)return reply(409,{ok:false,previewOnly:true,providerRequestSent:false,message:packageIssue});
    }
    // The normal read-only calculator remains available to every customer.
    // Only the new zero-revenue pilot must be in the strict allowlist.
    if(values.pilotKind==="unpaid"&&selectedCase?.kind!=="unpaid")
      return reply(403,{ok:false,previewOnly:true,pilotRestricted:true,
        message:"Piloto gratuito não autorizado para este cliente e ciclo."});
    const issue=validatePanelRenewalDraft(customer,values,
      new Date().toLocaleDateString("sv-SE",{timeZone:"America/Sao_Paulo"}));
    if(issue)
      return reply(409,{ok:false,previewOnly:true,message:issue});
    if(values.pilotKind==="overdue"){
      const {data:paid,error:paidError}=await userDb.from("payments")
        .select("id").eq("client_id",customer.id)
        .gt("paid_at",customer.due_date).limit(1);
      if(paidError)return reply(503,{ok:false,previewOnly:true,
        message:"Não foi possível conferir pagamentos anteriores. Nenhum pedido enviado."});
      if(paid?.length)return reply(409,{ok:false,previewOnly:true,
        message:"Já existe pagamento posterior ao vencimento registrado. Concilie para evitar duplicidade."});
    }
    const {data:existing,error:existingError}=await userDb.from("external_renewal_jobs")
      .select("id,state").eq("client_id",customer.id)
      .eq("expected_due_date",expected).maybeSingle();
    if(existingError)
      return reply(503,{ok:false,previewOnly:true,
        message:"Histórico externo indisponível. Não é seguro iniciar uma renovação."});
    if(existing)
      return reply(409,{ok:false,previewOnly:true,existingJob:true,jobState:existing.state,
        message:"Já existe pedido externo para este cliente e ciclo. Confira o pedido existente."});
    // For a selected test, show only configuration match status and live switch.
    // This is read-only and never exposes raw configuration.
    const pilotCase=packagePilot.find(item=>
      item.clientId===customer.id&&item.server===customer.server
      &&item.expectedDueDate===expected);
    const pilotDiagnostic=pilotCase?{
      clientId:"ok",expectedDueDate:"ok",
      liveEnabled:packagePilotOn&&exclusiveWindowOpen&&(
        Deno.env.get("PAINEL_RECARGA_LEALPAULO_PREPAID2_LIVE_ENABLED")==="true" ||
        Deno.env.get("PAINEL_RECARGA_LIVE_ENABLED")==="true"),
    }:undefined;
    return reply(200,{ok:true,previewOnly:true,providerRequestSent:false,
      pilotDiagnostic,
      clientName:customer.name,server:customer.server,
      cycles:1,months:values.months,
      estimatedDueDate:values.dueDate,
      estimatedFinancialDueDate:values.financialDueDate,
      paymentAmount:values.paymentAmount,
      note:"Pré-visualização local aprovada. O vencimento técnico definitivo virá do painel após uma renovação real autorizada."});
  }

  // SIMULATIONS ONLY: the provider can queue an operation when the session is
  // offline. Persist the UUID BEFORE sending; reconnect/recheck MUST reuse it.
  // No provider call is allowed if the durable ledger cannot be reached.
  if(mode==="simulate"||mode==="check_simulation"){
    if(customer.due_date!==expected)
      return reply(409,{ok:false,message:"Vencimento alterado; atualize o cadastro antes da conferência."});
    const route=panelRouteForClient(customer.server);
    if(!route)return reply(422,{ok:false,message:"Este servidor ainda não possui rota de conferência validada."});
    const table=userDb.from("external_simulation_jobs");
    const active=await table.select("*").eq("client_id",customer.id)
      .in("state",["created","waiting","uncertain"]).maybeSingle();
    if(active.error)return reply(503,{ok:false,message:"Registro persistente de consultas indisponível. Nenhum pedido foi enviado."});
    let simulationJob=active.data as SimulationJob|null;

    if(simulationJob && (simulationJob.login!==customer.login||simulationJob.server!==customer.server||
      simulationJob.expected_due_date!==expected))
      return reply(409,{ok:false,pending:true,simulationJobId:simulationJob.id,
        message:"Existe uma consulta pendente para este cliente com dados anteriores. Confira a fila do Painel Recarga antes de iniciar outra."});

    // Don't create a fresh request if a recent identical check has already
    // succeeded or failed. A new check after the cache window is a new audit.
    if(!simulationJob){
      const recent=await table.select("*").eq("client_id",customer.id)
        .order("created_at",{ascending:false}).limit(1).maybeSingle();
      if(recent.error)return reply(503,{ok:false,message:"Histórico de consultas indisponível. Nenhum pedido foi enviado."});
      const previous=recent.data as SimulationJob|null;
      const same=!!previous&&previous.login===customer.login&&previous.server===customer.server
        &&previous.expected_due_date===expected;
      const finished=same&&(previous!.state==="completed"||previous!.state==="failed");
      const fresh=finished&&Number.isFinite(Date.parse(previous!.created_at))
        &&Date.now()-Date.parse(previous!.created_at)<120_000;
      if(finished&&(mode==="check_simulation"||fresh)){
        const ok=previous!.state==="completed";
        return reply(200,{ok,simulated:true,cached:true,dateInspectionSupported:true,
          simulationJobId:previous!.id,
          outcome:{status:ok?"simulated":"failed",
            message:previous!.external_message??(ok?"Simulação concluída.":"Simulação recusada.")},
          panelDueDate:ok?previous!.panel_due_date:null});
      }
      if(mode==="check_simulation")
        return reply(404,{ok:false,message:"Nenhuma consulta pendente para acompanhar. Use Conferir no painel."});

      const created=await table.insert({
        client_id:customer.id,login:customer.login,server:customer.server,
        expected_due_date:expected,state:"created",
      }).select("*").single();
      if(created.error){
        if(created.error.code!=="23505")
          return reply(503,{ok:false,message:"Não foi possível reservar a conferência. Nenhum pedido foi enviado."});
        // Another browser/tab won the unique pending-client reservation:
        // reuse the existing UUID rather than generating another provider job.
        const concurrent=await table.select("*").eq("client_id",customer.id)
          .in("state",["created","waiting","uncertain"]).maybeSingle();
        if(concurrent.error||!concurrent.data)
          return reply(409,{ok:false,message:"Consulta concorrente: atualize a página para acompanhar o pedido existente."});
        simulationJob=concurrent.data as SimulationJob;
      }else simulationJob=created.data as SimulationJob;
    }
    if(!simulationJob)return reply(503,{ok:false,message:"Consulta sem identificação persistente; nenhuma operação enviada."});
    if(simulationJob.login!==customer.login||simulationJob.server!==customer.server||
       simulationJob.expected_due_date!==expected)
      return reply(409,{ok:false,pending:true,simulationJobId:simulationJob.id,
        message:"A solicitação em andamento usa login ou vencimento diferente. Concilie antes de prosseguir."});
    const persist=async(fields:Record<string,unknown>)=>{
      const {error}=await table.update({...fields,updated_at:new Date().toISOString()}).eq("id",simulationJob!.id);
      return !error;
    };
    let response:Response;
    let remoteData:unknown;
    try{
      // Replaying the SAME body + UUID is the provider's documented retry
      // method. A different key would create another queued request.
      response=await fetch(base+route.path,{
        method:"POST",
        headers:{"X-Auth-Token":token,"Idempotency-Key":simulationJob.idempotency_key,
          "Content-Type":"application/json"},
        body:JSON.stringify(buildPanelRecargaBody(simulationJob.login,true)),
        signal:AbortSignal.timeout(125_000),
      });
      const raw=await response.text();
      try{remoteData=JSON.parse(raw);}catch{remoteData=null;}
    }catch{
      await persist({state:"uncertain",external_message:"Resposta incerta: confirme pela mesma chave, não crie outra consulta."});
      return reply(202,{ok:false,simulated:true,pending:true,dateInspectionSupported:true,
        simulationJobId:simulationJob.id,
        outcome:{status:"uncertain",message:"A consulta pode estar na fila. Verifique o andamento; nenhuma nova chave deve ser gerada."}});
    }
    const outcome=parsePanelRecargaResponse(response.status,remoteData,simulationJob.login,true);
    const newState=outcome.status==="simulated"?"completed":outcome.status==="waiting"?"waiting":
      outcome.status==="failed"?"failed":"uncertain";
    const due=outcome.status==="simulated"?outcome.previousDue??null:null;
    const stored=await persist({
      state:newState,external_http_status:response.status,
      external_message:outcome.message.slice(0,400),panel_due_date:due,
      ...(outcome.orderId?{external_order_id:outcome.orderId}:{}),
      ...(newState==="completed"||newState==="failed"?{completed_at:new Date().toISOString()}:{}),
    });
    if(!stored)
      return reply(503,{ok:false,simulated:true,pending:true,simulationJobId:simulationJob.id,
        outcome:{status:"uncertain",message:"O painel respondeu, mas não foi possível gravar o resultado; confira o mesmo pedido."}});
    return reply(200,{ok:outcome.status==="simulated",simulated:true,dateInspectionSupported:true,
      simulationJobId:simulationJob.id,pending:newState==="waiting"||newState==="uncertain",
      remoteHttpStatus:response.status,outcome,panelDueDate:due,
      note:"Consulta sem renovação, pagamento ou consumo de crédito da MaxFlix."});
  }

  // Exact per-client, server and ORIGINAL due-date gate before any new order.
  const authorizedCase=packagePilot.find(item=>
    item.clientId===customer.id&&item.server===customer.server
    &&item.expectedDueDate===expected);
  const exactRolloutAuthorized=rolloutEnabled&&isPanelRolloutTarget(customer,rolloutTargets);
  const generalAuthorized=generalEnabled&&broadPanelRenewalEligible(customer,
    new Date().toLocaleDateString("sv-SE",{timeZone:"America/Sao_Paulo"}));
  const rolloutAuthorized=exactRolloutAuthorized||generalAuthorized;
  const overdueAuthorized=!!overdueTarget&&customer.id===overdueTarget.clientId
    &&customer.server===overdueTarget.server&&customer.due_date===overdueTarget.expectedDueDate;
  const generalOverdueAuthorized=generalOverdueEnabled&&broadOverdueEligible(customer,overdueDay);
  const zeroAuthorized=generalZeroEnabled&&generalZeroActiveEligible(customer,overdueDay);
  const freeAuthorized=freePilotCases.some(t=>t.clientId===customer.id
    &&t.server===customer.server&&t.expectedDueDate===expected);
  const legacyPilotAuthorized=!!authorizedCase&&exclusiveWindowOpen;
  const exclusivePilotLive=packagePilotOn
    &&Deno.env.get("PAINEL_RECARGA_LEALPAULO_PREPAID2_LIVE_ENABLED")==="true";
  if(mode==="renew"&&!rolloutAuthorized&&!legacyPilotAuthorized&&!freeAuthorized&&!overdueAuthorized&&!generalOverdueAuthorized&&!zeroAuthorized)
    return reply(403,{ok:false,disabled:true,pilotRestricted:true,
      message:"Cliente e vencimento fora da liberação controlada. Nenhum pedido enviado."});
  if(Deno.env.get("PAINEL_RECARGA_LIVE_ENABLED")!=="true"
    &&!(exclusivePilotLive&&!!authorizedCase))
    return reply(503,{ok:false,disabled:true,
      message:"Renovação real bloqueada. Use apenas o modo simulação."});
  if(mode==="renew"){
    if(authorizedCase?.kind!=="prepaid2" &&
       authorizedCase&&customer.financial_due_date!==customer.due_date)
      return reply(409,{ok:false,pilotRestricted:true,
        message:"Lote piloto inicial apenas para clientes mensais sem pacote ativo."});
  }

  const {data:stored,error:queryError}=await userDb.from("external_renewal_jobs")
    .select("*").eq("client_id",customer.id).eq("expected_due_date",expected).maybeSingle();
  if(queryError)return reply(503,{ok:false,message:"Livro de pedidos indisponível; nenhuma renovação foi enviada."});
  let job=stored as Job|null;
  let createdHere=false;
  if(mode==="check"&&!job)return reply(404,{ok:false,message:"Nenhum pedido anterior para este cliente e ciclo."});
  // A "check" replays the provider POST under the SAME idempotency key.
  // If the original job never left "created", revoking rollout permission
  // must not let a status check initiate a NEW external renewal.
  if(mode==="check"&&job?.state==="created"&&!rolloutAuthorized&&!legacyPilotAuthorized&&!freeAuthorized&&!overdueAuthorized&&!generalOverdueAuthorized&&!zeroAuthorized)
    return reply(403,{ok:false,disabled:true,pilotRestricted:true,
      message:"Autorização revogada antes do primeiro envio. Nenhum pedido externo enviado."});
  if(mode==="renew"&&!job){
    if(input.confirm!==true)return reply(400,{ok:false,message:"Confirmação explícita obrigatória para renovar."});
    if(customer.due_date!==expected)
      return reply(409,{ok:false,message:"Vencimento alterado; atualize a página antes de renovar."});
    const route=panelRouteForClient(customer.server);
    if(!route)return reply(422,{ok:false,message:"Servidor não homologado para esta integração."});
    const values=parseLocalOptions(input.options);
    if(!values||values.dueDate<=expected||values.financialDueDate<values.dueDate)
      return reply(400,{ok:false,message:"Datas, valores ou período da renovação inválidos."});
    if(overdueAuthorized||generalOverdueAuthorized){
      const issue=overdueAuthorized?humbertoOverdueIssue(customer,values,overdueDay)
        :generalOverdueRenewalIssue(customer,values,overdueDay);
      if(issue)return reply(409,{ok:false,pilotRestricted:true,message:issue});
    }else if(zeroAuthorized&&values.pilotKind==="zero_active"){
      const issue=generalZeroActiveIssue(customer,values,overdueDay);
      if(issue)return reply(409,{ok:false,pilotRestricted:true,message:issue});
    }else if(freeAuthorized){
      if(values.pilotKind!=="unpaid"||values.months!==1
        ||values.paymentAmount!==0||values.paymentCost!==0
        ||values.monthlyPaid!==0||values.prevPaid!==0
        ||values.cost!==customer.cost||customer.cost<0
        ||customer.paid!==0||customer.prev_paid!==0
        ||customer.financial_due_date!==customer.due_date
        ||!["padrao","meu_acesso"].includes(customer.access_type??""))
        return reply(403,{ok:false,pilotRestricted:true,
          message:"Acesso gratuito: valores ou cliente fora do piloto. Nenhum pedido enviado."});
    }else if(authorizedCase){
      // The exclusive allowlist contains only the already-paid second cycle.
      const amountsMatch=lealPauloPrepaidSecondIssue(customer,values)===null;
      if(!amountsMatch)
        return reply(403,{ok:false,pilotRestricted:true,
          message:"Lote piloto: tipo de pagamento ou valores diferentes do cadastro. Nenhum pedido enviado."});
    } else {
      // General monthly/package renewals require a SECOND private switch.
      // Never authorize free/owner access or adjusted prices from a browser.
      if(!rolloutEnabled)
        return reply(403,{ok:false,message:"Renovação geral ainda não habilitada."});
      const rolloutIssue=rolloutRenewalIssue(customer,values);
      if(rolloutIssue)
        return reply(409,{ok:false,message:rolloutIssue+" Nenhum pedido enviado."});
    }
    if(overdueAuthorized||generalOverdueAuthorized){
      const {data:rewards,error:rewardsError}=await userDb.from("referral_rewards")
        .select("id").eq("client_id",customer.id).eq("reward","mes_gratis")
        .eq("status","pendente").limit(1);
      if(rewardsError)return reply(503,{ok:false,message:"Benefícios indisponíveis. Nenhum pedido enviado."});
      if(rewards?.length)return reply(409,{ok:false,message:"Mês grátis pendente. Não renovar como pagamento."});
    }
    // Free referral rewards must not be bypassed by a normal paid renewal.
    if(generalAuthorized&&!exactRolloutAuthorized){
      const {data:rewards,error:rewardError}=await userDb.from("referral_rewards")
        .select("id").eq("client_id",customer.id).eq("reward","mes_gratis")
        .eq("status","pendente").limit(1);
      if(rewardError)
        return reply(503,{ok:false,message:"Não foi possível conferir mês grátis; nenhum pedido enviado."});
      if(rewards?.length)
        return reply(409,{ok:false,message:"Mês grátis de indicação pendente. Confira antes de renovar no painel."});
    }
    const draftIssue=validatePanelRenewalDraft(customer,values,
      new Date().toLocaleDateString("sv-SE",{timeZone:"America/Sao_Paulo"}));
    if(draftIssue)return reply(409,{ok:false,message:draftIssue});
    const financeError=financialTransitionError(customer,values);
    if(financeError)return reply(409,{ok:false,message:financeError});
    if(overdueAuthorized||generalOverdueAuthorized){
      // The owner may have recorded the payment manually since preflight;
      // never send a new provider request and later duplicate the receipt.
      const {data:paid,error:paidError}=await userDb.from("payments")
        .select("id").eq("client_id",customer.id)
        .gt("paid_at",customer.due_date).limit(1);
      if(paidError)return reply(503,{ok:false,
        message:"Histórico de pagamentos indisponível. Nenhum pedido enviado."});
      if(paid?.length)return reply(409,{ok:false,
        message:"Pagamento posterior ao vencimento já registrado. Não renovar em duplicidade."});
    }
    if(!authorizedCase){
      const packageIssue=await packageReadinessIssue(values);
      if(packageIssue)return reply(409,{ok:false,providerRequestSent:false,message:packageIssue});
    }
    // The API cycles are not the same as months paid to MaxFlix.
    // We must consume a single credit in the panel and local ledger per click.
    const payload={
      client_id:customer.id,client_name:customer.name,login:customer.login,
      server:customer.server,expected_due_date:expected,new_due_date:values.dueDate,
      financial_due_date:values.financialDueDate,local_values:values,
      state:"created",
    };
    const created=await userDb.from("external_renewal_jobs").insert(payload).select("*").single();
    if(created.error){
      // Another tab may have created the same job. Load and reuse its key.
      if(created.error.code!=="23505")return reply(503,{ok:false,message:"Não foi possível reservar o pedido; nenhuma renovação foi enviada."});
      const prior=await userDb.from("external_renewal_jobs")
        .select("*").eq("client_id",customer.id).eq("expected_due_date",expected).maybeSingle();
      if(prior.error||!prior.data)return reply(409,{ok:false,message:"Pedido concorrente detectado; atualize a página."});
      job=prior.data as Job;
    }else {job=created.data as Job;createdHere=true;}
  }
  if(!job)return reply(404,{ok:false,message:"Pedido não encontrado."});
  const jobId=job.id;
  let providerRequestToken:string|null=null;
  const updateJob=async(patch:Record<string,unknown>)=>{
    if(!providerRequestToken)throw Error("Consulta externa sem reserva.");
    const {data:changed,error}=await userDb.from("external_renewal_jobs")
      .update({...patch,updated_at:new Date().toISOString()}).eq("id",jobId)
      .eq("provider_request_token",providerRequestToken)
      .in("state",["created","waiting","uncertain","failed"])
      .select("id").maybeSingle();
    if(error||!changed)throw Error("O estado do pedido mudou; interrompa e concilie.");
  };
  const syncLocal=async()=>{
    // ONE atomic PostgreSQL transaction now:
    //   lock external job -> lock client -> update due/finance -> add payment
    //   -> debit exactly one credit -> mark job synced.
    // The job ID is the only RPC argument. The client cannot inject payment
    // details a second time or race this transaction with another browser.
    const freePilot=job!.local_values?.pilotKind==="unpaid";
    const zeroActive=job!.local_values?.pilotKind==="zero_active";
    const settleRpc=freePilot?"sync_external_free_pilot_job":
      zeroActive?"sync_external_zero_active_job":"sync_external_renewal_job";
    const {data:result,error}=await userDb.rpc(settleRpc,{
      p_job_id:jobId,
    });
    if(error){
      // A timeout can happen AFTER a successful database commit. Re-read
      // the ledger before claiming that settlement has failed.
      const {data:latest}=await userDb.from("external_renewal_jobs")
        .select("state,external_order_id").eq("id",jobId).maybeSingle();
      if(latest?.state==="synced")
        return reply(200,{ok:true,renewed:true,alreadyProcessed:true,
          orderId:latest.external_order_id,
          message:"Renovação já sincronizada no banco; nenhum novo pedido foi enviado."});
      // Keep external_confirmed for a safe retry of the SAME local
      // transaction. Do NOT re-send the provider's renewal.
      return reply(409,{ok:false,externalConfirmed:true,needsReview:true,
        orderId:job!.external_order_id,
        message:"Painel confirmado, mas o registro financeiro ainda precisa de conferência: "
          +error.message.slice(0,180)+". Não renove novamente no servidor."});
    }
    const confirmed=result as {
      ok?:boolean;alreadyProcessed?:boolean;dueDate?:string;
      financialDueDate?:string;orderId?:string|null;
    }|null;
    if(confirmed?.ok!==true){
      return reply(409,{ok:false,externalConfirmed:true,needsReview:true,
        message:"O banco não confirmou o lançamento financeiro. Verifique este pedido antes de outra ação."});
    }
    return reply(200,{ok:true,renewed:true,
      alreadyProcessed:confirmed.alreadyProcessed===true,
      dueDate:confirmed.dueDate,
      financialDueDate:confirmed.financialDueDate,
      orderId:confirmed.orderId??job!.external_order_id,
      message:confirmed.alreadyProcessed
        ?"Esta renovação já havia sido sincronizada, sem novo débito."
        :"Vencimento do painel, financeiro, pagamento e crédito sincronizados em uma transação."});
  };
  if(job.state==="synced")
    return reply(200,{ok:true,renewed:true,alreadyProcessed:true,orderId:job.external_order_id,message:"Esta renovação já foi concluída."});
  if(job.state==="cancelled")
    return reply(409,{ok:false,cancelled:true,manualOnly:true,
      message:"Pedido cancelado pelo proprietário: não reenviar ao Painel Recarga. Renove diretamente no servidor e registre manualmente na MaxFlix."});
  if(job.state==="needs_review")
    return reply(409,{ok:false,needsReview:true,externalConfirmed:true,orderId:job.external_order_id,
      message:"Pedido exige conciliação manual; não enviar outra renovação."});
  if(job.state==="external_confirmed")return await syncLocal();
  if(mode==="check"&&job.local_values.paymentConfirmed===true
    &&[3,6,12].includes(job.local_values.months))
    return reply(409,{ok:false,needsReview:true,providerRequestSent:false,
      message:"Pacote com pedido não confirmado: concilie o pedido original sem reenviar ao fornecedor."});
  if(mode==="renew"&&!createdHere&&["created","waiting","uncertain"].includes(job.state))
    return reply(409,{ok:false,pending:true,providerRequestSent:false,
      message:"Pedido existente pendente. Não reenviar renovação; confira o mesmo pedido."});
  if(mode==="renew"&&job.state==="failed")
    return reply(409,{ok:false,needsReview:true,message:"Pedido anterior falhou. Confira antes de abrir um novo pedido."});
  if(customer.login!==job.login||customer.server!==job.server)
    return reply(409,{ok:false,needsReview:true,message:"Login ou servidor mudou desde o pedido. Confira manualmente."});

  providerRequestToken=crypto.randomUUID();
  const {data:claimed,error:claimError}=await userDb.rpc("claim_panel_provider_request",{
    p_job_id:jobId,p_token:providerRequestToken,
  });
  if(claimError||claimed!==true)
    return reply(409,{ok:false,needsReview:true,
      message:"Pedido ocupado ou estado alterado. Aguarde a consulta em andamento; se ela foi interrompida, concilie antes de cancelar ou renovar."});
  try{
  // Manual renewals can happen through the existing MaxFlix button.
  // Before the FIRST provider send, re-read the current local state; a manual
  // operation might have completed between initial SELECT and job creation.
  // Never initiate a new remote cycle for an already changed due date.
  if(job.state==="created"){
    const {data:latestClient,error:latestError}=await userDb.from("clients")
      .select("due_date,login,server").eq("id",customer.id).maybeSingle();
    if(latestError||!latestClient)
      return reply(503,{ok:false,needsReview:true,message:"Não foi possível verificar o cliente antes do envio externo."});
    if(latestClient.due_date!==expected||latestClient.login!==job.login||latestClient.server!==job.server){
      await updateJob({state:"needs_review",
        external_message:"Cadastro mudou antes do envio; nenhum novo pedido deve ser feito."});
      return reply(409,{ok:false,needsReview:true,
        message:"Cliente ou vencimento alterado antes da solicitação. Confira o histórico antes de tentar renovar."});
    }
  }
  const route=panelRouteForClient(job.server);
  if(!route)return reply(422,{ok:false,message:"Servidor não suportado para este pedido."});

  // Replaying the SAME key with the SAME body is the provider's documented way
  // to check an in-flight or network-interrupted operation.
  let response:Response;
  let body:unknown;
  try{
    response=await fetch(base+route.path,{
      method:"POST",
      headers:{
        "X-Auth-Token":token,
        "Idempotency-Key":job.idempotency_key,
        "Content-Type":"application/json",
      },
      body:JSON.stringify(buildPanelRecargaBody(job.login,false)),
      signal:AbortSignal.timeout(125_000),
    });
    const raw=await response.text();
    try{body=JSON.parse(raw);}catch{body=null;}
  }catch{
    try{await updateJob({state:"uncertain",external_message:"Falha de rede; consulta deve repetir a mesma chave."});}catch{}
    return reply(202,{ok:false,pending:true,needsReview:true,
      message:"Conexão interrompida. Não renove novamente; consulte o mesmo pedido."});
  }
  const outcome:ExternalOutcome=parsePanelRecargaResponse(response.status,body,job.login,false);
  const common={
    external_http_status:response.status,
    external_message:outcome.message.slice(0,400),
    ...(outcome.orderId?{external_order_id:outcome.orderId}:{}),
  };
  if(outcome.status==="confirmed"){
    if(job.local_values?.pilotKind==="overdue"
      &&panelDateToISO(outcome.nextDue)!==job.local_values.dueDate){
      const message="O servidor confirmou vencimento diferente da data contratual após o pagamento. "
        +"O pedido externo pode ter sido executado. Não lance pagamento nem renove novamente; concilie primeiro.";
      await updateJob({...common,state:"needs_review",external_message:message});
      return reply(409,{ok:false,externalConfirmed:true,needsReview:true,
        orderId:outcome.orderId,providerDue:outcome.nextDue??null,message});
    }
    // Technical expiry is authoritative ONLY after the provider confirms
    // exactly this login and one cycle. Never update finance from a simulation.
    // Package coverage follows existing MaxFlix rules, not the provider's fees.
    const providerDates=confirmedRenewalDatesFromPanel(
      customer,job.local_values,outcome.nextDue,outcome.previousDue,
      new Date().toLocaleDateString("sv-SE",{timeZone:"America/Sao_Paulo"}),
    );
    if(providerDates.blockedReason||!providerDates.dueDate||!providerDates.financialDueDate){
      const reason=providerDates.blockedReason??"Datas não confirmadas pelo painel.";
      await updateJob({...common,state:"needs_review",external_message:reason});
      return reply(409,{ok:false,externalConfirmed:true,needsReview:true,
        orderId:outcome.orderId,providerDue:outcome.nextDue??null,
        message:reason+" O pedido externo já pode ter sido executado. Não renove novamente."});
    }

    const validatedValues:Options={
      ...job.local_values,
      dueDate:providerDates.dueDate,
      financialDueDate:providerDates.financialDueDate,
    };
    const financeIssue=financialTransitionError(customer,validatedValues);
    if(financeIssue){
      await updateJob({...common,state:"needs_review",external_message:financeIssue});
      return reply(409,{ok:false,externalConfirmed:true,needsReview:true,
        orderId:outcome.orderId,
        message:financeIssue+" O pedido externo já pode ter sido executado. Não renove novamente."});
    }

    // Persist the verified provider dates BEFORE marking external_confirmed.
    // A subsequent check will sync precisely the same dates and payment,
    // even after a network interruption, without replaying a new renewal.
    await updateJob({
      ...common,state:"external_confirmed",new_due_date:validatedValues.dueDate,
      financial_due_date:validatedValues.financialDueDate,local_values:validatedValues,
    });
    job={
      ...job,state:"external_confirmed",new_due_date:validatedValues.dueDate,
      financial_due_date:validatedValues.financialDueDate,local_values:validatedValues,
      external_order_id:outcome.orderId??job.external_order_id,
    };
    return await syncLocal();
  }
  const state=outcome.status==="waiting"?"waiting":outcome.status==="failed"?"failed":"uncertain";
  await updateJob({...common,state});
  return reply(outcome.status==="failed"?422:202,{
    ok:false,pending:outcome.status!=="failed",
    needsReview:outcome.status==="uncertain",orderId:outcome.orderId,
    providerState:outcome.status,message:outcome.message,
  });
  }finally{
    // Release only this invocation's claim. A failure leaves manual recovery
    // blocked; never assume a stale request is safe to cancel automatically.
    await userDb.from("external_renewal_jobs")
      .update({provider_request_token:null}).eq("id",jobId)
      .eq("provider_request_token",providerRequestToken);
  }
});
