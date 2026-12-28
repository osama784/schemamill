--
-- PostgreSQL database dump (programmable objects JSON target)
--

CREATE TABLE public.audit (
    id integer NOT NULL,
    note text
);

CREATE FUNCTION public.audit_row() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN RETURN NEW; END $$;

CREATE TRIGGER audit_insert AFTER INSERT ON public.audit
    FOR EACH ROW WHEN (NEW.note IS NOT NULL) EXECUTE FUNCTION public.audit_row();

CREATE RULE audit_no_delete AS ON DELETE TO public.audit DO INSTEAD NOTHING;

CREATE RULE audit_no_update AS ON UPDATE TO public.audit DO INSTEAD NOTHING;

CREATE OR REPLACE FUNCTION public.calculate(a integer) RETURNS integer
    LANGUAGE sql
    IMMUTABLE
    AS $$ SELECT a + 2 $$;

CREATE PROCEDURE public.touch(INOUT row_id bigint)
    LANGUAGE plpgsql
    AS $$ BEGIN row_id := row_id + 1; END $$;

REVOKE EXECUTE ON FUNCTION public.calculate(integer) FROM PUBLIC;

COMMENT ON FUNCTION public.calculate(integer) IS 'calculator';

COMMENT ON TRIGGER audit_insert ON public.audit IS 'audit trigger';

COMMENT ON RULE audit_no_update ON public.audit IS 'no update';
