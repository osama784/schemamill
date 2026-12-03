--
-- PostgreSQL database dump (in-place ALTER POLICY target)
--

CREATE TABLE public.accounts (
    id integer NOT NULL
);

CREATE POLICY read_accounts ON public.accounts FOR ALL TO writer USING (id > 1) WITH CHECK (id < 500);
