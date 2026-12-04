-- PREPARED ONLY: apply through the managed migration tool before deploying package changes.
-- Not executed in production; historical migrations remain immutable.
-- Retains idempotent owner-only PostgreSQL transaction and zero automatic renewals.
-- MaxFlix + Painel Recarga: atomic, idempotent local settlement of an
-- ALREADY confirmed external renewal. No external network operations here.
-- The Edge Function verifies exact provider login and confirmed dates first.
-- This RPC replaces the two separate statements (renew_client_with_credit +
-- update external_renewal_jobs.state) with ONE database transaction.
CREATE OR REPLACE FUNCTION public.sync_external_renewal_job(p_job_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $function$
DECLARE
  v_owner CONSTANT uuid := 'c70b3e1f-e5d2-4caf-ae09-019964dbf30e';
  v_job public.external_renewal_jobs%ROWTYPE;
  v_client public.clients%ROWTYPE;
  v_values jsonb;
  v_months integer;
  v_cost numeric;
  v_monthly_paid numeric;
  v_prev_paid numeric;
  v_payment_amount numeric;
  v_payment_cost numeric;
  v_payment_date date;
  v_expected_due date;
  v_business_date date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
BEGIN
  IF (SELECT auth.uid()) IS DISTINCT FROM v_owner THEN
    RAISE EXCEPTION 'Conta não autorizada a sincronizar renovação externa';
  END IF;

  -- Lock first: concurrent checks for the same job serialize here.
  SELECT * INTO v_job
  FROM public.external_renewal_jobs
  WHERE id = p_job_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pedido externo não encontrado';
  END IF;
  IF v_job.state = 'synced' THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok',true,'alreadyProcessed',true,'dueDate',v_job.new_due_date,
      'financialDueDate',v_job.financial_due_date,'orderId',v_job.external_order_id
    );
  END IF;
  IF v_job.state <> 'external_confirmed' THEN
    RAISE EXCEPTION 'Pedido externo ainda não foi confirmado para sincronização';
  END IF;
  IF v_job.client_id IS NULL THEN
    RAISE EXCEPTION 'Pedido externo não possui cliente vinculado';
  END IF;

  SELECT * INTO v_client FROM public.clients WHERE id = v_job.client_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cliente externo não encontrado'; END IF;
  IF v_client.due_date <> v_job.expected_due_date THEN
    RAISE EXCEPTION 'Vencimento do cliente mudou; conciliação manual necessária';
  END IF;
  IF v_client.login <> v_job.login OR v_client.server <> v_job.server THEN
    RAISE EXCEPTION 'Login ou servidor alterado; conciliação manual necessária';
  END IF;
  IF v_client.financial_due_date IS NULL OR
    v_client.financial_due_date < v_client.due_date THEN
    RAISE EXCEPTION 'Cobertura financeira inconsistente; revise antes de sincronizar';
  END IF;
  IF v_job.new_due_date <= v_client.due_date OR
     v_job.new_due_date <= (now() AT TIME ZONE 'America/Sao_Paulo')::date OR
     v_job.financial_due_date < v_job.new_due_date THEN
    RAISE EXCEPTION 'Vencimento confirmado inválido para lançamento';
  END IF;

  v_values := v_job.local_values;
  IF pg_catalog.jsonb_typeof(v_values) <> 'object'
    OR (v_values->>'dueDate') IS DISTINCT FROM v_job.new_due_date::text
    OR (v_values->>'financialDueDate') IS DISTINCT FROM v_job.financial_due_date::text THEN
    RAISE EXCEPTION 'Plano confirmado difere do registro de pagamento';
  END IF;
  v_months := (v_values->>'months')::integer;
  v_cost := (v_values->>'cost')::numeric;
  v_monthly_paid := (v_values->>'monthlyPaid')::numeric;
  v_prev_paid := (v_values->>'prevPaid')::numeric;
  v_payment_amount := (v_values->>'paymentAmount')::numeric;
  v_payment_cost := (v_values->>'paymentCost')::numeric;
  IF v_months IS NULL OR v_months < 1 OR v_months > 120 OR
     v_cost IS NULL OR v_cost < 0 OR v_monthly_paid IS NULL OR v_monthly_paid < 0 OR
     v_prev_paid IS NULL OR v_prev_paid < 0 OR
     v_payment_amount IS NULL OR v_payment_amount < 0 OR
     v_payment_cost IS NULL OR v_payment_cost < 0 THEN
    RAISE EXCEPTION 'Valores do pedido externo inválidos';
  END IF;

  -- New: paid-after-expiry monthly cycle. Owner-confirmed paymentDate is
  -- validated against the old (locked) customer and actual provider dates.
  IF v_values->>'pilotKind' = 'overdue' THEN
    IF v_values->>'paymentDate' IS NULL OR
       v_values->>'paymentDate' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
      RAISE EXCEPTION 'Data de pagamento vencido inválida';
    END IF;
    v_payment_date := (v_values->>'paymentDate')::date;
    v_expected_due := (v_payment_date + INTERVAL '1 month')::date;
    IF v_client.access_type <> 'padrao' OR
       v_client.server NOT IN ('Club','Five','Uniplay','UniP2P','Blade','Now','GF','Fast','All Play') OR
       v_client.financial_due_date <> v_client.due_date OR
       v_client.due_date >= v_business_date OR
       v_client.paid <> 0 OR v_client.cost <> 0 OR
       v_client.prev_paid <= 0 OR v_client.prev_cost <= 0 OR
       v_payment_date <= v_client.due_date OR v_payment_date > v_business_date OR
       v_expected_due <= v_business_date OR
       v_months <> 1 OR v_payment_amount <> v_client.prev_paid OR
       v_payment_cost <> v_client.prev_cost OR
       v_cost <> v_client.prev_cost OR v_monthly_paid <> v_client.prev_paid OR
       v_prev_paid <> v_client.prev_paid OR
       v_job.new_due_date <> v_expected_due OR
       v_job.financial_due_date <> v_expected_due THEN
      RAISE EXCEPTION 'Ciclo vencido diverge do recibo, cliente ou painel';
    END IF;
    IF EXISTS (SELECT 1 FROM public.payments p
       WHERE p.client_id=v_client.id AND p.paid_at>v_client.due_date) THEN
      RAISE EXCEPTION 'Pagamento vencido já registrado; não duplicar';
    END IF;
  ELSIF v_values ? 'pilotKind' THEN
    RAISE EXCEPTION 'Tipo de piloto não permitido na sincronização financeira';
  ELSIF v_client.financial_due_date > v_client.due_date THEN
    -- PREPAID: one provider cycle, NO additional payment, NO financial shift.
    IF v_job.financial_due_date <> v_client.financial_due_date
      OR v_months <> 1 OR v_payment_amount <> 0
      OR v_payment_cost <> 0 OR v_monthly_paid <> 0 THEN
      RAISE EXCEPTION 'Pacote já pago não pode gerar nova cobrança';
    END IF;
  ELSE
    -- NEW CONTRACT / RENEWAL: payment is required; monthly equals technical.
    IF v_payment_amount <= 0 THEN
      RAISE EXCEPTION 'Novo período financeiro sem pagamento confirmado';
    END IF;
    IF (v_months = 1 AND v_job.financial_due_date <> v_job.new_due_date)
      OR (v_months > 1 AND v_job.financial_due_date <= v_job.new_due_date) THEN
      RAISE EXCEPTION 'Vencimento financeiro incompatível com o plano contratado';
    END IF;
  END IF;

  IF v_client.financial_due_date=v_client.due_date AND v_months IN (3,6,12) THEN
    IF v_client.due_date<(v_job.created_at AT TIME ZONE 'America/Sao_Paulo')::date OR
       v_client.access_type NOT IN ('padrao','pacote_pago') OR
       v_client.server NOT IN ('Club','Five','Uniplay','UniP2P','Blade','Now','GF','Fast','All Play') OR
       (v_client.paid<=0 AND NOT (v_months=3 AND v_client.paid=0
         AND v_client.access_type='padrao')) OR v_client.cost<=0 OR
       v_values->>'paymentConfirmed' IS DISTINCT FROM 'true' OR
       v_cost<>v_client.cost OR v_monthly_paid<>0 OR
       v_prev_paid<>COALESCE(NULLIF(v_client.prev_paid,0),v_client.paid) OR
       v_payment_cost<>v_cost*v_months OR
       v_job.financial_due_date<>(v_client.due_date+make_interval(months=>v_months))::date THEN
      RAISE EXCEPTION 'Contrato pré-pago diverge do recebimento ou da cobertura confirmada';
    END IF;
    IF EXISTS (SELECT 1 FROM public.payments p
      WHERE p.client_id=v_client.id AND p.paid_at=v_business_date) THEN
      RAISE EXCEPTION 'Recebimento já lançado hoje; concilie para não duplicar';
    END IF;
    IF EXISTS (SELECT 1 FROM public.referral_rewards r
      WHERE r.client_id=v_client.id AND r.reward='mes_gratis' AND r.status='pendente') THEN
      RAISE EXCEPTION 'Mês grátis pendente: não registrar novo pacote pago';
    END IF;
  END IF;

  UPDATE public.clients
  SET access_type=CASE WHEN v_client.financial_due_date=v_client.due_date
        AND v_months IN (3,6,12) AND v_values->>'paymentConfirmed'='true'
        THEN 'pacote_pago' ELSE v_client.access_type END,
      due_date=v_job.new_due_date, financial_due_date=v_job.financial_due_date,
      cost=v_cost, paid=v_monthly_paid, prev_cost=v_cost, prev_paid=v_prev_paid
  WHERE id=v_client.id;

  IF v_payment_amount > 0 THEN
    INSERT INTO public.payments(client_id,client_name,server,amount,cost,paid_at)
    VALUES (v_client.id,v_client.name,v_client.server,
      v_payment_amount,v_payment_cost,COALESCE(v_payment_date,v_business_date));
  END IF;

  INSERT INTO public.server_credit_movements
    (server,kind,quantity,occurred_on,client_id,note)
  VALUES
    (v_client.server,'renewal',-1,(now() AT TIME ZONE 'America/Sao_Paulo')::date,
      v_client.id,'Painel Recarga: '||v_client.name||
      COALESCE(' • pedido '||v_job.external_order_id,''));

  UPDATE public.external_renewal_jobs
  SET state='synced',synced_at=pg_catalog.now(),updated_at=pg_catalog.now(),
      external_message='Renovação externa confirmada e sincronizada em transação única.'
  WHERE id=v_job.id;

  RETURN pg_catalog.jsonb_build_object(
    'ok',true,'alreadyProcessed',false,'dueDate',v_job.new_due_date,
    'financialDueDate',v_job.financial_due_date,'orderId',v_job.external_order_id
  );
END
$function$;

-- Functions default to EXECUTE for PUBLIC on new migrations; explicitly
-- exclude anonymous access and require both authenticated role + owner check.
REVOKE EXECUTE ON FUNCTION public.sync_external_renewal_job(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_external_renewal_job(uuid) TO authenticated;

-- Serialize the first package send per stock pool, preserving legacy claims.
CREATE OR REPLACE FUNCTION public.claim_panel_provider_request(p_job_id uuid, p_token uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path TO '' AS $function$
DECLARE
  v_job public.external_renewal_jobs%ROWTYPE;
  v_pool text;
  v_initial public.server_credit_movements%ROWTYPE;
  v_balance numeric;
  v_reserved integer;
BEGIN
  IF (SELECT auth.uid()) IS DISTINCT FROM 'c70b3e1f-e5d2-4caf-ae09-019964dbf30e'::uuid
    OR p_token IS NULL THEN RAISE EXCEPTION 'Conta ou token não autorizado'; END IF;
  SELECT * INTO v_job FROM public.external_renewal_jobs WHERE id=p_job_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pedido não encontrado'; END IF;
  IF v_job.state NOT IN ('created','waiting','uncertain','failed')
    OR v_job.provider_request_token IS NOT NULL THEN RETURN false; END IF;
  IF v_job.local_values->>'paymentConfirmed'='true'
    AND v_job.local_values->>'months' IN ('3','6','12') THEN
    IF v_job.state<>'created' THEN RETURN false; END IF;
    v_pool:=CASE WHEN v_job.server IN ('Uniplay','UniP2P') THEN 'Uniplay' ELSE v_job.server END;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('panel-package:'||v_pool,0));
    SELECT * INTO v_initial FROM public.server_credit_movements m
      WHERE m.kind='initial' AND
        (CASE WHEN m.server IN ('Uniplay','UniP2P') THEN 'Uniplay' ELSE m.server END)=v_pool
      ORDER BY m.created_at DESC LIMIT 1;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT v_initial.quantity+COALESCE(sum(m.quantity),0) INTO v_balance
      FROM public.server_credit_movements m WHERE m.kind<>'initial'
      AND m.created_at>v_initial.created_at AND
        (CASE WHEN m.server IN ('Uniplay','UniP2P') THEN 'Uniplay' ELSE m.server END)=v_pool;
    SELECT count(*) INTO v_reserved FROM public.external_renewal_jobs j
      WHERE j.id<>v_job.id AND j.state IN ('created','waiting','uncertain','external_confirmed','needs_review') AND
        (CASE WHEN j.server IN ('Uniplay','UniP2P') THEN 'Uniplay' ELSE j.server END)=v_pool;
    IF v_balance-v_reserved<1 THEN RETURN false; END IF;
  END IF;
  UPDATE public.external_renewal_jobs SET provider_request_token=p_token WHERE id=p_job_id;
  RETURN true;
END
$function$;
REVOKE ALL ON FUNCTION public.claim_panel_provider_request(uuid,uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.claim_panel_provider_request(uuid,uuid) TO authenticated;
