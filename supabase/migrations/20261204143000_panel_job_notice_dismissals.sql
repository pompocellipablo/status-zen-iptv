-- Dismiss individual Painel Recarga notifications permanently across devices.
-- Do not DELETE or UPDATE external_renewal_jobs: those records enforce safety
-- and preserve provider audit / idempotency even if the UI notice is dismissed.
CREATE TABLE IF NOT EXISTS public.panel_job_notice_dismissals (
  job_id uuid PRIMARY KEY REFERENCES public.external_renewal_jobs(id) ON DELETE CASCADE,
  dismissed_at timestamptz NOT NULL DEFAULT now(),
  dismissed_by uuid NOT NULL DEFAULT auth.uid()
);
ALTER TABLE public.panel_job_notice_dismissals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Owner views panel notice dismissals" ON public.panel_job_notice_dismissals;
DROP POLICY IF EXISTS "Owner dismisses panel notices" ON public.panel_job_notice_dismissals;
DROP POLICY IF EXISTS "Owner restores panel notices" ON public.panel_job_notice_dismissals;

CREATE POLICY "Owner views panel notice dismissals"
ON public.panel_job_notice_dismissals FOR SELECT TO authenticated
USING ((SELECT auth.uid()) = 'c70b3e1f-e5d2-4caf-ae09-019964dbf30e'::uuid);
CREATE POLICY "Owner dismisses panel notices"
ON public.panel_job_notice_dismissals FOR INSERT TO authenticated
WITH CHECK ((SELECT auth.uid()) = 'c70b3e1f-e5d2-4caf-ae09-019964dbf30e'::uuid
  AND dismissed_by=(SELECT auth.uid()));
CREATE POLICY "Owner restores panel notices"
ON public.panel_job_notice_dismissals FOR DELETE TO authenticated
USING ((SELECT auth.uid()) = 'c70b3e1f-e5d2-4caf-ae09-019964dbf30e'::uuid);

REVOKE ALL ON public.panel_job_notice_dismissals FROM anon;
GRANT SELECT,INSERT,DELETE ON public.panel_job_notice_dismissals TO authenticated;
