--
-- PostgreSQL database dump (row-level security baseline)
--

CREATE TABLE public.accounts (
    id integer NOT NULL,
    email text
);

ALTER TABLE ONLY public.accounts ENABLE ROW LEVEL SECURITY;

CREATE POLICY drop_policy ON public.accounts FOR ALL TO PUBLIC USING (id > 0);

CREATE POLICY keep_policy ON public.accounts FOR SELECT TO PUBLIC USING (id > 1);
