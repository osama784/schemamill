--
-- PostgreSQL database dump (in-place ALTER POLICY baseline)
--

CREATE TABLE public.accounts (
    id integer NOT NULL
);

CREATE POLICY read_accounts ON public.accounts FOR ALL TO reader, auditor USING (id > 0) WITH CHECK (id < 1000);
