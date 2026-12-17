-- Harden SECURITY DEFINER trigger function: pin search_path and revoke public/API execute
ALTER FUNCTION public.auto_confirm_user() SET search_path = '';
REVOKE EXECUTE ON FUNCTION public.auto_confirm_user() FROM PUBLIC, anon, authenticated;

-- Optimize & tighten RLS policy on studycard_sync (initplan + explicit TO authenticated)
DROP POLICY IF EXISTS "Users can manage their own data" ON public.studycard_sync;
CREATE POLICY "Users can manage their own data"
  ON public.studycard_sync
  FOR ALL
  TO authenticated
  USING ((select auth.uid()) = user_id)
  WITH CHECK ((select auth.uid()) = user_id);
