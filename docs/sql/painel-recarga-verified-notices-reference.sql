-- APPLIED MANUALLY to Lovable production on 05/12/2026.
-- Reference only; not a migration. Do not reapply automatically.
-- Keep provider notices visible after "Verificar andamento"/"Verificar todos"
-- even when the exact original job becomes synced. Deleting a notice remains
-- an explicit owner action in panel_job_notice_dismissals, not a job mutation.
CREATE TABLE IF NOT EXISTS public.panel_job_notice_checks (
  job_id uuid PRIMARY KEY REFERENCES public.external_renewal_jobs(id) ON DELETE CASCADE,
  first_checked_at timestamptz NOT NULL DEFAULT now(),
  tracked_by uuid NOT NULL DEFAULT auth.uid()
);
ALTER TABLE public.panel_job_notice_checks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Owner views checked panel notices" ON public.panel_job_notice_checks;
DROP POLICY IF EXISTS "Owner tracks checked panel notices" ON public.panel_job_notice_checks;
CREATE POLICY "Owner views checked panel notices"
ON public.panel_job_notice_checks FOR SELECT TO authenticated
USING ((SELECT auth.uid())='c70b3e1f-e5d2-4caf-ae09-019964dbf30e'::uuid);
CREATE POLICY "Owner tracks checked panel notices"
ON public.panel_job_notice_checks FOR INSERT TO authenticated
WITH CHECK (
  (SELECT auth.uid())='c70b3e1f-e5d2-4caf-ae09-019964dbf30e'::uuid
  AND tracked_by=(SELECT auth.uid())
);
REVOKE ALL ON public.panel_job_notice_checks FROM anon;
GRANT SELECT,INSERT ON public.panel_job_notice_checks TO authenticated;

-- Restore FOUR exact notifications synchronized together by the Dec 5 batch
-- (~07:36 BRT), previously hidden by the query's old "state != synced"
-- filter. No provider job, client, payment, balance or expiry is changed.
INSERT INTO public.panel_job_notice_checks(job_id,tracked_by)
SELECT j.id,'c70b3e1f-e5d2-4caf-ae09-019964dbf30e'::uuid
FROM public.external_renewal_jobs j
WHERE j.id IN (
  '96b8f82f-9974-4c21-bae1-d1fa289ddf90'::uuid, -- Álvaro Júnior
  '9cb5d135-a35d-40c6-a066-5c9a15151eac'::uuid, -- Manoel Henrique
  '8a0289bc-ef08-4802-9a0d-c8e099554eac'::uuid, -- MarcosFranca
  '0698a380-da8f-40f6-a815-863c485a905a'::uuid  -- PedroFasolino
)
AND j.state='synced'
ON CONFLICT(job_id) DO NOTHING;
