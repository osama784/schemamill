--
-- PostgreSQL database dump (programmable objects baseline)
--

CREATE TABLE public.accounts (
    id integer NOT NULL,
    email text
);

CREATE TABLE public.audit (
    id integer NOT NULL,
    note text
);

CREATE FUNCTION public.calculate(a integer) RETURNS integer
    LANGUAGE sql
    AS $$ SELECT a + 1 $$;

CREATE FUNCTION public.gone() RETURNS integer
    LANGUAGE sql
    AS $$ SELECT 1 $$;

CREATE FUNCTION public.audit_row() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN RETURN NEW; END $$;

CREATE TRIGGER audit_insert AFTER INSERT ON public.audit
    FOR EACH ROW EXECUTE FUNCTION public.audit_row();

CREATE TRIGGER audit_delete BEFORE DELETE ON public.audit
    FOR EACH ROW EXECUTE FUNCTION public.audit_row();

CREATE RULE audit_no_delete AS ON DELETE TO public.audit DO INSTEAD NOTHING;

COMMENT ON FUNCTION public.calculate(integer) IS 'old calculator';

COMMENT ON TRIGGER audit_insert ON public.audit IS 'old trigger note';

COMMENT ON RULE audit_no_delete ON public.audit IS 'old rule note';
