--
-- PostgreSQL database dump (programmable objects target)
--

CREATE TABLE public.accounts (
    id integer NOT NULL,
    email text
);

CREATE TABLE public.audit (
    id integer NOT NULL,
    note text
);

CREATE OR REPLACE FUNCTION public.calculate(a integer) RETURNS integer
    LANGUAGE sql
    IMMUTABLE STRICT
    AS $$ SELECT a + 2 $$;

CREATE FUNCTION public.fresh(label text DEFAULT 'x') RETURNS text
    LANGUAGE sql
    AS $$ SELECT label $$;

CREATE PROCEDURE public.touch(INOUT row_id bigint)
    LANGUAGE plpgsql
    AS $$ BEGIN row_id := row_id + 1; END $$;

CREATE FUNCTION public.audit_row() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN RETURN NEW; END $$;

CREATE TRIGGER audit_insert AFTER INSERT ON public.audit
    FOR EACH ROW EXECUTE FUNCTION public.audit_row();

CREATE TRIGGER audit_update AFTER UPDATE OF note ON public.audit
    FOR EACH ROW WHEN (NEW.note IS NOT NULL) EXECUTE FUNCTION public.audit_row();

CREATE RULE audit_no_delete AS ON DELETE TO public.audit DO INSTEAD NOTHING;

CREATE RULE audit_no_update AS ON UPDATE TO public.audit DO INSTEAD NOTHING;

REVOKE EXECUTE ON FUNCTION public.calculate(integer) FROM PUBLIC;

COMMENT ON FUNCTION public.calculate(integer) IS 'new calculator';

COMMENT ON FUNCTION public.fresh(text) IS 'fresh function';

COMMENT ON TRIGGER audit_insert ON public.audit IS 'new trigger note';

COMMENT ON RULE audit_no_delete ON public.audit IS 'new rule note';

COMMENT ON RULE audit_no_update ON public.audit IS 'new rule note';
