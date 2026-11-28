--
-- PostgreSQL database dump (row-level security target)
--

CREATE TABLE public.accounts (
    id integer NOT NULL,
    email text
);

ALTER TABLE ONLY public.accounts FORCE ROW LEVEL SECURITY;

CREATE POLICY add_policy ON public.accounts AS RESTRICTIVE FOR INSERT TO PUBLIC WITH CHECK (id < 100);

CREATE POLICY keep_policy ON public.accounts FOR SELECT TO PUBLIC USING (id > 2);
