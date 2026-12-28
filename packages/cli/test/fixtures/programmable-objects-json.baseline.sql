--
-- PostgreSQL database dump (programmable objects JSON baseline)
--

CREATE TABLE public.audit (
    id integer NOT NULL,
    note text
);

CREATE FUNCTION public.audit_row() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN RETURN NEW; END $$;

CREATE TRIGGER audit_insert AFTER INSERT ON public.audit
    FOR EACH ROW EXECUTE FUNCTION public.audit_row();

CREATE RULE audit_no_delete AS ON DELETE TO public.audit DO INSTEAD NOTHING;

CREATE FUNCTION public.calculate(a integer) RETURNS integer
    LANGUAGE sql
    AS $$ SELECT a + 1 $$;
